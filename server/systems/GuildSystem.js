import crypto from 'node:crypto';
import { GameEvents, ServerMsg } from '../../shared/core/Protocol.js';
import { getBaseItemId, isNoteItemId } from '../../shared/rules/Formulas.js';
import {
  addItemToContainer,
  computeTotalWeight,
  countItemInContainer,
  removeItemFromContainer,
} from './InventoryHelper.js';

/**
 * Authoritative Guild, Shared Guild Vault/Treasury & Zone Territory Ownership System.
 * Persists guilds and territory claims atomically via WorldStateStore.
 */
export class GuildSystem {
  constructor({
    ecs,
    registry,
    zoneManager,
    worldState,
    events = null,
    notifyPlayer,
    sendToPlayer,
    syncPrivateState,
  }) {
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.worldState = worldState;
    this.events = events;
    this.notifyPlayer = notifyPlayer;
    this.sendToPlayer = sendToPlayer;
    this.syncPrivateState = syncPrivateState;
    /** @type {Map<string, Map<string, { guildId: string, guildName: string, guildTag: string, fromName: string, expiresAt: number }>>} */
    this._invites = new Map();
  }

  /**
   * Re-apply persisted territory owners onto live ZoneManager rules at boot.
   */
  restoreTerritories() {
    for (const [zoneId, terr] of Object.entries(this.worldState.state.territories || {})) {
      if (!terr?.ownerGuildName || !this.registry.zones.has(zoneId)) continue;
      const label = terr.ownerGuildTag
        ? `[${terr.ownerGuildTag}] ${terr.ownerGuildName}`
        : terr.ownerGuildName;
      this.zoneManager.setZoneRules(zoneId, {
        factionOwner: label,
        ownerGuildId: terr.ownerGuildId || null,
      });
    }
  }

  _getConfig() {
    return (
      this.registry.gameplay?.guild || {
        maxMembers: 30,
        createCostSilver: 150,
        maxVaultSlots: 64,
        inviteExpiryMs: 60000,
        siegeFriendlyFire: false,
      }
    );
  }

  _getAccountKey(playerId) {
    const p = this.ecs.getComponent(playerId, 'Player');
    return p?.uid || p?.token || playerId;
  }

  getGuildByAccountKey(accountKey) {
    if (!accountKey) return null;
    for (const g of Object.values(this.worldState.state.guilds || {})) {
      if (g?.members?.some((m) => m.accountKey === accountKey)) return g;
    }
    return null;
  }

  getGuildForPlayer(playerId) {
    return this.getGuildByAccountKey(this._getAccountKey(playerId));
  }

  areInSameGuild(aId, bId) {
    const gA = this.getGuildForPlayer(aId);
    if (!gA) return false;
    const gB = this.getGuildForPlayer(bId);
    return Boolean(gB && gA.id === gB.id);
  }

  /**
   * Attach guild tag/id metadata onto a connected player's ECS component and sync state.
   */
  attachPlayerGuildMetadata(playerId) {
    const player = this.ecs.getComponent(playerId, 'Player');
    if (!player) return;
    const guild = this.getGuildForPlayer(playerId);
    player.guildId = guild?.id || null;
    player.guildTag = guild?.tag || null;
    player.guildName = guild?.name || null;
    if (guild) {
      const mem = guild.members.find((m) => m.accountKey === this._getAccountKey(playerId));
      if (mem && player.name && mem.name !== player.name) {
        mem.name = player.name;
      }
    }
    this.syncGuildForPlayer(playerId);
  }

  getTerritoriesSummary() {
    const result = {};
    for (const zone of this.registry.zones.all()) {
      const terr = this.worldState.state.territories?.[zone.id];
      const rules = this.zoneManager.getZoneRules(zone.id);
      result[zone.id] = {
        zoneId: zone.id,
        zoneName: zone.name,
        ownerGuildId: terr?.ownerGuildId || null,
        ownerGuildName: terr?.ownerGuildName || rules.factionOwner || zone.rules.factionOwner,
        ownerGuildTag: terr?.ownerGuildTag || null,
        claimedAt: terr?.claimedAt || null,
      };
    }
    return result;
  }

  syncGuildForPlayer(playerId) {
    const guild = this.getGuildForPlayer(playerId);
    const pendingInvites = [];
    const now = Date.now();
    const invMap = this._invites.get(playerId);
    if (invMap) {
      for (const [gid, inv] of invMap.entries()) {
        if (now < inv.expiresAt && this.worldState.state.guilds[gid]) {
          pendingInvites.push(inv);
        } else {
          invMap.delete(gid);
        }
      }
    }

    this.sendToPlayer?.(playerId, ServerMsg.GUILD_STATE, {
      guild: guild ? structuredClone(guild) : null,
      myAccountKey: this._getAccountKey(playerId),
      pendingInvites,
      territories: this.getTerritoriesSummary(),
    });
  }

