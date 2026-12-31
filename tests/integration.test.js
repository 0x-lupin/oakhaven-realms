import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startServer } from '../server/index.js';
import {
  ClientMsg,
  decodePacket,
  encodePacket,
  ServerMsg,
} from '../shared/core/Protocol.js';
import {
  computeEncumbranceMultiplier,
  distance2D,
  stepDash,
  stepMovement,
} from '../shared/rules/Formulas.js';

/**
 * Lightweight test WebSocket client wrapper around Node 22's built-in global WebSocket.
 */
class TestGameClient {
  constructor(port) {
    this.port = port;
    this.ws = null;
    this.messages = [];
    this.privateState = null;
    this.welcome = null;
    this.latestSnapshot = null;
    this.tradeState = null;
    this.marketState = null;
    this.guildState = null;
    this.siegeState = null;
    this.closed = false;
    this._waiters = [];
    this._closeResolvers = [];
  }

  async connect(joinPayload) {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`);
    this.ws = ws;

    ws.addEventListener('close', (ev) => {
      this.closed = true;
      for (const fn of this._closeResolvers.splice(0)) {
        fn({ code: ev.code, reason: ev.reason });
      }
    });

    ws.addEventListener('message', (ev) => {
      const pkt = decodePacket(String(ev.data));
      if (!pkt) return;
      this.messages.push(pkt);
      if (pkt.type === ServerMsg.WELCOME) this.welcome = pkt.payload;
      if (pkt.type === ServerMsg.PRIVATE_STATE) this.privateState = pkt.payload;
      if (pkt.type === ServerMsg.SNAPSHOT || pkt.type === ServerMsg.DELTA_SNAPSHOT) {
        this.latestSnapshot = pkt.payload;
      }
      if (pkt.type === ServerMsg.TRADE_STATE) this.tradeState = pkt.payload;
      if (pkt.type === ServerMsg.MARKET_STATE) this.marketState = pkt.payload;
      if (pkt.type === ServerMsg.GUILD_STATE) this.guildState = pkt.payload;
      if (pkt.type === ServerMsg.SIEGE_STATE) this.siegeState = pkt.payload;

      for (let i = this._waiters.length - 1; i >= 0; i--) {
        const w = this._waiters[i];
        if (w.predicate(pkt)) {
          this._waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(pkt.payload);
        }
      }
    });

    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    const welcomePromise = this.waitFor(ServerMsg.WELCOME);
    const statePromise = this.waitFor(ServerMsg.PRIVATE_STATE);
    this.send(ClientMsg.JOIN, joinPayload);
    await Promise.all([welcomePromise, statePromise]);
    return this;
  }

  send(type, payload = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodePacket(type, payload));
    }
  }

  waitFor(msgType, extraCheck = () => true, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${msgType}`));
      }, timeoutMs);
      this._waiters.push({
        predicate: (pkt) => pkt.type === msgType && extraCheck(pkt.payload),
        resolve,
        timer,
      });
    });
  }

  waitForClose(timeoutMs = 4000) {
    if (this.closed) return Promise.resolve({ code: 1000, reason: '' });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for WebSocket close'));
      }, timeoutMs);
      this._closeResolvers.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

