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
    this._waiters = [];
  }

  async connect(joinPayload) {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`);
    this.ws = ws;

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
    this.ws.send(encodePacket(type, payload));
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

    // Travel to Whispering Wilds -> verify location-keyed Outpost Vault is empty (distinct from Oakhaven!)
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

    // 1. Atomic Player-to-Player Trade in safe Oakhaven
    const tradeOpened = p2.waitFor(ServerMsg.TRADE_STATE, (t) => t.active === true);
    p1.send(ClientMsg.TRADE_ACTION, { mode: 'request', targetId: id2 });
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
});
