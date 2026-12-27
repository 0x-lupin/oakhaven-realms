import crypto from 'node:crypto';
import {
  ClientMsg,
  decodePacket,
  encodePacket,
  GameEvents,
  ServerMsg,
} from '../../shared/core/Protocol.js';
import {
  createEmptyCosmetics,
  createEmptyEquipment,
} from '../../shared/rules/LoadoutResolver.js';
import { verifyFirebaseIdToken } from '../world/FirebaseAdmin.js';

/**
 * Bridges WebSocket connections <-> authoritative ECS player entities,
 * routes client intent packets to simulation systems, persists character records,
 * and broadcasts 10 Hz zone-filtered delta-compressed snapshots with prediction acks.
 */
export class NetworkManager {
  constructor({
    wss,
    httpBridge = null,
    ecs,
    registry,
    zoneManager,
    persistence,
    events,
  }) {
    this.wss = wss;
    this.httpBridge = httpBridge;
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.persistence = persistence;
    this.events = events;

    /** @type {Map<string, { conn: any, playerId: string|null, token: string|null, lastDigests: Map<string, string>, snapTick: number, forceKeyframe: boolean }>} */
    this._sessions = new Map();
    /** @type {Map<string, string>} playerId -> connId */
    this._playerConn = new Map();

    // Systems wired post-construction via bindSystems()
    this.systems = {};

    this.wss.on('connection', (conn) => this._onConnection(conn));
    this.httpBridge?.onConnection((conn) => this._onConnection(conn));

    this.events.on(GameEvents.ZONE_RULES_UPDATED, ({ zoneId, rules }) => {
      this.broadcastToZone(zoneId, ServerMsg.ZONE_RULES_SYNC, { zoneId, rules });
      for (const sess of this._sessions.values()) {
        if (!sess.playerId) continue;
        const tf = this.ecs.getComponent(sess.playerId, 'Transform');
        if (tf?.zoneId === zoneId) {
          this.syncPrivateState(sess.playerId);
          sess.forceKeyframe = true;
        }
      }
    });
  }

  bindSystems(systems) {
    this.systems = systems;
  }

  sendToPlayer(playerId, msgType, payload) {
    const connId = this._playerConn.get(playerId);
    if (!connId) return false;
    const sess = this._sessions.get(connId);
    if (!sess) return false;
    return sess.conn.send(encodePacket(msgType, payload));
  }

  notifyPlayer(playerId, message, tone = 'info') {
    this.sendToPlayer(playerId, ServerMsg.TOAST, { message, tone, ts: Date.now() });
  }

  broadcastToZone(zoneId, msgType, payload) {
    const raw = encodePacket(msgType, payload);
    for (const sess of this._sessions.values()) {
      if (!sess.playerId) continue;
      const tf = this.ecs.getComponent(sess.playerId, 'Transform');
      if (tf?.zoneId === zoneId) {
        sess.conn.send(raw);
      }
    }
  }

  broadcastAll(msgType, payload) {
    const raw = encodePacket(msgType, payload);
    for (const sess of this._sessions.values()) {
      if (sess.playerId) sess.conn.send(raw);
    }
  }

  syncPrivateState(playerId) {
    if (!this.ecs.hasEntity(playerId)) return;
    const player = this.ecs.getComponent(playerId, 'Player');
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const cosmetics = this.ecs.getComponent(playerId, 'AppearanceOverride');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    const loadout = this.ecs.getComponent(playerId, 'Loadout');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const banks = this.ecs.getComponent(playerId, 'Banks');
    const skills = this.ecs.getComponent(playerId, 'Skills');
    const combat = this.ecs.getComponent(playerId, 'CombatState');

    this.sendToPlayer(playerId, ServerMsg.PRIVATE_STATE, {
      playerId,
      name: player.name,
      authenticated: Boolean(player.uid),
      uid: player.uid || null,
      lastSavedAt: player.lastSavedAt || null,
      zoneId: tf.zoneId,
      zoneRules: this.zoneManager.getZoneRules(tf.zoneId),
      pvpFlagged: Boolean(player.pvpFlagged),
      pvpKills: player.pvpKills || 0,
      equipment: equip,
      cosmetics,
      mounted: Boolean(mountState?.mounted),
      loadout,
      inventory: {
        silver: inv.silver || 0,
        currentWeight: inv.currentWeight || 0,
        slots: inv.slots,
      },
      localBank: banks.byLocation[tf.zoneId] || [],
      allBankCounts: Object.fromEntries(
        Object.entries(banks.byLocation || {}).map(([zId, items]) => [zId, items.length])
      ),
      skillsXp: skills.xp,
      caravanContract: player.caravanContract || null,
      gatherState: player.gatherState || null,
      cooldowns: combat.cooldowns || {},
      hp: combat.hp,
      maxHp: combat.maxHp,
      energy: combat.energy,
      maxEnergy: combat.maxEnergy,
      statuses: (combat.statuses || []).map((s) => ({
        statusId: s.statusId,
        kind: s.kind,
        expiresAt: s.expiresAt,
        isPurgeable: s.isPurgeable,
        isCleanseable: s.isCleanseable,
      })),
    });
  }