  syncGuildToAllMembers(guildId) {
    const guild = this.worldState.state.guilds?.[guildId];
    const memberKeys = new Set((guild?.members || []).map((m) => m.accountKey));
    for (const pid of this.ecs.query(['Player'])) {
      const key = this._getAccountKey(pid);
      if (memberKeys.has(key)) {
        const p = this.ecs.getComponent(pid, 'Player');
        p.guildId = guild?.id || null;
        p.guildTag = guild?.tag || null;
        p.guildName = guild?.name || null;
        this.syncGuildForPlayer(pid);
      }
    }
  }

  async creditTerritoryTax(zoneId, amount) {
    const cut = Math.floor(Number(amount) || 0);
    if (cut <= 0) return;
    const terr = this.worldState.state.territories?.[zoneId];
    if (!terr?.ownerGuildId) return;
    const guild = this.worldState.state.guilds?.[terr.ownerGuildId];
    if (!guild) return;
    guild.treasurySilver = (guild.treasurySilver || 0) + cut;
    await this.worldState.commitDoc('guilds', guild.id, guild);
  }

  async setTerritoryOwner(zoneId, guild, reason = 'Siege Victory') {
    if (!guild || !this.registry.zones.has(zoneId)) return null;
    const record = {
      zoneId,
      ownerGuildId: guild.id,
      ownerGuildName: guild.name,
      ownerGuildTag: guild.tag,
      claimedAt: Date.now(),
      reason,
    };
    await this.worldState.commitDoc('territories', zoneId, record);

    const ownerLabel = `[${guild.tag}] ${guild.name}`;
    this.zoneManager.setZoneRules(zoneId, {
      factionOwner: ownerLabel,
      ownerGuildId: guild.id,
    });

    this.worldState.recordLedgerEvent({
      kind: 'territory_claim',
      zoneId,
      guildId: guild.id,
      guildName: guild.name,
      guildTag: guild.tag,
      reason,
    });

    this.events?.emit(GameEvents.TERRITORY_CHANGED, { zoneId, territory: record });
    for (const pid of this.ecs.query(['Player'])) {
      this.syncGuildForPlayer(pid);
    }
    return record;
  }

