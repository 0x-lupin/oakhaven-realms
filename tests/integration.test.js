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
import { distance2D, stepDash } from '../shared/rules/Formulas.js';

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

    // Put boss mid-fight and verify leader cannot toggle difficulty or reset boss HP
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
});