  _onConnection(conn) {
    const session = {
      conn,
      playerId: null,
      token: null,
      uid: null,
      joining: false,
      lastDigests: new Map(),
      snapTick: 0,
      forceKeyframe: true,
    };
    this._sessions.set(conn.id, session);

    conn.on('message', (raw) => {
      const pkt = decodePacket(raw);
      if (!pkt) return;
      this._handleMessage(session, pkt.type, pkt.payload);
    });

    conn.on('close', () => {
      this._onDisconnect(session);
      this._sessions.delete(conn.id);
    });
  }

  _handleMessage(session, type, payload) {
    if (type === ClientMsg.PING) {
      session.conn.send(encodePacket(ServerMsg.PONG, { t: payload.t, serverTime: Date.now() }));
      return;
    }

    if (type === ClientMsg.JOIN) {
      if (session.playerId || session.joining) return;
      if (payload?.idToken) {
        session.joining = true;
        this._joinWithVerifiedAuth(session, payload).finally(() => {
          session.joining = false;
        });
      } else {
        this._spawnOrRestorePlayer(session, payload, null, null);
      }
      return;
    }

    const playerId = session.playerId;
    if (!playerId || !this.ecs.hasEntity(playerId)) return;

    if (type === ClientMsg.AUTH_LINK) {
      this._handleAuthLink(session, payload);
      return;
    }

    switch (type) {
      case ClientMsg.INPUT:
        this.systems.movement?.enqueueInput(playerId, payload);
        break;

      case ClientMsg.USE_SKILL: {
        const res = this.systems.combat?.useSkill(playerId, payload);
        if (res && !res.ok && res.reason) {
          this.notifyPlayer(playerId, res.reason, 'warn');
        }
        break;
      }

      case ClientMsg.INTERACT:
        this._handleInteract(playerId, payload);
        break;

      case ClientMsg.EQUIP: {
        const res = this.systems.equipment?.equipItem(playerId, payload);
        if (res && !res.ok) this.notifyPlayer(playerId, res.reason, 'warn');
        this.syncPrivateState(playerId);
        break;
      }

      case ClientMsg.UNEQUIP: {
        const res = this.systems.equipment?.unequipSlot(playerId, payload.slot);
        if (res && !res.ok) this.notifyPlayer(playerId, res.reason, 'warn');
        this.syncPrivateState(playerId);
        break;
      }

      case ClientMsg.SET_COSMETIC: {
        const res = this.systems.equipment?.setCosmetic(playerId, payload.slot, payload.itemId);
        if (res && !res.ok) this.notifyPlayer(playerId, res.reason, 'warn');
        this.syncPrivateState(playerId);
        break;
      }

      case ClientMsg.TOGGLE_MOUNT: {
        const res = this.systems.equipment?.toggleMount(playerId);
        if (res && !res.ok) this.notifyPlayer(playerId, res.reason, 'warn');
        this.syncPrivateState(playerId);
        break;
      }

      case ClientMsg.USE_CONSUMABLE: {
        const res = this.systems.equipment?.useConsumable(playerId, payload.itemId);
        if (res && !res.ok) this.notifyPlayer(playerId, res.reason, 'warn');
        this.syncPrivateState(playerId);
        break;
      }

      case ClientMsg.CRAFT: {
        const res = this.systems.crafting?.craft(playerId, payload);
        if (res && !res.ok) this.notifyPlayer(playerId, res.reason, 'warn');
        break;
      }

      case ClientMsg.BANK_ACTION:
        this.systems.economy?.handleBankAction(playerId, payload);
        break;

      case ClientMsg.NOTE_ACTION:
        this.systems.economy?.handleNoteAction(playerId, payload);
        break;

      case ClientMsg.MERCHANT_ACTION:
        this.systems.economy?.handleMerchantAction(playerId, payload);
        break;

      case ClientMsg.CARAVAN_ACTION:
        this.systems.economy?.handleCaravanAction(playerId, payload);
        break;

      case ClientMsg.TRADE_ACTION:
        this.systems.economy?.handleTradeAction(playerId, payload);
        break;

      case ClientMsg.PARTY_ACTION:
        this.systems.party?.handleAction(playerId, payload);
        break;

      case ClientMsg.CHANGE_ZONE:
        this._changeZone(session, payload.zoneId, payload.pvpFlagged);
        break;

      case ClientMsg.TOGGLE_SIEGE:
        this._toggleCitySiegeEvent(playerId, payload.zoneId);
        break;

      case ClientMsg.CHAT:
        this._handleChat(playerId, payload.text);
        break;
    }
  }