describe('Oakhaven Realms Authoritative Multiplayer Integration Suite', () => {
  let server;
  let tmpDir;
  let persistPath;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oakhaven-test-'));
    persistPath = path.join(tmpDir, 'players.json');
    server = await startServer({
      port: 0,
      host: '127.0.0.1',
      tickRate: 30,
      snapshotRate: 15,
      persistPath,
    });
  });

  after(async () => {
    if (server) await server.stop();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it('1. Serves static ES modules, JSON registries, Three.js vendor bundle, and health API', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const [htmlRes, itemsRes, threeRes, healthRes] = await Promise.all([
      fetch(`${base}/`),
      fetch(`${base}/shared/data/items.json`),
      fetch(`${base}/assets/vendor/three/three.module.min.js`),
      fetch(`${base}/api/health`),
    ]);

    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);
    assert.equal(itemsRes.status, 200);
    const items = await itemsRes.json();
    assert.ok(items.length >= 25);
    assert.equal(threeRes.status, 200);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
  });

  it('2. Isolates zone snapshots and acknowledges client prediction sequences', async () => {
    const alice = await new TestGameClient(server.port).connect({
      token: 'tok_alice_1',
      name: 'Alice',
      zoneId: 'oakhaven_city',
    });
    const bob = await new TestGameClient(server.port).connect({
      token: 'tok_bob_1',
      name: 'Bob',
      zoneId: 'whispering_wilds',
    });

    // Send sequenced movement intent from Alice and verify ackSeq reconciliation
    alice.send(ClientMsg.INPUT, { seq: 7, dirX: 1, dirZ: 0, yaw: 1.57, dt: 0.05 });
    const ackSnap = await alice.waitFor(
      ServerMsg.DELTA_SNAPSHOT,
      (p) => p.ackSeq >= 7
    );
    assert.equal(ackSnap.zoneId, 'oakhaven_city');

    // Bob is in whispering_wilds, so Alice's keyframe snapshot must NOT contain Bob
    const bobSwitch = alice.waitFor(
      ServerMsg.DELTA_SNAPSHOT,
      (p) => (p.changed || []).some((e) => e.id === bob.welcome.playerId)
    );
    bob.send(ClientMsg.CHANGE_ZONE, { zoneId: 'oakhaven_city' });
    const joinedSnap = await bobSwitch;
    assert.ok(joinedSnap.changed.some((e) => e.name === 'Bob'));

    alice.close();
    bob.close();
  });

  it('3. Enforces classless 2H weapon off-hand mutual-exclusion lockouts & dynamic hotbar skills', async () => {
    const c = await new TestGameClient(server.port).connect({
      token: 'tok_gear_3',
      name: 'GearTester',
    });

    // Starts with 1H Broadiron Sword + Oakhaven Buckler (shield_bash in slot E)
    assert.equal(c.privateState.equipment.mainHand, 'novice_sword');
    assert.equal(c.privateState.equipment.offHand, 'iron_shield');
    assert.ok(c.privateState.loadout.hotbar.includes('shield_bash'));

    // Equip 2H Pyreheart Greatstaff -> must auto-unequip shield and reshape Q/W/E hotbar!
    const nextState = c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'ember_staff'
    );
    c.send(ClientMsg.EQUIP, { itemId: 'ember_staff' });
    const updated = await nextState;

    assert.equal(updated.equipment.offHand, null);
    assert.equal(updated.loadout.offHandLocked, true);
    assert.deepEqual(updated.loadout.hotbar.slice(0, 3), [
      'firebolt',
      'magma_orb',
      'flame_pillar',
    ]);
    assert.ok(updated.inventory.slots.some((s) => s.itemId === 'iron_shield'));

    c.close();
  });

  it('4. Activates Transport Ox carry capacity only while mounted and suppresses cosmetics/mounts in Arena', async () => {
    const c = await new TestGameClient(server.port).connect({
      token: 'tok_ox_cosmetic_4',
      name: 'OxPaladin',
    });

    const unmountedCap = c.privateState.loadout.effectiveCarryCapacity;

    // Equip Cosmetic Gilded Paladin Regalia & Mount Sturdy Transport Ox
    c.send(ClientMsg.EQUIP, { itemId: 'gilded_paladin_skin' });
    await c.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.cosmetics.outfitSkin === 'gilded_paladin_skin');

    c.send(ClientMsg.TOGGLE_MOUNT, {});
    const mountedState = await c.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.mounted === true);
    assert.equal(mountedState.loadout.effectiveCarryCapacity, unmountedCap + 180);
    assert.equal(mountedState.loadout.appearance.skinUsed, 'gilded_paladin_skin');

    // Travel to Crimson Arena (allowMounts: false, allowCosmeticOverrides: false, ipSoftCap: 900)
    c.send(ClientMsg.CHANGE_ZONE, { zoneId: 'crimson_arena' });
    const arenaState = await c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.zoneId === 'crimson_arena'
    );

    assert.equal(arenaState.mounted, false, 'Must auto-dismount in no-mount zone');
    assert.equal(arenaState.loadout.appearance.skinUsed, null, 'Must hide cosmetic skin in Arena');
    assert.equal(arenaState.loadout.appearance.cosmeticsSuppressed, true);

    c.close();
  });

  it('5. Harvests multi-charge gathering nodes and awards items + Woodcutting XP', async () => {
    const c = await new TestGameClient(server.port).connect({
      token: 'tok_gather_5',
      name: 'Lumberjack',
    });

    // Teleport player next to an Oakhaven birch tree on server ECS for fast deterministic test
    const pid = c.welcome.playerId;
    const nodeId = server.ecs
      .query(['ResourceNode', 'Transform'])
      .find((id) => {
        const tf = server.ecs.getComponent(id, 'Transform');
        const n = server.ecs.getComponent(id, 'ResourceNode');
        return tf.zoneId === 'oakhaven_city' && n.nodeId === 'birch_tree';
      });
    assert.ok(nodeId);
    const nTf = server.ecs.getComponent(nodeId, 'Transform');
    const pTf = server.ecs.getComponent(pid, 'Transform');
    pTf.x = nTf.x + 1.0;
    pTf.z = nTf.z;

    const harvested = c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => (s.skillsXp.woodcutting || 0) > 0,
      5000
    );
    c.send(ClientMsg.INTERACT, { entityId: nodeId });
    const afterGather = await harvested;

    assert.ok(afterGather.skillsXp.woodcutting >= 28);
    assert.ok(afterGather.inventory.slots.some((s) => s.itemId === 'rough_log'));

    c.close();
  });

  it('6. Enforces crafting station proximity and applies Albion-style City Resource Return Rate (RRR)', async () => {
    const c = await new TestGameClient(server.port).connect({
      token: 'tok_craft_6',
      name: 'MasterSmith',
    });
    const pid = c.welcome.playerId;
    const inv = server.ecs.getComponent(pid, 'Inventory');
    inv.slots.push({ itemId: 'copper_ore', qty: 20 });

    // Far from forge (-17, 15) -> must reject
    const pTf = server.ecs.getComponent(pid, 'Transform');
    pTf.x = -17;
    pTf.z = 15;
    c.send(ClientMsg.CRAFT, { recipeId: 'smelt_copper_bar', count: 1 });
    const warnToast = await c.waitFor(ServerMsg.TOAST, (t) => /FORGE/i.test(t.message));
    assert.equal(warnToast.tone, 'warn');

    // Move next to Master Smith Torin (6.2, -3.8) and craft 10 Bronze Ingots (20 ore -> ~18% RRR refunds ore!)
    pTf.x = 6.0;
    pTf.z = -3.5;
    const crafted = c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.inventory.slots.some((sl) => sl.itemId === 'copper_bar' && sl.qty >= 10)
    );
    c.send(ClientMsg.CRAFT, { recipeId: 'smelt_copper_bar', count: 10 });
    const afterCraft = await crafted;

    const remainingOre =
      afterCraft.inventory.slots.find((sl) => sl.itemId === 'copper_ore')?.qty || 0;
    assert.ok(remainingOre >= 1, 'Oakhaven 18% RRR should refund at least 1 copper ore across 10 crafts');
    assert.ok(afterCraft.skillsXp.crafting >= 300);

    c.close();
  });

  it('7. Separates location-keyed city banks, supports weightless Bank Notes, and completes Caravan Contracts', async () => {
    const c = await new TestGameClient(server.port).connect({
      token: 'tok_econ_7',
      name: 'Caravaneer',
    });
    const pid = c.welcome.playerId;
    const pTf = server.ecs.getComponent(pid, 'Transform');

    // Stand next to Oakhaven Banker Isolde (-6.2, -3.8) and withdraw 4 copper_ore as weightless Bank Notes!
    pTf.x = -6.0;
    pTf.z = -3.6;
    const notedState = c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.inventory.slots.some((sl) => sl.itemId === 'note:copper_ore')
    );
    c.send(ClientMsg.BANK_ACTION, {
      mode: 'withdraw',
      itemId: 'copper_ore',
      qty: 4,
      asNote: true,
    });
    await notedState;

    // Accept Caravan Hauling Contract from Caravan Broker Hale (-5.5, 8.2)
    pTf.x = -5.4;
    pTf.z = 8.0;
    const contractAccepted = c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => Boolean(s.caravanContract)
    );
    c.send(ClientMsg.CARAVAN_ACTION, { mode: 'accept', contractId: 'contract_wilds_supply' });
    const withCrate = await contractAccepted;
    assert.ok(withCrate.inventory.slots.some((sl) => sl.itemId === 'caravan_crate'));

    // Ride to the Frontier Caravan Gate (-9.5, 11.5) to haul cargo into Whispering Wilds
    pTf.x = -9.5;
    pTf.z = 11.5;
    c.send(ClientMsg.CHANGE_ZONE, { zoneId: 'whispering_wilds' });
    const wildsState = await c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.zoneId === 'whispering_wilds'
    );
    assert.equal(wildsState.localBank.length, 0, 'Outpost vault must not share Oakhaven vault items');

    // Move to Frontier Quartermaster Senna (21.5, -16.5) and deliver the Caravan Supply Crate!
    pTf.x = 21.2;
    pTf.z = -16.4;
    const silverBefore = wildsState.inventory.silver;
    const delivered = c.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.caravanContract === null && s.inventory.silver > silverBefore
    );
    c.send(ClientMsg.CARAVAN_ACTION, { mode: 'deliver' });
    const afterDelivery = await delivered;
    assert.equal(afterDelivery.inventory.silver, silverBefore + 195);
    assert.ok(afterDelivery.skillsXp.hauling >= 95);

    c.close();
  });

  it('8. Blocks PvP in safe zones, enables PvP dynamically on live zoneRules Siege update, and executes atomic P2P Trade', async () => {
    const p1 = await new TestGameClient(server.port).connect({
      token: 'tok_pvp_a8',
      name: 'DuelistA',
    });
    const p2 = await new TestGameClient(server.port).connect({
      token: 'tok_pvp_b8',
      name: 'DuelistB',
    });

    const id1 = p1.welcome.playerId;
    const id2 = p2.welcome.playerId;
    const tf1 = server.ecs.getComponent(id1, 'Transform');
    const tf2 = server.ecs.getComponent(id2, 'Transform');
    tf1.x = 0;
    tf1.z = 3;
    tf2.x = 1.5;
    tf2.z = 3;

    // 1. Two-Phase Atomic Player-to-Player Trade in safe Oakhaven
    const tradeInvite = p2.waitFor(
      ServerMsg.TRADE_STATE,
      (t) => t.pending === true && t.incoming === true
    );
    p1.send(ClientMsg.TRADE_ACTION, { mode: 'request', targetId: id2 });
    const invite = await tradeInvite;
    assert.ok(invite.tradeId, 'Expected tradeId on pending invite');

    const tradeOpened = p2.waitFor(ServerMsg.TRADE_STATE, (t) => t.active === true);
    p2.send(ClientMsg.TRADE_ACTION, { mode: 'accept', tradeId: invite.tradeId });
    await tradeOpened;

    p1.send(ClientMsg.TRADE_ACTION, {
      mode: 'offer',
      silver: 50,
      items: [{ itemId: 'grilled_trout', qty: 2 }],
    });
    await p2.waitFor(ServerMsg.TRADE_STATE, (t) => t.offers?.[id1]?.silver === 50);

    const p2Paid = p2.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.inventory.silver === 330);
    p1.send(ClientMsg.TRADE_ACTION, { mode: 'confirm' });
    p2.send(ClientMsg.TRADE_ACTION, { mode: 'confirm' });
    const p2AfterTrade = await p2Paid;
    assert.equal(p2AfterTrade.inventory.silver, 330);

    // 2. PvP attack in safe city must NOT reduce p2's HP
    const hpBefore = server.ecs.getComponent(id2, 'CombatState').hp;
    p1.send(ClientMsg.USE_SKILL, { skillId: 'heroic_lunge', targetId: id2 });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(server.ecs.getComponent(id2, 'CombatState').hp, hpBefore);

    // 3. Dynamically flip zoneRules to City Siege -> PvP attack now lands immediately!
    const rulesChanged = p2.waitFor(
      ServerMsg.ZONE_RULES_SYNC,
      (z) => z.rules.pvpMode === 'siege'
    );
    server.zoneManager.setZoneRules('oakhaven_city', {
      _siegeEventActive: true,
      pvpMode: 'siege',
      allowCosmeticOverrides: false,
      allowMounts: false,
    });
    await rulesChanged;

    const hitEvent = p2.waitFor(
      ServerMsg.COMBAT_EVENT,
      (ev) => ev.kind === 'damage' && ev.targetId === id2
    );
    p1.send(ClientMsg.USE_SKILL, { skillId: 'cleave_strike', aimX: tf2.x, aimZ: tf2.z });
    const dmgEv = await hitEvent;
    assert.ok(dmgEv.amount > 0);
    assert.ok(server.ecs.getComponent(id2, 'CombatState').hp < hpBefore);

    // Restore peace in Oakhaven
    server.zoneManager.resetZoneRules('oakhaven_city');
    p1.close();
    p2.close();
  });

  it('9. Persists character gear, silver, and skills across disconnect & reconnect', async () => {
    const token = 'tok_persist_hero_9';
    const first = await new TestGameClient(server.port).connect({
      token,
      name: 'PersistentHero',
    });

    first.send(ClientMsg.EQUIP, { itemId: 'whisper_bow' });
    await first.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.equipment.mainHand === 'whisper_bow');
    first.close();

    // Wait briefly for disconnect flush
    await new Promise((r) => setTimeout(r, 120));

    const second = await new TestGameClient(server.port).connect({ token });
    assert.equal(second.privateState.name, 'PersistentHero');
    assert.equal(second.privateState.equipment.mainHand, 'whisper_bow');
    assert.ok(second.privateState.loadout.hotbar.includes('piercing_arrow'));
    second.close();
  });

  it('10. Supports full gameplay over HTTP RPC polling fallback (/api/rpc) when WebSockets are unavailable', async () => {
    const rpcUrl = `http://127.0.0.1:${server.port}/api/rpc`;

    const joinRes = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sid: null,
        packets: [encodePacket(ClientMsg.JOIN, { token: 'tok_http_10', name: 'ProxyTraveler' })],
      }),
    });
    assert.equal(joinRes.status, 200);
    const joinData = await joinRes.json();
    assert.ok(typeof joinData.sid === 'string' && joinData.sid.startsWith('http_'));

    const joinPkts = joinData.packets.map((raw) => decodePacket(raw)).filter(Boolean);
    const welcome = joinPkts.find((p) => p.type === ServerMsg.WELCOME);
    const priv = joinPkts.find((p) => p.type === ServerMsg.PRIVATE_STATE);
    assert.ok(welcome, 'Expected WELCOME packet over HTTP RPC');
    assert.equal(welcome.payload.name, 'ProxyTraveler');
    assert.ok(priv, 'Expected PRIVATE_STATE packet over HTTP RPC');

    // Wait one snapshot interval and toggle mount over the same HTTP session
    await new Promise((r) => setTimeout(r, 90));
    const mountRes = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sid: joinData.sid,
        packets: [encodePacket(ClientMsg.TOGGLE_MOUNT, {})],
      }),
    });
    assert.equal(mountRes.status, 200);
    const mountData = await mountRes.json();
    const mountPkts = mountData.packets.map((raw) => decodePacket(raw)).filter(Boolean);
    const updatedPriv = mountPkts.find((p) => p.type === ServerMsg.PRIVATE_STATE);
    const snap = mountPkts.find(
      (p) => p.type === ServerMsg.SNAPSHOT || p.type === ServerMsg.DELTA_SNAPSHOT
    );
    assert.ok(updatedPriv && updatedPriv.payload.mounted === true, 'Expected mounted=true via HTTP RPC');
    assert.ok(snap, 'Expected world snapshot via HTTP RPC');
  });

  it('11. Enforces two-phase P2P trading, blocks duplicate-item dupes & cargo trades, and cancels out-of-range trades', async () => {
    const t1 = await new TestGameClient(server.port).connect({
      token: 'tok_trade_sec_a11',
      name: 'TraderA',
    });
    const t2 = await new TestGameClient(server.port).connect({
      token: 'tok_trade_sec_b11',
      name: 'TraderB',
    });

    const id1 = t1.welcome.playerId;
    const id2 = t2.welcome.playerId;
    const tf1 = server.ecs.getComponent(id1, 'Transform');
    const tf2 = server.ecs.getComponent(id2, 'Transform');
    tf1.x = 0;
    tf1.z = 3;
    tf2.x = 2;
    tf2.z = 3;

    const inv1 = server.ecs.getComponent(id1, 'Inventory');
    assert.ok(inv1.slots.some((s) => s.itemId === 'ember_staff' && s.qty === 1));
    inv1.slots.push({ itemId: 'caravan_crate', qty: 1 });

    // Request creates pending invite; offers must be rejected until partner accepts
    const pendingInvite = t2.waitFor(
      ServerMsg.TRADE_STATE,
      (t) => t.pending === true && t.incoming === true
    );
    t1.send(ClientMsg.TRADE_ACTION, { mode: 'request', targetId: id2 });
    const invMsg = await pendingInvite;

    t1.send(ClientMsg.TRADE_ACTION, { mode: 'offer', silver: 40, items: [] });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t2.tradeState?.active, false, 'Trade must not activate before accept');

    // Accept opens active session
    const opened = t1.waitFor(ServerMsg.TRADE_STATE, (t) => t.active === true);
    t2.send(ClientMsg.TRADE_ACTION, { mode: 'accept', tradeId: invMsg.tradeId });
    await opened;

    // Offering untradeable cargo crate must be rejected
    const cargoWarn = t1.waitFor(ServerMsg.TOAST, (toast) => /cannot be traded/i.test(toast.message));
    t1.send(ClientMsg.TRADE_ACTION, {
      mode: 'offer',
      silver: 0,
      items: [{ itemId: 'caravan_crate', qty: 1 }],
    });
    await cargoWarn;

    // Offering duplicate itemId entries for 1 owned ember_staff must aggregate & clamp to qty 1
    const offerSynced = t2.waitFor(
      ServerMsg.TRADE_STATE,
      (t) => t.active === true && (t.offers?.[id1]?.items?.length || 0) === 1
    );
    t1.send(ClientMsg.TRADE_ACTION, {
      mode: 'offer',
      silver: 0,
      items: [
        { itemId: 'ember_staff', qty: 1 },
        { itemId: 'ember_staff', qty: 1 },
      ],
    });
    const synced = await offerSynced;
    assert.equal(synced.offers[id1].items.length, 1);
    assert.equal(synced.offers[id1].items[0].itemId, 'ember_staff');
    assert.equal(synced.offers[id1].items[0].qty, 1, 'Duplicate offer entries must clamp to owned qty');

    // Moving beyond trade maxDistance auto-cancels the active trade on server tick
    const autoClosed = t1.waitFor(ServerMsg.TRADE_STATE, (t) => t.active === false);
    tf2.x = 25;
    await autoClosed;

    t1.close();
    t2.close();
  });

  it('12. Restricts City Siege declaration to verified admins and applies data-driven siege rules', async () => {
    const guest = await new TestGameClient(server.port).connect({
      token: 'tok_siege_guest_12',
      name: 'Citizen',
    });
    const warden = await new TestGameClient(server.port).connect({
      token: 'tok_siege_admin_12',
      name: 'Warden',
    });

    assert.equal(guest.welcome.isAdmin, false);
    assert.equal(warden.welcome.isAdmin, false);

    // Unprivileged player cannot declare siege
    const denied = guest.waitFor(ServerMsg.TOAST, (t) => /Realm Wardens|admins/i.test(t.message));
    guest.send(ClientMsg.TOGGLE_SIEGE, { zoneId: 'oakhaven_city' });
    await denied;
    assert.equal(server.zoneManager.getZoneRules('oakhaven_city').pvpMode, 'safe');

    // Elevated admin toggles Siege ON and OFF using data-driven zone rules
    server.ecs.getComponent(warden.welcome.playerId, 'Player').isAdmin = true;
    const siegeOn = guest.waitFor(
      ServerMsg.ZONE_RULES_SYNC,
      (z) => z.zoneId === 'oakhaven_city' && z.rules.pvpMode === 'siege'
    );
    warden.send(ClientMsg.TOGGLE_SIEGE, { zoneId: 'oakhaven_city' });
    const onRules = await siegeOn;
    assert.equal(onRules.rules.deathRule, 'partial_loot');
    assert.equal(onRules.rules.allowMounts, false);
    assert.equal(onRules.rules.allowCosmeticOverrides, false);

    const siegeOff = guest.waitFor(
      ServerMsg.ZONE_RULES_SYNC,
      (z) => z.zoneId === 'oakhaven_city' && z.rules.pvpMode === 'safe'
    );
    warden.send(ClientMsg.TOGGLE_SIEGE, { zoneId: 'oakhaven_city' });
    const offRules = await siegeOff;
    assert.equal(offRules.rules.deathRule, 'safe');

    guest.close();
    warden.close();
  });

  it('13. Requires party invites, enforces leader authority, and blocks Raid Boss difficulty changes mid-fight', async () => {
    const leader = await new TestGameClient(server.port).connect({
      token: 'tok_party_lead_13',
      name: 'RaidLeader',
    });
    const mate = await new TestGameClient(server.port).connect({
      token: 'tok_party_mate_13',
      name: 'RaidMate',
    });
    const outsider = await new TestGameClient(server.port).connect({
      token: 'tok_party_out_13',
      name: 'Uninvited',
    });

    const leadId = leader.welcome.playerId;
    const mateId = mate.welcome.playerId;
    const outId = outsider.welcome.playerId;

    // Leader forms party
    const created = leader.waitFor(ServerMsg.PARTY_STATE, (p) => Boolean(p.party?.id));
    leader.send(ClientMsg.PARTY_ACTION, { mode: 'create' });
    const createdState = await created;
    const partyId = createdState.party.id;

    // Uninvited player cannot force-join by guessing partyId
    const joinDenied = outsider.waitFor(ServerMsg.TOAST, (t) => /valid party invite/i.test(t.message));
    outsider.send(ClientMsg.PARTY_ACTION, { mode: 'join', partyId });
    await joinDenied;

    // Leader invites mate -> mate joins cleanly
    const inviteReceived = mate.waitFor(ServerMsg.PARTY_STATE, (p) => p.invitePartyId === partyId);
    leader.send(ClientMsg.PARTY_ACTION, { mode: 'invite', targetId: mateId });
    await inviteReceived;

    const mateJoined = leader.waitFor(
      ServerMsg.PARTY_STATE,
      (p) => p.party?.members?.length === 2
    );
    mate.send(ClientMsg.PARTY_ACTION, { mode: 'join', partyId });
    await mateJoined;

    // Non-leader cannot invite or toggle raid difficulty
    const nonLeadInvite = mate.waitFor(ServerMsg.TOAST, (t) => /Only the party leader/i.test(t.message));
    mate.send(ClientMsg.PARTY_ACTION, { mode: 'invite', targetId: outId });
    await nonLeadInvite;

    const nonLeadDiff = mate.waitFor(ServerMsg.TOAST, (t) => /Only the party leader/i.test(t.message));
    mate.send(ClientMsg.PARTY_ACTION, { mode: 'difficulty', difficulty: 'heroic' });
    await nonLeadDiff;

    // Locate Obsidian Warden raid boss
    const bossId = server.ecs
      .query(['Mob', 'CombatState'])
      .find((id) => server.ecs.getComponent(id, 'Mob').mobId === 'obsidian_warden');
    assert.ok(bossId, 'Expected obsidian_warden boss entity');
    const bossMob = server.ecs.getComponent(bossId, 'Mob');
    const bossCombat = server.ecs.getComponent(bossId, 'CombatState');
    assert.equal(bossCombat.maxHp, 1350);

    // Put boss mid-fight with leader inside Obsidian Citadel so AI does not cross-zone leash
    const bossTf = server.ecs.getComponent(bossId, 'Transform');
    const leadTf = server.ecs.getComponent(leadId, 'Transform');
    leadTf.zoneId = 'obsidian_citadel';
    leadTf.x = bossTf.x + 2.5;
    leadTf.z = bossTf.z;
    bossCombat.hp = 900;
    bossMob.targetId = leadId;
    bossMob.state = 'chase';
    bossCombat.lastCombatAt = Date.now();

    const midFightBlocked = leader.waitFor(
      ServerMsg.TOAST,
      (t) => /active encounter/i.test(t.message)
    );
    leader.send(ClientMsg.PARTY_ACTION, { mode: 'difficulty', difficulty: 'heroic' });
    await midFightBlocked;
    assert.equal(bossCombat.hp, 900, 'Mid-fight difficulty attempt must not heal/reset boss');
    assert.equal(bossCombat.maxHp, 1350);

    // Reset boss out of combat -> leader scales to Heroic (1350 * 1.45 = 1958) and back to Normal
    leadTf.zoneId = 'oakhaven_city';
    bossCombat.hp = bossCombat.maxHp;
    bossMob.targetId = null;
    bossMob.state = 'idle';
    bossCombat.lastCombatAt = 0;

    const heroicSynced = leader.waitFor(
      ServerMsg.PARTY_STATE,
      (p) => p.party?.raidDifficulty === 'heroic'
    );
    leader.send(ClientMsg.PARTY_ACTION, { mode: 'difficulty', difficulty: 'heroic' });
    await heroicSynced;
    assert.equal(bossCombat.maxHp, Math.round(1350 * 1.45));

    const normalSynced = leader.waitFor(
      ServerMsg.PARTY_STATE,
      (p) => p.party?.raidDifficulty === 'normal'
    );
    leader.send(ClientMsg.PARTY_ACTION, { mode: 'difficulty', difficulty: 'normal' });
    await normalSynced;
    assert.equal(bossCombat.maxHp, 1350);

    leader.close();
    mate.close();
    outsider.close();
  });

  it('14. Enforces combat-lock travel/unflag restrictions and requires physical Caravan Gates when hauling cargo', async () => {
    const f1 = await new TestGameClient(server.port).connect({
      token: 'tok_lock_a14',
      name: 'CombatLockA',
      zoneId: 'whispering_wilds',
    });
    const f2 = await new TestGameClient(server.port).connect({
      token: 'tok_lock_b14',
      name: 'CombatLockB',
      zoneId: 'whispering_wilds',
    });

    const id1 = f1.welcome.playerId;
    const id2 = f2.welcome.playerId;
    const tf1 = server.ecs.getComponent(id1, 'Transform');
    const tf2 = server.ecs.getComponent(id2, 'Transform');
    tf1.x = -18;
    tf1.z = 14;
    tf2.x = -16.5;
    tf2.z = 14;

    const flag1 = f1.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.pvpFlagged === true);
    const flag2 = f2.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.pvpFlagged === true);
    f1.send(ClientMsg.CHANGE_ZONE, { pvpFlagged: true });
    f2.send(ClientMsg.CHANGE_ZONE, { pvpFlagged: true });
    await Promise.all([flag1, flag2]);

    // Land a PvP blow to trigger combat lock on both fighters
    const hit = f2.waitFor(ServerMsg.COMBAT_EVENT, (ev) => ev.kind === 'damage' && ev.targetId === id2);
    f1.send(ClientMsg.USE_SKILL, { skillId: 'cleave_strike', aimX: tf2.x, aimZ: tf2.z });
    await hit;

    // Combat-locked player cannot zone-hop or stand down PvP flag
    const travelBlocked = f1.waitFor(ServerMsg.TOAST, (t) => /while in combat/i.test(t.message));
    f1.send(ClientMsg.CHANGE_ZONE, { zoneId: 'oakhaven_city' });
    await travelBlocked;
    assert.equal(tf1.zoneId, 'whispering_wilds');

    const unflagBlocked = f1.waitFor(ServerMsg.TOAST, (t) => /while in combat/i.test(t.message));
    f1.send(ClientMsg.CHANGE_ZONE, { pvpFlagged: false });
    await unflagBlocked;
    assert.equal(server.ecs.getComponent(id1, 'Player').pvpFlagged, true);

    // Caravan gate checks for cargo haulers
    const hauler = await new TestGameClient(server.port).connect({
      token: 'tok_hauler_14',
      name: 'GateHauler',
      zoneId: 'oakhaven_city',
    });
    const hId = hauler.welcome.playerId;
    const hTf = server.ecs.getComponent(hId, 'Transform');
    hTf.x = -5.4;
    hTf.z = 8.0;
    const signed = hauler.waitFor(ServerMsg.PRIVATE_STATE, (s) => Boolean(s.caravanContract));
    hauler.send(ClientMsg.CARAVAN_ACTION, { mode: 'accept', contractId: 'contract_wilds_supply' });
    await signed;

    // Remote fast-travel away from gate is blocked
    hTf.x = 0;
    hTf.z = 0;
    const remoteBlocked = hauler.waitFor(ServerMsg.TOAST, (t) => /Caravan Gate/i.test(t.message));
    hauler.send(ClientMsg.CHANGE_ZONE, { zoneId: 'whispering_wilds' });
    await remoteBlocked;
    assert.equal(hTf.zoneId, 'oakhaven_city');

    // Non-cargo portal (Colosseum Arch) rejects cargo
    hTf.x = 8.5;
    hTf.z = 11.5;
    const portalBlocked = hauler.waitFor(ServerMsg.TOAST, (t) => /cannot pass/i.test(t.message));
    hauler.send(ClientMsg.CHANGE_ZONE, { zoneId: 'crimson_arena' });
    await portalBlocked;
    assert.equal(hTf.zoneId, 'oakhaven_city');

    // Cargo-enabled Frontier Caravan Gate succeeds
    hTf.x = -9.5;
    hTf.z = 11.5;
    const gateTravel = hauler.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.zoneId === 'whispering_wilds'
    );
    hauler.send(ClientMsg.CHANGE_ZONE, { zoneId: 'whispering_wilds' });
    await gateTravel;

    f1.close();
    f2.close();
    hauler.close();
  });

  it('15. Stops homing dashes against world obstacles without wall-tunneling and clamps dashes inside zone bounds', async () => {
    const dasher = await new TestGameClient(server.port).connect({
      token: 'tok_dash_a15',
      name: 'LungeTester',
      zoneId: 'oakhaven_city',
    });
    const target = await new TestGameClient(server.port).connect({
      token: 'tok_dash_b15',
      name: 'WallTarget',
      zoneId: 'oakhaven_city',
    });

    const dId = dasher.welcome.playerId;
    const tId = target.welcome.playerId;
    const dTf = server.ecs.getComponent(dId, 'Transform');
    const tTf = server.ecs.getComponent(tId, 'Transform');

    // Place dasher and target directly across Oakhaven's central fountain (0, -1, radius 2.1)
    dTf.x = 0;
    dTf.z = -4.2;
    tTf.x = 0;
    tTf.z = 2.5;

    server.zoneManager.setZoneRules('oakhaven_city', {
      _siegeEventActive: true,
      pvpMode: 'siege',
      deathRule: 'safe',
    });

    try {
      const hpBefore = server.ecs.getComponent(tId, 'CombatState').hp;
      const blockedEv = dasher.waitFor(
        ServerMsg.COMBAT_EVENT,
        (ev) => ev.kind === 'text' && ev.targetId === dId && ev.label === 'BLOCKED!'
      );
      dasher.send(ClientMsg.USE_SKILL, { skillId: 'heroic_lunge', targetId: tId });
      await blockedEv;

      // Must stop outside fountain obstacle radius (2.1 + 0.55) on the north side and deal 0 damage
      assert.ok(
        distance2D(dTf.x, dTf.z, 0, -1) >= 2.1 + 0.54,
        `Dasher must stop outside fountain collision radius (got x=${dTf.x}, z=${dTf.z})`
      );
      assert.ok(dTf.z < -1, 'Dasher must not tunnel past the central fountain');
      assert.equal(server.ecs.getComponent(tId, 'CombatState').hp, hpBefore);

      // Verify stepDash clamps targets outside zone bounds
      const zone = server.zoneManager.getZone('oakhaven_city');
      const clamped = stepDash({
        x: 35,
        z: 31,
        targetX: 120,
        targetZ: 120,
        stopOffset: 0.5,
        substepDist: 0.4,
        entityRadius: 0.55,
        zone,
      });
      assert.ok(Math.abs(clamped.x) <= zone.bounds.halfWidth - 0.54);
      assert.ok(Math.abs(clamped.z) <= zone.bounds.halfDepth - 0.54);
    } finally {
      server.zoneManager.resetZoneRules('oakhaven_city');
      dasher.close();
      target.close();
    }
  });

  it('16. Drops partial_loot Silver & items into a ground LootBag with killer priority and despawns once claimed', async () => {
    const killer = await new TestGameClient(server.port).connect({
      token: 'tok_loot_k16',
      name: 'Victor',
      zoneId: 'oakhaven_city',
    });
    const victim = await new TestGameClient(server.port).connect({
      token: 'tok_loot_v16',
      name: 'Fallen',
      zoneId: 'oakhaven_city',
    });
    const bystander = await new TestGameClient(server.port).connect({
      token: 'tok_loot_b16',
      name: 'Scavenger',
      zoneId: 'oakhaven_city',
    });

    const kId = killer.welcome.playerId;
    const vId = victim.welcome.playerId;
    const bId = bystander.welcome.playerId;

    const kTf = server.ecs.getComponent(kId, 'Transform');
    const vTf = server.ecs.getComponent(vId, 'Transform');
    const bTf = server.ecs.getComponent(bId, 'Transform');
    kTf.x = 5;
    kTf.z = 5;
    vTf.x = 6.2;
    vTf.z = 5;
    bTf.x = 6.2;
    bTf.z = 6.2;

    const vInv = server.ecs.getComponent(vId, 'Inventory');
    vInv.silver = 200;
    vInv.slots = [{ itemId: 'grilled_trout', qty: 4 }];
    const vCombat = server.ecs.getComponent(vId, 'CombatState');
    vCombat.hp = 10;

    server.zoneManager.setZoneRules('oakhaven_city', {
      _siegeEventActive: true,
      pvpMode: 'siege',
      deathRule: 'partial_loot',
    });

    try {
      const bagToast = killer.waitFor(
        ServerMsg.TOAST,
        (t) => /dropped a Loot Bag/i.test(t.message)
      );
      killer.send(ClientMsg.USE_SKILL, { skillId: 'cleave_strike', aimX: vTf.x, aimZ: vTf.z });
      await bagToast;

      const bagId = server.ecs
        .query(['LootBag', 'Transform'])
        .find((id) => server.ecs.getComponent(id, 'LootBag').victimId === vId);
      assert.ok(bagId, 'Expected LootBag entity on partial_loot player death');

      const bag = server.ecs.getComponent(bagId, 'LootBag');
      assert.equal(bag.silver, 30, 'Expected 15% of 200 Silver dropped into LootBag');
      assert.equal(vInv.silver, 170);
      assert.ok(
        bag.items.some((it) => it.itemId === 'grilled_trout' && it.qty === 1),
        'Expected 25% of 4 grilled_trout dropped into LootBag'
      );
      assert.equal(bag.ownerId, kId);

      // Bystander is blocked during owner priority window
      const priorityWarn = bystander.waitFor(
        ServerMsg.TOAST,
        (t) => /Reserved for/i.test(t.message)
      );
      bystander.send(ClientMsg.INTERACT, { entityId: bagId });
      await priorityWarn;
      assert.ok(server.ecs.hasEntity(bagId));
      assert.equal(bag.silver, 30);

      // Killer claims LootBag -> receives silver + items and bag despawns
      const killerSilverBefore = server.ecs.getComponent(kId, 'Inventory').silver;
      const killerPaid = killer.waitFor(
        ServerMsg.PRIVATE_STATE,
        (s) => s.inventory.silver === killerSilverBefore + 30
      );
      killer.send(ClientMsg.INTERACT, { entityId: bagId });
      await killerPaid;
      assert.equal(server.ecs.hasEntity(bagId), false, 'Emptied LootBag must despawn');
    } finally {
      server.zoneManager.resetZoneRules('oakhaven_city');
      killer.close();
      victim.close();
      bystander.close();
    }
  });

  it('17. Enforces per-session token-bucket rate limits on chat spam and disconnects action packet floods', async () => {
    const spammer = await new TestGameClient(server.port).connect({
      token: 'tok_rl_spam_17',
      name: 'Spammer',
      zoneId: 'oakhaven_city',
    });
    const listener = await new TestGameClient(server.port).connect({
      token: 'tok_rl_listen_17',
      name: 'Listener',
      zoneId: 'oakhaven_city',
    });

    const chatWarn = spammer.waitFor(ServerMsg.TOAST, (t) => /too quickly/i.test(t.message));
    for (let i = 0; i < 12; i++) {
      spammer.send(ClientMsg.CHAT, { text: `RLTEST_${i}` });
    }
    await chatWarn;
    await new Promise((r) => setTimeout(r, 150));

    const delivered = listener.messages.filter(
      (m) => m.type === ServerMsg.CHAT && /^RLTEST_/.test(m.payload?.text || '')
    );
    assert.ok(
      delivered.length >= 1 && delivered.length <= 5,
      `Expected <= 5 chat messages broadcast during burst (got ${delivered.length})`
    );

    // Flood action packets past actions.capacity (30) + maxStrikes (25) -> server disconnects abuser
    const flooder = await new TestGameClient(server.port).connect({
      token: 'tok_rl_flood_17',
      name: 'Flooder',
      zoneId: 'oakhaven_city',
    });
    const closedPromise = flooder.waitForClose(4000);
    for (let i = 0; i < 70; i++) {
      flooder.send(ClientMsg.TOGGLE_MOUNT, {});
    }
    await closedPromise;
    assert.equal(flooder.closed, true, 'Abusive action flooder must be disconnected');

    spammer.close();
    listener.close();
  });

  it('18. Rolls Masterpiece crafting quality tiers, scales loadout IP & stats, and preserves quality across unequip/re-equip', async () => {
    const crafter = await new TestGameClient(server.port).connect({
      token: 'tok_qual_18',
      name: 'ArtisanMaster',
      zoneId: 'oakhaven_city',
    });

    const pid = crafter.welcome.playerId;
    const pTf = server.ecs.getComponent(pid, 'Transform');
    const inv = server.ecs.getComponent(pid, 'Inventory');
    const skills = server.ecs.getComponent(pid, 'Skills');
    skills.xp.crafting = 1500;
    pTf.x = 6.0;
    pTf.z = -3.5;

    // Give materials for Nightblade Twin Daggers plus a normal baseline copy
    inv.slots.push(
      { itemId: 'sunsteel_bar', qty: 2 },
      { itemId: 'shadow_shard', qty: 2 },
      { itemId: 'cured_leather', qty: 1 },
      { itemId: 'nightblade_daggers', qty: 1 }
    );

    const origRng = server.craftingSystem._rng;
    server.craftingSystem._rng = () => 0.999;
    try {
      const craftedPromise = crafter.waitFor(
        ServerMsg.PRIVATE_STATE,
        (s) => s.inventory.slots.some((sl) => sl.itemId === 'nightblade_daggers@masterpiece')
      );
      crafter.send(ClientMsg.CRAFT, { recipeId: 'forge_nightblade_daggers', count: 1 });
      await craftedPromise;
    } finally {
      server.craftingSystem._rng = origRng;
    }

    // Equip Normal copy first to measure baseline IP & Attack Power
    const normalEquipped = crafter.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'nightblade_daggers'
    );
    crafter.send(ClientMsg.EQUIP, { itemId: 'nightblade_daggers' });
    const baseState = await normalEquipped;

    // Equip Masterpiece copy -> must add +130 IP and ~1.26x weapon Attack Power
    const mpEquipped = crafter.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'nightblade_daggers@masterpiece'
    );
    crafter.send(ClientMsg.EQUIP, { itemId: 'nightblade_daggers@masterpiece' });
    const mpState = await mpEquipped;

    assert.equal(mpState.loadout.equippedQualities.mainHand, 'masterpiece');
    // Masterpiece adds +130 IP to weapon, averaged across 3 equipped combat slots -> +43 avg rawIp
    assert.equal(mpState.loadout.rawIp, baseState.loadout.rawIp + Math.round(130 / 3));
    assert.ok(
      mpState.loadout.attackPower > baseState.loadout.attackPower,
      `Expected Masterpiece attackPower (${mpState.loadout.attackPower}) > Normal (${baseState.loadout.attackPower})`
    );

    // Unequip must preserve @masterpiece suffix in inventory
    const unequipped = crafter.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) =>
        s.equipment.mainHand === null &&
        s.inventory.slots.some((sl) => sl.itemId === 'nightblade_daggers@masterpiece')
    );
    crafter.send(ClientMsg.UNEQUIP, { slot: 'mainHand' });
    await unequipped;

    crafter.close();
  });

  it('19. Executes T4 weapon skills (Stealth/Execute, Nature Heal, Frost Stun) and full-loot drops in Ashen Wastes', async () => {
    const rogue = await new TestGameClient(server.port).connect({
      token: 'tok_t4_rogue_19',
      name: 'ShadowBlade',
      zoneId: 'ashen_wastes',
    });
    const prey = await new TestGameClient(server.port).connect({
      token: 'tok_t4_prey_19',
      name: 'WastesRaider',
      zoneId: 'ashen_wastes',
    });

    const rId = rogue.welcome.playerId;
    const pId = prey.welcome.playerId;
    const rTf = server.ecs.getComponent(rId, 'Transform');
    const pTf = server.ecs.getComponent(pId, 'Transform');
    rTf.x = -20;
    rTf.z = 16;
    pTf.x = -18.4;
    pTf.z = 16;

    const rInv = server.ecs.getComponent(rId, 'Inventory');
    rInv.slots.push(
      { itemId: 'nightblade_daggers', qty: 1 },
      { itemId: 'lifebloom_staff', qty: 1 },
      { itemId: 'glacial_staff', qty: 1 }
    );

    // 1. Nightblade Daggers: Smoke Vanish (stealth) + Eviscerate (execute crit below 40% HP)
    const daggersOn = rogue.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'nightblade_daggers'
    );
    rogue.send(ClientMsg.EQUIP, { itemId: 'nightblade_daggers' });
    await daggersOn;

    const stealthed = rogue.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => (s.statuses || []).some((st) => st.kind === 'stealth')
    );
    rogue.send(ClientMsg.USE_SKILL, { skillId: 'smoke_vanish' });
    await stealthed;

    const preyCombat = server.ecs.getComponent(pId, 'CombatState');
    preyCombat.hp = Math.max(40, Math.floor(preyCombat.maxHp * 0.35));

    const critHit = prey.waitFor(
      ServerMsg.COMBAT_EVENT,
      (ev) => ev.kind === 'damage' && ev.targetId === pId && ev.crit === true
    );
    rogue.send(ClientMsg.USE_SKILL, { skillId: 'eviscerate', targetId: pId });
    const critEv = await critHit;
    assert.equal(critEv.crit, true, 'Eviscerate below 40% HP must trigger execute crit');
    assert.equal(
      (server.ecs.getComponent(rId, 'CombatState').statuses || []).some((st) => st.kind === 'stealth'),
      false,
      'Attacking must break stealth'
    );

    // 2. Glacial Staff: Frozen Prison applies stun
    const glacialOn = rogue.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'glacial_staff'
    );
    rogue.send(ClientMsg.EQUIP, { itemId: 'glacial_staff' });
    await glacialOn;

    preyCombat.hp = preyCombat.maxHp;
    const stunned = prey.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => (s.statuses || []).some((st) => st.kind === 'stun')
    );
    rogue.send(ClientMsg.USE_SKILL, { skillId: 'frozen_prison', targetId: pId });
    await stunned;

    // 3. Lifebloom Staff: Living Bloom heals caster and applies bloom_hot HoT
    const bloomOn = rogue.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'lifebloom_staff'
    );
    rogue.send(ClientMsg.EQUIP, { itemId: 'lifebloom_staff' });
    await bloomOn;

    const rCombat = server.ecs.getComponent(rId, 'CombatState');
    rCombat.hp = Math.max(20, rCombat.maxHp - 80);
    const healEv = rogue.waitFor(
      ServerMsg.COMBAT_EVENT,
      (ev) => ev.kind === 'heal' && ev.targetId === rId
    );
    rogue.send(ClientMsg.USE_SKILL, { skillId: 'living_bloom' });
    const healed = await healEv;
    assert.ok(healed.amount > 0);
    assert.ok(
      (rCombat.statuses || []).some((st) => st.kind === 'hot'),
      'Living Bloom must apply bloom_hot HoT'
    );

    // 4. Full-Loot PvP death in Ashen Wastes drops 100% Silver, inventory, AND equipped gear into LootBag
    const pInv = server.ecs.getComponent(pId, 'Inventory');
    pInv.silver = 180;
    pInv.slots = [{ itemId: 'shadow_shard', qty: 3 }];
    preyCombat.hp = 5;

    const daggersBack = rogue.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.equipment.mainHand === 'nightblade_daggers'
    );
    rogue.send(ClientMsg.EQUIP, { itemId: 'nightblade_daggers' });
    await daggersBack;

    const bagDropped = rogue.waitFor(
      ServerMsg.TOAST,
      (t) => /dropped a Loot Bag/i.test(t.message)
    );
    rogue.send(ClientMsg.USE_SKILL, { skillId: 'shadow_slash', aimX: pTf.x, aimZ: pTf.z });
    await bagDropped;

    const bagId = server.ecs
      .query(['LootBag', 'Transform'])
      .find((id) => server.ecs.getComponent(id, 'LootBag').victimId === pId);
    assert.ok(bagId, 'Expected full-loot LootBag in Ashen Wastes');
    const bag = server.ecs.getComponent(bagId, 'LootBag');
    assert.equal(bag.silver, 180, 'Full-loot zone must drop 100% of Silver');
    assert.equal(pInv.silver, 0);
    assert.ok(
      bag.items.some((it) => it.itemId === 'shadow_shard' && it.qty === 3),
      'Full-loot zone must drop inventory items'
    );
    assert.ok(
      bag.items.some((it) => it.itemId === 'novice_sword'),
      'Full-loot zone must drop equipped gear into LootBag'
    );
    assert.equal(server.ecs.getComponent(pId, 'Equipment').mainHand, null);

    rogue.close();
    prey.close();
  });

  it('20. Runs Regional Player Auction House order matching, price-improvement refunds, escrow claim, cancel, and zone isolation', async () => {
    const seller = await new TestGameClient(server.port).connect({
      token: 'tok_mkt_seller_20',
      name: 'MarketSeller',
      zoneId: 'oakhaven_city',
    });
    const buyer = await new TestGameClient(server.port).connect({
      token: 'tok_mkt_buyer_20',
      name: 'MarketBuyer',
      zoneId: 'oakhaven_city',
    });

    const sId = seller.welcome.playerId;
    const bId = buyer.welcome.playerId;
    const sTf = server.ecs.getComponent(sId, 'Transform');
    const bTf = server.ecs.getComponent(bId, 'Transform');
    // Stand next to Guildmaster Varek (0, -7.5)
    sTf.x = 0.5;
    sTf.z = -6.8;
    bTf.x = -0.5;
    bTf.z = -6.8;

    const sInv = server.ecs.getComponent(sId, 'Inventory');
    const bInv = server.ecs.getComponent(bId, 'Inventory');
    sInv.silver = 100;
    sInv.slots.push({ itemId: 'copper_bar', qty: 5 });
    bInv.silver = 500;

    // 1. Seller lists 5x copper_bar @ 40 Ag
    const listed = seller.waitFor(
      ServerMsg.MARKET_STATE,
      (m) => m.sellOrders.some((o) => o.itemId === 'copper_bar' && o.remainingQty === 5 && o.unitPrice === 40)
    );
    seller.send(ClientMsg.MARKET_ACTION, {
      mode: 'sell_order',
      itemId: 'copper_bar',
      qty: 5,
      unitPrice: 40,
    });
    const afterList = await listed;
    const sellOrder = afterList.sellOrders.find((o) => o.itemId === 'copper_bar' && o.ownerName === 'MarketSeller');
    assert.ok(sellOrder);
    assert.equal(sInv.slots.some((sl) => sl.itemId === 'copper_bar'), false, 'Sold items must be escrowed');

    // 2. Buyer bids 3x copper_bar @ 45 Ag -> fills at resting 40 Ag (120 Ag spent, 15 Ag price-improvement refunded)
    const buyerFilled = buyer.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.inventory.slots.some((sl) => sl.itemId === 'copper_bar' && sl.qty === 3)
    );
    buyer.send(ClientMsg.MARKET_ACTION, {
      mode: 'buy_order',
      itemId: 'copper_bar',
      qty: 3,
      unitPrice: 45,
    });
    const buyerState = await buyerFilled;
    assert.equal(buyerState.inventory.silver, 500 - 120, 'Buyer must receive 15 Ag price-improvement refund');

    // 3. Seller checks Market State -> sees 116 Ag claimable (120 gross - 4% tax = 4 Ag) and 2x remaining
    const sellerBook = seller.waitFor(
      ServerMsg.MARKET_STATE,
      (m) => m.claimable.silver === 116
    );
    seller.send(ClientMsg.MARKET_ACTION, { mode: 'list' });
    const book = await sellerBook;
    const remOrder = book.myOrders.find((o) => o.id === sellOrder.id);
    assert.equal(remOrder?.remainingQty, 2);

    // 4. Seller claims 116 Ag escrow
    const claimed = seller.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.inventory.silver === 216
    );
    seller.send(ClientMsg.MARKET_ACTION, { mode: 'claim' });
    await claimed;

    // 5. Seller cancels remaining 2x copper_bar -> returned to inventory
    const cancelled = seller.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.inventory.slots.some((sl) => sl.itemId === 'copper_bar' && sl.qty === 2)
    );
    seller.send(ClientMsg.MARKET_ACTION, { mode: 'cancel', orderId: sellOrder.id });
    await cancelled;

    // 6. Regional isolation: Oakhaven listing must not appear in Ashen Wastes order book
    const oakhavenOnly = seller.waitFor(
      ServerMsg.MARKET_STATE,
      (m) => m.sellOrders.some((o) => o.itemId === 'copper_bar' && o.unitPrice === 77)
    );
    seller.send(ClientMsg.MARKET_ACTION, {
      mode: 'sell_order',
      itemId: 'copper_bar',
      qty: 1,
      unitPrice: 77,
    });
    const oakState = await oakhavenOnly;
    const oakOrdId = oakState.myOrders.find((o) => o.unitPrice === 77)?.id;

    const wastesTravel = buyer.waitFor(ServerMsg.PRIVATE_STATE, (s) => s.zoneId === 'ashen_wastes');
    buyer.send(ClientMsg.CHANGE_ZONE, { zoneId: 'ashen_wastes' });
    await wastesTravel;

    const wastesBook = buyer.waitFor(ServerMsg.MARKET_STATE, (m) => m.zoneId === 'ashen_wastes');
    buyer.send(ClientMsg.MARKET_ACTION, { mode: 'list' });
    const wMarket = await wastesBook;
    assert.equal(
      wMarket.sellOrders.some((o) => o.id === oakOrdId),
      false,
      'Oakhaven market orders must stay regionally isolated from Ashen Wastes'
    );

    if (oakOrdId) {
      seller.send(ClientMsg.MARKET_ACTION, { mode: 'cancel', orderId: oakOrdId });
    }
    seller.close();
    buyer.close();
  });

  it('21. Manages Guild creation, invite-only membership, role-gated Vault/Treasury, and Siege friendly-fire protection', async () => {
    const leader = await new TestGameClient(server.port).connect({
      token: 'tok_gld_lead_21',
      name: 'GuildLord',
      zoneId: 'oakhaven_city',
    });
    const member = await new TestGameClient(server.port).connect({
      token: 'tok_gld_mem_21',
      name: 'GuildScout',
      zoneId: 'oakhaven_city',
    });
    const outsider = await new TestGameClient(server.port).connect({
      token: 'tok_gld_out_21',
      name: 'GuildSpy',
      zoneId: 'oakhaven_city',
    });

    const lId = leader.welcome.playerId;
    const mId = member.welcome.playerId;
    server.ecs.getComponent(lId, 'Inventory').silver = 400;

    // 1. Create Guild (-150 Ag)
    const created = leader.waitFor(
      ServerMsg.GUILD_STATE,
      (g) => g.guild?.tag === 'IRON' && g.guild?.name === 'Iron Vanguard'
    );
    leader.send(ClientMsg.GUILD_ACTION, { mode: 'create', name: 'Iron Vanguard', tag: 'IRON' });
    const createdState = await created;
    const guildId = createdState.guild.id;
    assert.equal(server.ecs.getComponent(lId, 'Inventory').silver, 250);

    // 2. Uninvited join is rejected
    const spyDenied = outsider.waitFor(ServerMsg.TOAST, (t) => /valid guild invite/i.test(t.message));
    outsider.send(ClientMsg.GUILD_ACTION, { mode: 'join', guildId });
    await spyDenied;

    // 3. Leader invites Member -> Member joins
    const invGot = member.waitFor(
      ServerMsg.GUILD_STATE,
      (g) => (g.pendingInvites || []).some((i) => i.guildId === guildId)
    );
    leader.send(ClientMsg.GUILD_ACTION, { mode: 'invite', targetId: mId });
    await invGot;

    const joined = leader.waitFor(ServerMsg.GUILD_STATE, (g) => g.guild?.members?.length === 2);
    member.send(ClientMsg.GUILD_ACTION, { mode: 'join', guildId });
    const joinedState = await joined;
    const memberKey = joinedState.guild.members.find((m) => m.name === 'GuildScout')?.accountKey;
    assert.ok(memberKey);

    // 4. Deposit 100 Ag to Treasury & 2x grilled_trout to Vault
    const treasDep = leader.waitFor(ServerMsg.GUILD_STATE, (g) => g.guild?.treasurySilver === 100);
    leader.send(ClientMsg.GUILD_ACTION, { mode: 'treasury_deposit', silver: 100 });
    await treasDep;

    const vaultDep = leader.waitFor(
      ServerMsg.GUILD_STATE,
      (g) => (g.guild?.vaultSlots || []).some((sl) => sl.itemId === 'grilled_trout' && sl.qty === 2)
    );
    leader.send(ClientMsg.GUILD_ACTION, { mode: 'vault_deposit', itemId: 'grilled_trout', qty: 2 });
    await vaultDep;

    // 5. Rank-member cannot withdraw treasury or vault
    const denyTreas = member.waitFor(ServerMsg.TOAST, (t) => /Leaders and Officers/i.test(t.message));
    member.send(ClientMsg.GUILD_ACTION, { mode: 'treasury_withdraw', silver: 40 });
    await denyTreas;

    const denyVault = member.waitFor(ServerMsg.TOAST, (t) => /Leaders and Officers/i.test(t.message));
    member.send(ClientMsg.GUILD_ACTION, { mode: 'vault_withdraw', itemId: 'grilled_trout', qty: 1 });
    await denyVault;

    // 6. Promote to officer -> withdrawals succeed
    const promoted = member.waitFor(
      ServerMsg.GUILD_STATE,
      (g) => g.guild?.members?.find((m) => m.accountKey === memberKey)?.role === 'officer'
    );
    leader.send(ClientMsg.GUILD_ACTION, { mode: 'promote', targetAccountKey: memberKey });
    await promoted;

    const treasWithdrawn = member.waitFor(ServerMsg.GUILD_STATE, (g) => g.guild?.treasurySilver === 60);
    member.send(ClientMsg.GUILD_ACTION, { mode: 'treasury_withdraw', silver: 40 });
    await treasWithdrawn;

    const vaultWithdrawn = member.waitFor(
      ServerMsg.GUILD_STATE,
      (g) => (g.guild?.vaultSlots || []).some((sl) => sl.itemId === 'grilled_trout' && sl.qty === 1)
    );
    member.send(ClientMsg.GUILD_ACTION, { mode: 'vault_withdraw', itemId: 'grilled_trout', qty: 1 });
    await vaultWithdrawn;

    // 7. Siege Friendly Fire Protection (guildmates cannot hurt each other during siege)
    const lTf = server.ecs.getComponent(lId, 'Transform');
    const mTf = server.ecs.getComponent(mId, 'Transform');
    lTf.x = 2;
    lTf.z = 5;
    mTf.x = 3.2;
    mTf.z = 5;

    server.siegeScheduler.startSiege('oakhaven_city', { durationMs: 60000 });
    try {
      const mHpBefore = server.ecs.getComponent(mId, 'CombatState').hp;
      leader.send(ClientMsg.USE_SKILL, { skillId: 'cleave_strike', aimX: mTf.x, aimZ: mTf.z });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        server.ecs.getComponent(mId, 'CombatState').hp,
        mHpBefore,
        'Guildmates must not damage each other during City Siege'
      );
    } finally {
      await server.siegeScheduler.endSiege('oakhaven_city');
    }

    leader.close();
    member.close();
    outsider.close();
  });

  it('22. Awards zone Territory Ownership to top Guild on Siege end and routes Market tax share to Guild Treasury', async () => {
    const champ = await new TestGameClient(server.port).connect({
      token: 'tok_siege_champ_22',
      name: 'SiegeChampion',
      zoneId: 'oakhaven_city',
    });
    const rival = await new TestGameClient(server.port).connect({
      token: 'tok_siege_rival_22',
      name: 'SiegeRival',
      zoneId: 'oakhaven_city',
    });

    const cId = champ.welcome.playerId;
    const rId = rival.welcome.playerId;
    server.ecs.getComponent(cId, 'Inventory').silver = 500;

    const guildMade = champ.waitFor(ServerMsg.GUILD_STATE, (g) => g.guild?.tag === 'CRIM');
    champ.send(ClientMsg.GUILD_ACTION, { mode: 'create', name: 'Crimson Keepers', tag: 'CRIM' });
    const gState = await guildMade;
    const guildId = gState.guild.id;

    const cTf = server.ecs.getComponent(cId, 'Transform');
    const rTf = server.ecs.getComponent(rId, 'Transform');
    cTf.x = 0.5;
    cTf.z = -6.8;
    rTf.x = 1.6;
    rTf.z = -6.8;

    const siegeLive = champ.waitFor(ServerMsg.SIEGE_STATE, (sg) => sg.active === true);
    server.siegeScheduler.startSiege('oakhaven_city', { durationMs: 60000 });
    await siegeLive;

    // Champion defeats Rival during Siege -> scores 10 pts / 1 kill for [CRIM]
    server.ecs.getComponent(rId, 'CombatState').hp = 5;
    const scoreUpdated = champ.waitFor(
      ServerMsg.SIEGE_STATE,
      (sg) => sg.active === true && sg.leaderboard?.some((e) => e.guildId === guildId && e.score === 10)
    );
    champ.send(ClientMsg.USE_SKILL, { skillId: 'cleave_strike', aimX: rTf.x, aimZ: rTf.z });
    const sgState = await scoreUpdated;
    assert.equal(sgState.leaderboard[0].kills, 1);

    // End Siege -> [CRIM] wins territory ownership of oakhaven_city
    const res = await server.siegeScheduler.endSiege('oakhaven_city');
    assert.equal(res.winnerGuildId, guildId);
    assert.equal(server.worldState.state.territories.oakhaven_city?.ownerGuildId, guildId);
    assert.match(server.zoneManager.getZoneRules('oakhaven_city').factionOwner, /\[CRIM\]/);

    // Execute a 250 Ag market trade in oakhaven_city -> 4% tax = 10 Ag -> 25% territory share = +2 Ag to [CRIM] treasury!
    const treasBefore = server.worldState.state.guilds[guildId].treasurySilver || 0;
    const cInv = server.ecs.getComponent(cId, 'Inventory');
    const rInv = server.ecs.getComponent(rId, 'Inventory');
    const rCombat = server.ecs.getComponent(rId, 'CombatState');
    rCombat.alive = true;
    rCombat.hp = rCombat.maxHp;
    rCombat.respawnAt = 0;
    cInv.slots.push({ itemId: 'sunsteel_bar', qty: 1 });
    rInv.silver = 400;
    rTf.x = -0.5;
    rTf.z = -6.8;

    const soldListed = champ.waitFor(
      ServerMsg.MARKET_STATE,
      (m) => m.sellOrders.some((o) => o.itemId === 'sunsteel_bar' && o.unitPrice === 250)
    );
    champ.send(ClientMsg.MARKET_ACTION, {
      mode: 'sell_order',
      itemId: 'sunsteel_bar',
      qty: 1,
      unitPrice: 250,
    });
    await soldListed;

    const bought = rival.waitFor(
      ServerMsg.PRIVATE_STATE,
      (s) => s.inventory.slots.some((sl) => sl.itemId === 'sunsteel_bar')
    );
    rival.send(ClientMsg.MARKET_ACTION, {
      mode: 'buy_order',
      itemId: 'sunsteel_bar',
      qty: 1,
      unitPrice: 250,
    });
    await bought;
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(
      server.worldState.state.guilds[guildId].treasurySilver,
      treasBefore + 2,
      'Territory-owning guild must receive 25% of regional market tax'
    );

    champ.close();
    rival.close();
  });

  it('23. Persists WorldStateStore Market Orders, Guilds, Territories, and Economy Audit Ledger across full server restart', async () => {
    const restartDir = await mkdtemp(path.join(os.tmpdir(), 'oakhaven-restart-'));
    const rPersist = path.join(restartDir, 'players.json');
    const rWorld = path.join(restartDir, 'world-state.json');

    let srv1 = null;
    let srv2 = null;
    try {
      srv1 = await startServer({
        port: 0,
        host: '127.0.0.1',
        tickRate: 30,
        snapshotRate: 15,
        persistPath: rPersist,
        worldStatePath: rWorld,
        shardId: 'test-shard-alpha',
      });

      const founder = await new TestGameClient(srv1.port).connect({
        token: 'tok_restart_23',
        name: 'KeeperFounder',
        zoneId: 'oakhaven_city',
      });
      const fid = founder.welcome.playerId;
      const fTf = srv1.ecs.getComponent(fid, 'Transform');
      const fInv = srv1.ecs.getComponent(fid, 'Inventory');
      fTf.x = 0.2;
      fTf.z = -7.0;
      fInv.silver = 500;
      fInv.slots.push({ itemId: 'copper_bar', qty: 4 });

      const gCreated = founder.waitFor(ServerMsg.GUILD_STATE, (g) => g.guild?.tag === 'KEEP');
      founder.send(ClientMsg.GUILD_ACTION, { mode: 'create', name: 'Vault Keepers', tag: 'KEEP' });
      const gPayload = await gCreated;

      const ordListed = founder.waitFor(
        ServerMsg.MARKET_STATE,
        (m) => m.sellOrders.some((o) => o.itemId === 'copper_bar' && o.unitPrice === 65)
      );
      founder.send(ClientMsg.MARKET_ACTION, {
        mode: 'sell_order',
        itemId: 'copper_bar',
        qty: 4,
        unitPrice: 65,
      });
      await ordListed;

      await srv1.guildSystem.setTerritoryOwner('whispering_wilds', gPayload.guild, 'Persistence Test');
      founder.close();
      await srv1.stop();
      srv1 = null;

      // Boot second server instance reading the exact same world-state.json
      srv2 = await startServer({
        port: 0,
        host: '127.0.0.1',
        tickRate: 30,
        snapshotRate: 15,
        persistPath: rPersist,
        worldStatePath: rWorld,
        shardId: 'test-shard-alpha',
      });

      const persistedGuild = srv2.worldState.state.guilds[gPayload.guild.id];
      assert.ok(persistedGuild, 'Guild must persist across server restart');
      assert.equal(persistedGuild.tag, 'KEEP');

      const persistedOrders = Object.values(srv2.worldState.state.marketOrders);
      assert.ok(
        persistedOrders.some((o) => o.itemId === 'copper_bar' && o.unitPrice === 65 && o.remainingQty === 4),
        'Resting market sell order must persist across server restart'
      );

      assert.equal(
        srv2.worldState.state.territories.whispering_wilds?.ownerGuildId,
        gPayload.guild.id,
        'Territory ownership must persist across restart'
      );
      assert.match(
        srv2.zoneManager.getZoneRules('whispering_wilds').factionOwner,
        /\[KEEP\]/,
        'ZoneManager must restore persisted territory owner at boot'
      );
      assert.ok(
        srv2.worldState.state.ledger.some((ev) => ev.kind === 'guild_create'),
        'Economy Audit Ledger entries must survive restart'
      );
    } finally {
      if (srv1) await srv1.stop();
      if (srv2) await srv2.stop();
      await rm(restartDir, { recursive: true, force: true });
    }
  });

  it('24. Serves generated low-poly .glb 3D assets via /api/models with valid glTF 2.0 binary headers', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const listRes = await fetch(`${base}/api/models`);
    assert.equal(listRes.status, 200);
    const body = await listRes.json();
    const expectedIds = [
      'sword_broadiron',
      'greatsword_sunsteel',
      'daggers_nightblade',
      'staff_lifebloom',
      'staff_glacial',
      'shield_buckler',
      'loot_bag',
      'node_shadow_crystal',
    ];
    for (const id of expectedIds) {
      assert.ok(body.models.includes(id), `Expected /api/models to list ${id}`);
    }

    const glbRes = await fetch(`${base}/assets/models/daggers_nightblade.glb`);
    assert.equal(glbRes.status, 200);
    assert.match(glbRes.headers.get('content-type') || '', /model\/gltf-binary/);
    const buf = new DataView(await glbRes.arrayBuffer());
    assert.equal(buf.getUint32(0, true), 0x46546c67, 'Expected glTF magic header');
    assert.equal(buf.getUint32(4, true), 2, 'Expected glTF version 2');
  });

  it('25. Reports all 5 zones, shard coordinator heartbeat, and ledger metrics on /api/health', async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/health`);
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.zones, 5);
    assert.ok(typeof health.shard?.shardId === 'string' && health.shard.shardId.length > 0);
    assert.equal(health.shard.assignedZones.length, 5);
    assert.ok(health.shard.assignedZones.includes('ashen_wastes'));
    assert.ok(health.shard.ledgerEntries >= 1, 'Expected recorded economy ledger events');
  });

  it('26. Maintains sub-centimeter client/server movement sync under bursty fixed-20Hz and 144Hz small-dt input', async () => {
    const walker = new TestGameClient(server.port);
    await walker.connect({ name: 'SmoothWalker' });

    try {
      let snap0 = walker.latestSnapshot;
      if (
        !snap0 ||
        !(snap0.entities || snap0.changed || []).some((e) => e.id === walker.welcome.playerId)
      ) {
        snap0 = await walker.waitFor(ServerMsg.SNAPSHOT, (p) =>
          (p.entities || []).some((e) => e.id === walker.welcome.playerId)
        );
      }
      const startEnt = (snap0.entities || snap0.changed).find(
        (e) => e.id === walker.welcome.playerId
      );
      const zoneDef = server.registry.zones.get(walker.welcome.zoneId);
      const st = walker.privateState;
      const enc = computeEncumbranceMultiplier(
        st.inventory?.currentWeight || 0,
        st.loadout.effectiveCarryCapacity || 50
      );
      const speed = st.loadout.moveSpeed * enc;
      const radius = 0.55;

      let predX = startEnt.x;
      let predZ = startEnt.z;
      let seq = 0;

      // Burst 1: 4 back-to-back fixed 50ms diagonal steps (simulating Wi-Fi jitter burst)
      const qDirX = 0.707;
      const qDirZ = 0.707;
      const yaw = Number(Math.atan2(qDirX, qDirZ).toFixed(3));
      for (let i = 0; i < 4; i++) {
        const stepped = stepMovement({
          x: predX,
          z: predZ,
          dirX: qDirX,
          dirZ: qDirZ,
          speed,
          dt: 0.05,
          zone: zoneDef,
          entityRadius: radius,
        });
        predX = stepped.x;
        predZ = stepped.z;
        walker.send(ClientMsg.INPUT, { seq: ++seq, dirX: qDirX, dirZ: qDirZ, yaw, dt: 0.05 });
      }

      // Burst 2: 6 high-refresh 144Hz steps (dt = 0.007s) — must NOT be clamped up to 0.01s
      for (let i = 0; i < 6; i++) {
        const stepped = stepMovement({
          x: predX,
          z: predZ,
          dirX: 0,
          dirZ: 1,
          speed,
          dt: 0.007,
          zone: zoneDef,
          entityRadius: radius,
        });
        predX = stepped.x;
        predZ = stepped.z;
        walker.send(ClientMsg.INPUT, { seq: ++seq, dirX: 0, dirZ: 1, yaw: 0, dt: 0.007 });
      }

      const finalSnap = await walker.waitFor(
        ServerMsg.DELTA_SNAPSHOT,
        (p) =>
          (p.ackSeq || 0) >= seq &&
          (p.changed || []).some((e) => e.id === walker.welcome.playerId)
      );
      const endEnt = (finalSnap.changed || []).find((e) => e.id === walker.welcome.playerId);
      assert.ok(endEnt, 'Expected acknowledged local entity in snapshot');
      const err = distance2D(predX, predZ, endEnt.x, endEnt.z);
      assert.ok(
        err < 0.005,
        `Expected sub-5mm movement sync after bursty + 144Hz inputs, got ${err.toFixed(4)}m`
      );
    } finally {
      walker.close();
    }
  });
});