  async handleAction(playerId, payload = {}) {
    const { mode } = payload;
    const player = this.ecs.getComponent(playerId, 'Player');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    if (!player || !inv) return { ok: false, reason: 'Invalid player' };

    const cfg = this._getConfig();
    const accountKey = this._getAccountKey(playerId);
    const now = Date.now();

    if (mode === 'sync') {
      this.syncGuildForPlayer(playerId);
      return { ok: true };
    }

    if (mode === 'create') {
      if (this.getGuildByAccountKey(accountKey)) {
        this.notifyPlayer?.(playerId, 'Leave your current guild before founding a new one.', 'warn');
        return { ok: false, reason: 'Already in a guild' };
      }
      const cleanName = String(payload.name || '')
        .replace(/[^\w\s-]/g, '')
        .trim()
        .slice(0, 24);
      const cleanTag = String(payload.tag || '')
        .replace(/[^A-Za-z0-9]/g, '')
        .toUpperCase()
        .slice(0, 4);
      if (cleanName.length < 3 || cleanTag.length < 2) {
        this.notifyPlayer?.(
          playerId,
          'Guild name (3–24 chars) and tag (2–4 letters/digits) are required.',
          'warn'
        );
        return { ok: false, reason: 'Invalid guild name or tag' };
      }

      const duplicate = Object.values(this.worldState.state.guilds || {}).some(
        (g) =>
          g.name.toLowerCase() === cleanName.toLowerCase() ||
          g.tag.toLowerCase() === cleanTag.toLowerCase()
      );
      if (duplicate) {
        this.notifyPlayer?.(playerId, 'That guild name or tag is already taken.', 'warn');
        return { ok: false, reason: 'Duplicate guild name or tag' };
      }

      const cost = cfg.createCostSilver ?? 150;
      if ((inv.silver || 0) < cost) {
        this.notifyPlayer?.(playerId, `Founding a guild costs ${cost} Silver (have ${inv.silver || 0}).`, 'warn');
        return { ok: false, reason: 'Insufficient Silver' };
      }

      inv.silver -= cost;
      const guildId = `gld_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const guild = {
        id: guildId,
        name: cleanName,
        tag: cleanTag,
        leaderKey: accountKey,
        createdAt: now,
        treasurySilver: 0,
        vaultSlots: [],
        members: [
          {
            accountKey,
            name: player.name,
            role: 'leader',
            joinedAt: now,
          },
        ],
      };

      await this.worldState.commitDoc('guilds', guildId, guild);
      player.guildId = guildId;
      player.guildTag = cleanTag;
      player.guildName = cleanName;

      this.worldState.recordLedgerEvent({
        kind: 'guild_create',
        guildId,
        guildName: cleanName,
        guildTag: cleanTag,
        founderKey: accountKey,
        costSilver: cost,
      });

      this.notifyPlayer?.(playerId, `Founded Guild [${cleanTag}] ${cleanName}!`, 'levelup');
      this.syncPrivateState?.(playerId);
      this.syncGuildForPlayer(playerId);
      return { ok: true, guildId };
    }

    if (mode === 'invite') {
      const guild = this.getGuildByAccountKey(accountKey);
      if (!guild) return { ok: false, reason: 'Not in a guild' };
      const myMem = guild.members.find((m) => m.accountKey === accountKey);
      if (!myMem || (myMem.role !== 'leader' && myMem.role !== 'officer')) {
        this.notifyPlayer?.(playerId, 'Only Guild Leaders and Officers can invite players.', 'warn');
        return { ok: false, reason: 'Insufficient guild rank' };
      }
      const targetId = payload.targetId;
      if (!targetId || targetId === playerId || !this.ecs.hasComponents(targetId, ['Player'])) {
        return { ok: false, reason: 'Target player not found' };
      }
      if (guild.members.length >= (cfg.maxMembers ?? 30)) {
        this.notifyPlayer?.(playerId, 'Guild roster is full.', 'warn');
        return { ok: false, reason: 'Guild full' };
      }
      if (this.getGuildForPlayer(targetId)) {
        this.notifyPlayer?.(playerId, 'That player is already in a guild.', 'warn');
        return { ok: false, reason: 'Target already in guild' };
      }

      const expiresAt = now + (cfg.inviteExpiryMs ?? 60000);
      let invMap = this._invites.get(targetId);
      if (!invMap) {
        invMap = new Map();
        this._invites.set(targetId, invMap);
      }
      invMap.set(guild.id, {
        guildId: guild.id,
        guildName: guild.name,
        guildTag: guild.tag,
        fromName: player.name,
        expiresAt,
      });

      this.notifyPlayer?.(targetId, `${player.name} invited you to join [${guild.tag}] ${guild.name}!`, 'info');
      this.notifyPlayer?.(playerId, 'Guild invite sent!', 'info');
      this.syncGuildForPlayer(targetId);
      return { ok: true, expiresAt };
    }

    if (mode === 'join') {
      const guildId = String(payload.guildId || '');
      const invMap = this._invites.get(playerId);
      const invRec = guildId ? invMap?.get(guildId) : null;
      if (!invRec || now >= invRec.expiresAt) {
        this.notifyPlayer?.(playerId, 'You need a valid guild invite to join.', 'warn');
        return { ok: false, reason: 'No valid guild invite' };
      }
      if (this.getGuildByAccountKey(accountKey)) {
        this.notifyPlayer?.(playerId, 'Leave your current guild first.', 'warn');
        return { ok: false, reason: 'Already in a guild' };
      }
      const guild = this.worldState.state.guilds?.[guildId];
      if (!guild) {
        invMap.delete(guildId);
        return { ok: false, reason: 'Guild no longer exists' };
      }
      if (guild.members.length >= (cfg.maxMembers ?? 30)) {
        return { ok: false, reason: 'Guild is full' };
      }

      invMap.delete(guildId);
      guild.members.push({
        accountKey,
        name: player.name,
        role: 'member',
        joinedAt: now,
      });
      await this.worldState.commitDoc('guilds', guild.id, guild);
      player.guildId = guild.id;
      player.guildTag = guild.tag;
      player.guildName = guild.name;

      this.notifyPlayer?.(playerId, `Joined [${guild.tag}] ${guild.name}!`, 'success');
      this.syncPrivateState?.(playerId);
      this.syncGuildToAllMembers(guild.id);
      return { ok: true };
    }

    const guild = this.getGuildByAccountKey(accountKey);
    if (!guild) return { ok: false, reason: 'Not in a guild' };
    const myMem = guild.members.find((m) => m.accountKey === accountKey);
    if (!myMem) return { ok: false, reason: 'Not a guild member' };

    if (mode === 'leave') {
      guild.members = guild.members.filter((m) => m.accountKey !== accountKey);
      player.guildId = null;
      player.guildTag = null;
      player.guildName = null;

      if (guild.members.length === 0) {
        await this.worldState.commitDoc('guilds', guild.id, null);
        this.notifyPlayer?.(playerId, `Disbanded [${guild.tag}] ${guild.name}.`, 'info');
      } else {
        if (guild.leaderKey === accountKey) {
          const nextLeader =
            guild.members.find((m) => m.role === 'officer') || guild.members[0];
          nextLeader.role = 'leader';
          guild.leaderKey = nextLeader.accountKey;
        }
        await this.worldState.commitDoc('guilds', guild.id, guild);
        this.notifyPlayer?.(playerId, `Left [${guild.tag}] ${guild.name}.`, 'info');
        this.syncGuildToAllMembers(guild.id);
      }
      this.syncPrivateState?.(playerId);
      this.syncGuildForPlayer(playerId);
      return { ok: true };
    }

    if (mode === 'promote' || mode === 'demote') {
      if (myMem.role !== 'leader') {
        this.notifyPlayer?.(playerId, 'Only the Guild Leader can change member ranks.', 'warn');
        return { ok: false, reason: 'Leader only' };
      }
      const targetKey = String(payload.targetAccountKey || '');
      const targetMem = guild.members.find((m) => m.accountKey === targetKey);
      if (!targetMem || targetMem.role === 'leader') {
        return { ok: false, reason: 'Invalid target member' };
      }
      targetMem.role = mode === 'promote' ? 'officer' : 'member';
      await this.worldState.commitDoc('guilds', guild.id, guild);
      this.syncGuildToAllMembers(guild.id);
      return { ok: true, role: targetMem.role };
    }

    if (mode === 'kick') {
      if (myMem.role !== 'leader' && myMem.role !== 'officer') {
        this.notifyPlayer?.(playerId, 'Only Leaders and Officers can kick members.', 'warn');
        return { ok: false, reason: 'Insufficient rank' };
      }
      const targetKey = String(payload.targetAccountKey || '');
      const targetMem = guild.members.find((m) => m.accountKey === targetKey);
      if (!targetMem || targetMem.role === 'leader') {
        return { ok: false, reason: 'Cannot kick leader' };
      }
      if (myMem.role === 'officer' && targetMem.role === 'officer') {
        return { ok: false, reason: 'Officers cannot kick other officers' };
      }
      guild.members = guild.members.filter((m) => m.accountKey !== targetKey);
      await this.worldState.commitDoc('guilds', guild.id, guild);

      for (const pid of this.ecs.query(['Player'])) {
        if (this._getAccountKey(pid) === targetKey) {
          const tp = this.ecs.getComponent(pid, 'Player');
          tp.guildId = null;
          tp.guildTag = null;
          tp.guildName = null;
          this.notifyPlayer?.(pid, `You were removed from [${guild.tag}] ${guild.name}.`, 'warn');
          this.syncPrivateState?.(pid);
          this.syncGuildForPlayer(pid);
        }
      }
      this.syncGuildToAllMembers(guild.id);
      return { ok: true };
    }

    if (mode === 'vault_deposit') {
      const itemId = String(payload.itemId || '');
      const qty = Math.max(1, Math.min(999, Math.floor(Number(payload.qty) || 1)));
      if (isNoteItemId(itemId)) {
        return { ok: false, reason: 'Un-note items before storing in Guild Vault' };
      }
      const def = this.registry.items.get(getBaseItemId(itemId));
      const disallowed = this.registry.gameplay?.trade?.disallowedCategories || ['cargo'];
      if (!def || def.tradeable === false || disallowed.includes(def.category)) {
        this.notifyPlayer?.(playerId, 'That item cannot be placed in the Guild Vault.', 'warn');
        return { ok: false, reason: 'Item cannot be stored in Guild Vault' };
      }
      const available = countItemInContainer(inv.slots, itemId);
      const moveQty = Math.min(available, qty);
      if (moveQty <= 0) return { ok: false, reason: 'Item not in inventory' };

      const added = addItemToContainer(
        guild.vaultSlots,
        itemId,
        moveQty,
        this.registry,
        cfg.maxVaultSlots ?? 64
      );
      if (!added.ok) {
        this.notifyPlayer?.(playerId, added.reason, 'warn');
        return added;
      }
      removeItemFromContainer(inv.slots, itemId, moveQty);
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
      await this.worldState.commitDoc('guilds', guild.id, guild);

      this.worldState.recordLedgerEvent({
        kind: 'guild_vault_deposit',
        guildId: guild.id,
        accountKey,
        itemId,
        qty: moveQty,
      });

      this.notifyPlayer?.(playerId, `Deposited ${moveQty}x ${def.name} into Guild Vault.`, 'success');
      this.syncPrivateState?.(playerId);
      this.syncGuildToAllMembers(guild.id);
      return { ok: true };
    }

    if (mode === 'vault_withdraw') {
      if (myMem.role !== 'leader' && myMem.role !== 'officer') {
        this.notifyPlayer?.(playerId, 'Only Guild Leaders and Officers can withdraw from the Guild Vault.', 'warn');
        return { ok: false, reason: 'Insufficient guild rank' };
      }
      const itemId = String(payload.itemId || '');
      const qty = Math.max(1, Math.min(999, Math.floor(Number(payload.qty) || 1)));
      const available = countItemInContainer(guild.vaultSlots, itemId);
      const moveQty = Math.min(available, qty);
      if (moveQty <= 0) return { ok: false, reason: 'Item not in Guild Vault' };

      const added = addItemToContainer(inv.slots, itemId, moveQty, this.registry);
      if (!added.ok) {
        this.notifyPlayer?.(playerId, added.reason, 'warn');
        return added;
      }
      removeItemFromContainer(guild.vaultSlots, itemId, moveQty);
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
      await this.worldState.commitDoc('guilds', guild.id, guild);

      this.worldState.recordLedgerEvent({
        kind: 'guild_vault_withdraw',
        guildId: guild.id,
        accountKey,
        itemId,
        qty: moveQty,
      });

      const def = this.registry.items.get(getBaseItemId(itemId));
      this.notifyPlayer?.(playerId, `Withdrew ${moveQty}x ${def?.name || itemId} from Guild Vault.`, 'success');
      this.syncPrivateState?.(playerId);
      this.syncGuildToAllMembers(guild.id);
      return { ok: true };
    }

    if (mode === 'treasury_deposit') {
      const amount = Math.floor(Number(payload.silver) || 0);
      if (amount <= 0 || (inv.silver || 0) < amount) {
        this.notifyPlayer?.(playerId, 'Invalid or insufficient Silver for treasury deposit.', 'warn');
        return { ok: false, reason: 'Insufficient Silver' };
      }
      inv.silver -= amount;
      guild.treasurySilver = (guild.treasurySilver || 0) + amount;
      await this.worldState.commitDoc('guilds', guild.id, guild);

      this.worldState.recordLedgerEvent({
        kind: 'guild_treasury_deposit',
        guildId: guild.id,
        accountKey,
        silver: amount,
      });

      this.notifyPlayer?.(playerId, `Deposited ${amount} Silver to Guild Treasury.`, 'success');
      this.syncPrivateState?.(playerId);
      this.syncGuildToAllMembers(guild.id);
      return { ok: true };
    }

    if (mode === 'treasury_withdraw') {
      if (myMem.role !== 'leader' && myMem.role !== 'officer') {
        this.notifyPlayer?.(playerId, 'Only Guild Leaders and Officers can withdraw treasury funds.', 'warn');
        return { ok: false, reason: 'Insufficient guild rank' };
      }
      const amount = Math.floor(Number(payload.silver) || 0);
      if (amount <= 0 || (guild.treasurySilver || 0) < amount) {
        this.notifyPlayer?.(playerId, 'Insufficient Guild Treasury Silver.', 'warn');
        return { ok: false, reason: 'Insufficient treasury Silver' };
      }
      guild.treasurySilver -= amount;
      inv.silver = (inv.silver || 0) + amount;
      await this.worldState.commitDoc('guilds', guild.id, guild);

      this.worldState.recordLedgerEvent({
        kind: 'guild_treasury_withdraw',
        guildId: guild.id,
        accountKey,
        silver: amount,
      });

      this.notifyPlayer?.(playerId, `Withdrew ${amount} Silver from Guild Treasury.`, 'success');
      this.syncPrivateState?.(playerId);
      this.syncGuildToAllMembers(guild.id);
      return { ok: true };
    }

    return { ok: false, reason: 'Unknown guild action' };
  }

  update(now = Date.now()) {
    for (const [targetId, map] of this._invites.entries()) {
      for (const [gid, inv] of map.entries()) {
        if (now >= inv.expiresAt || !this.worldState.state.guilds?.[gid]) {
          map.delete(gid);
        }
      }
      if (map.size === 0) this._invites.delete(targetId);
    }
  }

  cleanupPlayer(playerId) {
    this._invites.delete(playerId);
  }
}