  async _joinWithVerifiedAuth(session, payload) {
    const verified = await verifyFirebaseIdToken(payload.idToken);
    if (!session.conn.isOpen || session.playerId) return;
    let saved = null;
    if (verified?.uid) {
      saved = await this.persistence.loadPlayer(verified.uid);
    }
    if (!session.conn.isOpen || session.playerId) return;
    this._spawnOrRestorePlayer(session, payload, verified, saved);
  }

  async _handleAuthLink(session, payload = {}) {
    const playerId = session.playerId;
    if (!playerId || !this.ecs.hasEntity(playerId)) return;
    const verified = await verifyFirebaseIdToken(payload.idToken);
    if (!verified?.uid) {
      this.notifyPlayer(playerId, 'Could not verify your Google Sign-In session. Please sign in again.', 'warn');
      return;
    }
    if (!this.ecs.hasEntity(playerId)) return;

    const player = this.ecs.getComponent(playerId, 'Player');
    const alreadyLinked = player.uid === verified.uid;
    player.uid = verified.uid;
    player.token = verified.uid;
    session.uid = verified.uid;
    session.token = verified.uid;

    if (!alreadyLinked) {
      const saved = await this.persistence.loadPlayer(verified.uid);
      if (saved && !payload.saveCurrent) {
        this._applySavedRecordToPlayer(playerId, session, saved, verified);
        this.notifyPlayer(playerId, `Signed in as ${player.name} — character loaded!`, 'success');
        this.syncPrivateState(playerId);
        return;
      }
      if (verified.name && /^Wayfarer\d*$/i.test(player.name)) {
        const cleanGoogleName = verified.name.replace(/[^\w\s-]/g, '').trim().slice(0, 20);
        if (cleanGoogleName) player.name = cleanGoogleName;
      }
    }

    const savedOk = await this.persistence.savePlayerNow(
      verified.uid,
      this._buildPersistRecord(playerId)
    );
    if (savedOk) {
      player.lastSavedAt = Date.now();
      this.notifyPlayer(playerId, 'Character progress saved!', 'success');
    } else {
      this.notifyPlayer(playerId, 'Signed in — save queued.', 'info');
    }
    this.syncPrivateState(playerId);
  }

  _applySavedRecordToPlayer(playerId, session, saved, verified = null) {
    const player = this.ecs.getComponent(playerId, 'Player');
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const cosmetics = this.ecs.getComponent(playerId, 'AppearanceOverride');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const banks = this.ecs.getComponent(playerId, 'Banks');
    const skills = this.ecs.getComponent(playerId, 'Skills');

    if (saved.name) player.name = String(saved.name).slice(0, 20);
    else if (verified?.name) player.name = String(verified.name).replace(/[^\w\s-]/g, '').trim().slice(0, 20) || player.name;
    player.pvpKills = saved.pvpKills || 0;
    player.caravanContract = saved.caravanContract || null;
    player.lastSavedAt = saved.updatedAt || Date.now();

    if (saved.equipment && typeof saved.equipment === 'object') {
      Object.assign(equip, createEmptyEquipment(), saved.equipment);
    }
    if (saved.cosmetics && typeof saved.cosmetics === 'object') {
      Object.assign(cosmetics, createEmptyCosmetics(), saved.cosmetics);
    }
    mountState.mounted = Boolean(saved.mounted);

    const savedSlots = Array.isArray(saved.inventory)
      ? saved.inventory
      : Array.isArray(saved.inventory?.slots)
        ? saved.inventory.slots
        : null;
    if (savedSlots) inv.slots = structuredClone(savedSlots);
    const savedSilver =
      typeof saved.silver === 'number'
        ? saved.silver
        : typeof saved.inventory?.silver === 'number'
          ? saved.inventory.silver
          : inv.silver;
    inv.silver = savedSilver;

    const savedBanks = saved.banks || saved.banksByLocation;
    if (savedBanks && typeof savedBanks === 'object') {
      banks.byLocation = structuredClone(savedBanks);
    }
    const savedSkills = saved.skills || saved.skillsXp;
    if (savedSkills && typeof savedSkills === 'object') {
      skills.xp = { ...skills.xp, ...savedSkills };
    }

    if (saved.zoneId && this.registry.zones.has(saved.zoneId) && saved.zoneId !== tf.zoneId) {
      tf.zoneId = saved.zoneId;
      const zone = this.zoneManager.getZone(saved.zoneId);
      tf.x = Number.isFinite(saved.x) ? saved.x : zone.spawnPoint.x;
      tf.z = Number.isFinite(saved.z) ? saved.z : zone.spawnPoint.z;
      session.forceKeyframe = true;
    }

    this.systems.equipment?.recomputeLoadout(playerId);
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    combat.hp = Math.min(combat.maxHp, Math.max(1, combat.hp));
    combat.energy = Math.min(combat.maxEnergy, combat.energy);
    session.forceKeyframe = true;
  }

  _spawnOrRestorePlayer(session, payload = {}, verified = null, preloadedSaved = null) {
    const rawToken = verified?.uid
      ? verified.uid
      : typeof payload.token === 'string' && payload.token.trim().length >= 4
        ? payload.token.trim().slice(0, 64)
        : `ephemeral_${crypto.randomUUID()}`;

    // Prevent duplicate concurrent login on same token
    for (const existing of this._sessions.values()) {
      if (existing !== session && existing.token === rawToken && existing.playerId) {
        session.token = `${rawToken}_${Math.floor(Math.random() * 9999)}`;
        break;
      }
    }
    if (!session.token) session.token = rawToken;
    session.uid = verified?.uid || null;

    // Only load local-file test records synchronously when not in Firestore mode
    const saved =
      preloadedSaved ||
      (!this.persistence.useFirestore ? this.persistence.getPlayer(session.token) : null);

    const cleanName =
      String(
        payload.name ||
          saved?.name ||
          verified?.name ||
          `Wayfarer${Math.floor(100 + Math.random() * 899)}`
      )
        .replace(/[^\w\s-]/g, '')
        .trim()
        .slice(0, 20) || 'Wayfarer';

    const startZoneId =
      (payload.zoneId && this.registry.zones.has(payload.zoneId) && payload.zoneId) ||
      (saved?.zoneId && this.registry.zones.has(saved.zoneId) && saved.zoneId) ||
      'oakhaven_city';

    const zone = this.zoneManager.getZone(startZoneId);
    const spawnX = saved?.zoneId === startZoneId && Number.isFinite(saved?.x)
      ? saved.x
      : zone.spawnPoint.x + (Math.random() - 0.5) * 2.4;
    const spawnZ = saved?.zoneId === startZoneId && Number.isFinite(saved?.z)
      ? saved.z
      : zone.spawnPoint.z + (Math.random() - 0.5) * 2.4;

    const playerId = this.ecs.createEntity('plr');
    session.playerId = playerId;
    this._playerConn.set(playerId, session.conn.id);

    const starterEquipment = saved?.equipment || {
      ...createEmptyEquipment(),
      mainHand: 'novice_sword',
      offHand: 'iron_shield',
      head: 'soldier_helm',
      chest: 'soldier_armor',
      legs: 'soldier_boots',
      cape: 'royal_cape',
      bag: 'traveler_bag',
      mount: 'transport_ox',
      tool: 'bronze_axe',
    };

    const savedSlots = Array.isArray(saved?.inventory)
      ? saved.inventory
      : Array.isArray(saved?.inventory?.slots)
        ? saved.inventory.slots
        : null;
    const savedSilver =
      typeof saved?.silver === 'number'
        ? saved.silver
        : typeof saved?.inventory?.silver === 'number'
          ? saved.inventory.silver
          : 280;

    const starterInventory = savedSlots
      ? { silver: savedSilver, slots: savedSlots }
      : {
          silver: savedSilver,
          slots: [
            { itemId: 'ember_staff', qty: 1 },
            { itemId: 'whisper_bow', qty: 1 },
            { itemId: 'verdant_staff', qty: 1 },
            { itemId: 'purge_tome', qty: 1 },
            { itemId: 'scholar_robe', qty: 1 },
            { itemId: 'bronze_pickaxe', qty: 1 },
            { itemId: 'bamboo_rod', qty: 1 },
            { itemId: 'grilled_trout', qty: 4 },
            { itemId: 'gilded_paladin_skin', qty: 1 },
          ],
        };

    this.ecs.addComponent(playerId, 'Player', {
      token: session.token,
      uid: session.uid,
      lastSavedAt: saved?.updatedAt || null,
      name: cleanName,
      inputQueue: [],
      lastProcessedSeq: 0,
      gatherState: null,
      caravanContract: saved?.caravanContract || null,
      pvpFlagged: false,
      pvpKills: saved?.pvpKills || 0,
    });

    this.ecs.addComponent(playerId, 'Transform', {
      zoneId: startZoneId,
      x: Number(spawnX.toFixed(2)),
      z: Number(spawnZ.toFixed(2)),
      yaw: 0,
      moving: false,
      anim: 'idle',
      animResetAt: 0,
    });

    this.ecs.addComponent(playerId, 'Equipment', starterEquipment);
    this.ecs.addComponent(
      playerId,
      'AppearanceOverride',
      saved?.cosmetics || createEmptyCosmetics()
    );
    this.ecs.addComponent(playerId, 'MountState', {
      mounted: Boolean(saved?.mounted),
    });
    this.ecs.addComponent(playerId, 'Inventory', {
      silver: starterInventory.silver ?? 280,
      currentWeight: 0,
      slots: starterInventory.slots || [],
    });
    this.ecs.addComponent(playerId, 'Banks', {
      byLocation: saved?.banks || saved?.banksByLocation || {
        oakhaven_city: [
          { itemId: 'copper_ore', qty: 4 },
          { itemId: 'rough_log', qty: 4 },
        ],
      },
    });
    this.ecs.addComponent(playerId, 'Skills', {
      xp: saved?.skills || saved?.skillsXp || {
        combat: 0,
        woodcutting: 0,
        mining: 0,
        fishing: 0,
        crafting: 0,
        cooking: 0,
        hauling: 0,
      },
    });
    this.ecs.addComponent(playerId, 'CombatState', {
      hp: 250,
      maxHp: 250,
      energy: 100,
      maxEnergy: 100,
      attackPower: 25,
      armor: 40,
      effectiveIp: 750,
      alive: true,
      respawnAt: 0,
      cooldowns: {},
      statuses: [],
      lastCombatAt: 0,
    });

    this.systems.equipment?.recomputeLoadout(playerId);
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    combat.hp = combat.maxHp;
    combat.energy = combat.maxEnergy;

    session.conn.send(
      encodePacket(ServerMsg.WELCOME, {
        playerId,
        token: session.token,
        name: cleanName,
        zoneId: startZoneId,
        zoneRules: this.zoneManager.getZoneRules(startZoneId),
        serverTime: Date.now(),
      })
    );

    this.syncPrivateState(playerId);
    session.forceKeyframe = true;
    this.broadcastSnapshots(true, session);

    this.events.emit(GameEvents.PLAYER_JOINED, { playerId, name: cleanName, zoneId: startZoneId });
    this.broadcastToZone(startZoneId, ServerMsg.CHAT, {
      sender: 'Realm',
      text: `${cleanName} entered ${zone.name}.`,
      system: true,
      ts: Date.now(),
    });
  }

  _handleInteract(playerId, { entityId } = {}) {
    if (!entityId || !this.ecs.hasEntity(entityId)) return;
    if (this.ecs.hasComponents(entityId, ['ResourceNode'])) {
      this.systems.gathering?.startGathering(playerId, entityId);
      this.syncPrivateState(playerId);
    }
  }

  _changeZone(session, targetZoneId, pvpFlagged = undefined) {
    const playerId = session.playerId;
    if (!playerId) return;
    const player = this.ecs.getComponent(playerId, 'Player');
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    if (!combat?.alive) {
      this.notifyPlayer(playerId, 'Wait until you recover before traveling.', 'warn');
      return;
    }

    if (typeof pvpFlagged === 'boolean') {
      player.pvpFlagged = pvpFlagged;
      if (!targetZoneId || targetZoneId === tf.zoneId) {
        this.notifyPlayer(
          playerId,
          player.pvpFlagged ? 'Hostile PvP Flag ENABLED!' : 'Hostile PvP Flag disabled.',
          player.pvpFlagged ? 'warn' : 'info'
        );
        this.syncPrivateState(playerId);
        return;
      }
    }

    const nextZone = this.zoneManager.getZone(targetZoneId);
    if (!nextZone || targetZoneId === tf.zoneId) return;

    player.gatherState = null;
    player.inputQueue.length = 0;
    tf.zoneId = nextZone.id;
    tf.x = Number((nextZone.spawnPoint.x + (Math.random() - 0.5) * 2.0).toFixed(2));
    tf.z = Number((nextZone.spawnPoint.z + (Math.random() - 0.5) * 2.0).toFixed(2));
    tf.moving = false;
    tf.anim = 'idle';

    this.events.emit(GameEvents.PLAYER_ZONE_CHANGED, { playerId, zoneId: nextZone.id });
    this.syncPrivateState(playerId);
    session.lastDigests.clear();
    session.forceKeyframe = true;
    this.broadcastSnapshots(true, session);
    this.notifyPlayer(playerId, `Traveled to ${nextZone.name}`, 'info');
  }

  _toggleCitySiegeEvent(playerId, zoneId = null) {
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const targetZone = zoneId && this.registry.zones.has(zoneId) ? zoneId : tf.zoneId;
    const current = this.zoneManager.getZoneRules(targetZone);
    const base = this.registry.zones.get(targetZone).rules;

    const isSiegeActive = current._siegeEventActive === true;
    if (isSiegeActive) {
      this.zoneManager.resetZoneRules(targetZone);
      this.broadcastToZone(targetZone, ServerMsg.CHAT, {
        sender: 'World Event',
        text: `Peace restored in ${this.registry.zones.get(targetZone).name}! Normal zone rules active.`,
        system: true,
        ts: Date.now(),
      });
    } else {
      this.zoneManager.setZoneRules(targetZone, {
        _siegeEventActive: true,
        pvpMode: 'siege',
        deathRule: 'partial_loot',
        ipSoftCap: 950,
        ipExcessKept: 0.25,
        allowCosmeticOverrides: false,
        allowMounts: false,
        craftingBonus: base.craftingBonus,
      });
      this.broadcastToZone(targetZone, ServerMsg.CHAT, {
        sender: 'World Event',
        text: `CITY SIEGE DECLARED in ${this.registry.zones.get(targetZone).name}! Open PvP, 950 IP Cap, Mounts & Cosmetics Disabled!`,
        system: true,
        ts: Date.now(),
      });
    }
  }

  _handleChat(playerId, text) {
    const clean = String(text || '').trim().slice(0, 180);
    if (!clean) return;
    const player = this.ecs.getComponent(playerId, 'Player');
    const tf = this.ecs.getComponent(playerId, 'Transform');
    this.broadcastToZone(tf.zoneId, ServerMsg.CHAT, {
      senderId: playerId,
      sender: player.name,
      text: clean,
      system: false,
      ts: Date.now(),
    });
  }

  _buildPersistRecord(playerId) {
    const player = this.ecs.getComponent(playerId, 'Player');
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const cosmetics = this.ecs.getComponent(playerId, 'AppearanceOverride');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const banks = this.ecs.getComponent(playerId, 'Banks');
    const skills = this.ecs.getComponent(playerId, 'Skills');

    return {
      ownerId: player.uid || player.token,
      name: player.name,
      zoneId: tf.zoneId,
      x: tf.x,
      z: tf.z,
      silver: inv.silver || 0,
      pvpKills: player.pvpKills || 0,
      caravanContract: player.caravanContract || null,
      equipment: equip,
      cosmetics,
      mounted: Boolean(mountState?.mounted),
      inventory: inv.slots,
      banks: banks.byLocation,
      skills: skills.xp,
      updatedAt: Date.now(),
    };
  }

  persistPlayer(playerId) {
    const player = this.ecs.getComponent(playerId, 'Player');
    if (!player) return;
    // In Firestore mode, only persist verified authenticated accounts (never unauthenticated guests)
    const key = this.persistence.useFirestore ? player.uid : player.token;
    if (!key) return;
    const rec = this._buildPersistRecord(playerId);
    player.lastSavedAt = rec.updatedAt;
    this.persistence.setPlayer(key, rec);
  }

  persistAll() {
    for (const sess of this._sessions.values()) {
      if (sess.playerId && this.ecs.hasEntity(sess.playerId)) {
        this.persistPlayer(sess.playerId);
      }
    }
    return this.persistence.flush();
  }

  _onDisconnect(session) {
    const pid = session.playerId;
    if (!pid) return;
    this.persistPlayer(pid);
    this.persistence.flush();
    this.systems.economy?.cleanupPlayer(pid);
    this.systems.party?.leaveParty(pid);
    this._playerConn.delete(pid);
    this.ecs.destroyEntity(pid);
    this.events.emit(GameEvents.PLAYER_LEFT, { playerId: pid });
  }

  /**
   * Build zone-grouped entity representations and send either a full SNAPSHOT keyframe
   * or a compact DELTA_SNAPSHOT (`changed[]`, `removed[]`, `ackSeq`) to each client!
   */
  broadcastSnapshots(forceOnlySingleSession = false, targetSession = null) {
    const now = Date.now();
    const byZone = new Map();

    // Serialize all visible entities grouped by zoneId
    for (const eid of this.ecs.query(['Transform'])) {
      const tf = this.ecs.getComponent(eid, 'Transform');
      if (tf.anim === 'attack') {
        if (!tf.animResetAt) tf.animResetAt = now + 340;
        else if (now >= tf.animResetAt) {
          tf.anim = tf.moving ? 'run' : 'idle';
          tf.animResetAt = 0;
        }
      } else {
        tf.animResetAt = 0;
      }

      const serialized = this._serializeEntity(eid, tf);
      if (!serialized) continue;
      let list = byZone.get(tf.zoneId);
      if (!list) {
        list = [];
        byZone.set(tf.zoneId, list);
      }
      list.push(serialized);
    }

    const sessions = forceOnlySingleSession && targetSession
      ? [targetSession]
      : [...this._sessions.values()];

    for (const sess of sessions) {
      if (!sess.playerId || !this.ecs.hasEntity(sess.playerId)) continue;
      const pTf = this.ecs.getComponent(sess.playerId, 'Transform');
      const player = this.ecs.getComponent(sess.playerId, 'Player');
      const zoneEntities = byZone.get(pTf.zoneId) || [];
      sess.snapTick++;

      const sendFull = sess.forceKeyframe || sess.snapTick % 30 === 0;
      if (sendFull) {
        sess.forceKeyframe = false;
        sess.lastDigests.clear();
        for (const ent of zoneEntities) {
          sess.lastDigests.set(ent.id, JSON.stringify(ent));
        }
        sess.conn.send(
          encodePacket(ServerMsg.SNAPSHOT, {
            zoneId: pTf.zoneId,
            zoneRules: this.zoneManager.getZoneRules(pTf.zoneId),
            serverTime: now,
            ackSeq: player.lastProcessedSeq,
            entities: zoneEntities,
          })
        );
      } else {
        const changed = [];
        const presentIds = new Set();
        for (const ent of zoneEntities) {
          presentIds.add(ent.id);
          const digest = JSON.stringify(ent);
          if (sess.lastDigests.get(ent.id) !== digest) {
            sess.lastDigests.set(ent.id, digest);
            changed.push(ent);
          }
        }
        const removed = [];
        for (const oldId of sess.lastDigests.keys()) {
          if (!presentIds.has(oldId)) {
            sess.lastDigests.delete(oldId);
            removed.push(oldId);
          }
        }
        sess.conn.send(
          encodePacket(ServerMsg.DELTA_SNAPSHOT, {
            zoneId: pTf.zoneId,
            serverTime: now,
            ackSeq: player.lastProcessedSeq,
            changed,
            removed,
          })
        );
      }
    }
  }

  _serializeEntity(eid, tf) {
    const x = Number(tf.x.toFixed(2));
    const z = Number(tf.z.toFixed(2));
    const yaw = Number((tf.yaw || 0).toFixed(2));

    if (this.ecs.hasComponents(eid, ['Player'])) {
      const p = this.ecs.getComponent(eid, 'Player');
      const c = this.ecs.getComponent(eid, 'CombatState');
      const l = this.ecs.getComponent(eid, 'Loadout');
      return {
        id: eid,
        kind: 'player',
        name: p.name,
        x,
        z,
        yaw,
        anim: tf.anim || 'idle',
        hp: c.hp,
        maxHp: c.maxHp,
        energy: c.energy,
        maxEnergy: c.maxEnergy,
        alive: c.alive,
        ip: l?.effectiveIp || 700,
        mounted: Boolean(l?.isMounted),
        pvpFlagged: Boolean(p.pvpFlagged),
        appearance: l?.appearance || {},
        statuses: (c.statuses || []).map((s) => s.kind),
      };
    }

    if (this.ecs.hasComponents(eid, ['Mob'])) {
      const m = this.ecs.getComponent(eid, 'Mob');
      const c = this.ecs.getComponent(eid, 'CombatState');
      if (!c.alive) return null;
      return {
        id: eid,
        kind: 'mob',
        mobId: m.mobId,
        name: m.name,
        level: m.level,
        isBoss: m.isBoss,
        isDummy: m.isDummy,
        difficulty: m.difficulty,
        x,
        z,
        yaw,
        anim: tf.anim || 'idle',
        hp: c.hp,
        maxHp: c.maxHp,
        modelId: m.modelId,
        color: m.color,
        scale: m.scale,
        statuses: (c.statuses || []).map((s) => s.kind),
      };
    }

    if (this.ecs.hasComponents(eid, ['ResourceNode'])) {
      const n = this.ecs.getComponent(eid, 'ResourceNode');
      return {
        id: eid,
        kind: 'node',
        nodeId: n.nodeId,
        name: n.name,
        skill: n.skill,
        levelReq: n.levelReq,
        charges: n.charges,
        maxCharges: n.maxCharges,
        x,
        z,
        yaw,
        modelId: n.modelId,
        color: n.color,
      };
    }

    if (this.ecs.hasComponents(eid, ['Npc'])) {
      const npc = this.ecs.getComponent(eid, 'Npc');
      return {
        id: eid,
        kind: 'npc',
        npcId: npc.npcId,
        name: npc.name,
        role: npc.role,
        title: npc.title,
        stationType: npc.stationType,
        x,
        z,
        yaw,
        modelId: npc.modelId,
        color: npc.color,
      };
    }

    if (this.ecs.hasComponents(eid, ['Projectile'])) {
      const proj = this.ecs.getComponent(eid, 'Projectile');
      return {
        id: eid,
        kind: 'projectile',
        skillId: proj.skillId,
        x,
        z,
        yaw,
        radius: proj.radius,
        color: proj.color,
      };
    }

    return null;
  }

  getOnlineCount() {
    let count = 0;
    for (const s of this._sessions.values()) {
      if (s.playerId) count++;
    }
    return count;
  }
}
