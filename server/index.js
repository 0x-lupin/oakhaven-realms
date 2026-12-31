import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ECSWorld } from '../shared/core/ECS.js';
import { EventBus } from '../shared/core/EventBus.js';
import { HttpPollingBridge } from './network/HttpPollingBridge.js';
import { NetworkManager } from './network/NetworkManager.js';
import { createStaticHandler } from './network/StaticServer.js';
import { WebSocketServer } from './network/WebSocketServer.js';
import { AISystem } from './systems/AISystem.js';
import { CombatSystem } from './systems/CombatSystem.js';
import { CraftingSystem } from './systems/CraftingSystem.js';
import { EconomySystem } from './systems/EconomySystem.js';
import { EquipmentSystem } from './systems/EquipmentSystem.js';
import { GatheringSystem } from './systems/GatheringSystem.js';
import { GuildSystem } from './systems/GuildSystem.js';
import { LootSystem } from './systems/LootSystem.js';
import { MarketSystem } from './systems/MarketSystem.js';
import { MovementSystem } from './systems/MovementSystem.js';
import { PartySystem } from './systems/PartySystem.js';
import { SiegeScheduler } from './systems/SiegeScheduler.js';
import { loadRegistryHub } from './world/DataLoader.js';
import { PersistenceStore } from './world/PersistenceStore.js';
import { WorldStateStore } from './world/WorldStateStore.js';
import { ZoneManager } from './world/ZoneManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PERSIST_PATH = path.resolve(__dirname, '../data/players.json');

/**
 * Boot the authoritative multiplayer simulation + static ES module HTTP & WebSocket server.
 */
export async function startServer({
  port = Number(process.env.PORT || 8080),
  host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1',
  tickRate = 20,
  snapshotRate = 10,
  persistPath = undefined,
  worldStatePath = undefined,
  shardId = undefined,
  adminConfig = {},
} = {}) {
  const registry = await loadRegistryHub();
  const ecs = new ECSWorld();
  const events = new EventBus();
  const useFirestore = persistPath === undefined;
  const persistence = new PersistenceStore(
    useFirestore ? { useFirestore: true } : { filePath: persistPath, useFirestore: false }
  );
  await persistence.init();

  const resolvedWorldStatePath = useFirestore
    ? null
    : worldStatePath ??
      (persistPath ? path.join(path.dirname(persistPath), 'world-state.json') : null);
  const worldState = new WorldStateStore({
    filePath: resolvedWorldStatePath,
    useFirestore,
    shardId,
  });
  await worldState.init();

  const zoneManager = new ZoneManager({ ecs, registry, events });
  zoneManager.initZones();

  let networkManager = null;
  const httpBridge = new HttpPollingBridge({
    maxBatchSize: registry.gameplay?.rateLimits?.maxBatchSize ?? 64,
  });

  const activeZoneIds = registry.zones.all().map((z) => z.id);
  const staticHandler = createStaticHandler({
    httpBridge,
    getStatus: () => ({
      playersOnline: networkManager ? networkManager.getOnlineCount() : 0,
      zones: registry.zones.size,
      tickRate,
      shard: worldState.getShardStatus(activeZoneIds),
    }),
  });

  const httpServer = http.createServer(staticHandler);
  const wss = new WebSocketServer(httpServer, { path: '/ws' });

  networkManager = new NetworkManager({
    wss,
    httpBridge,
    ecs,
    registry,
    zoneManager,
    persistence,
    events,
    adminConfig,
  });

  const notifyPlayer = (pid, msg, tone) => networkManager.notifyPlayer(pid, msg, tone);
  const sendToPlayer = (pid, type, payload) => networkManager.sendToPlayer(pid, type, payload);
  const syncPrivateState = (pid) => networkManager.syncPrivateState(pid);
  const broadcastToZone = (zId, type, payload) => networkManager.broadcastToZone(zId, type, payload);

  const partySystem = new PartySystem({ ecs, registry, events, sendToPlayer, notifyPlayer });
  const guildSystem = new GuildSystem({
    ecs,
    registry,
    zoneManager,
    worldState,
    events,
    notifyPlayer,
    sendToPlayer,
    syncPrivateState,
  });
  guildSystem.restoreTerritories();

  const marketSystem = new MarketSystem({
    ecs,
    registry,
    worldState,
    guildSystem,
    notifyPlayer,
    sendToPlayer,
    syncPrivateState,
  });
  const siegeScheduler = new SiegeScheduler({
    ecs,
    registry,
    zoneManager,
    guildSystem,
    events,
    broadcastToZone,
    sendToPlayer,
  });

  const equipmentSystem = new EquipmentSystem({
    ecs,
    registry,
    zoneManager,
    events,
    notifyPlayer,
  });
  const lootSystem = new LootSystem({
    ecs,
    registry,
    equipmentSystem,
    partySystem,
    worldState,
    notifyPlayer,
    syncPrivateState,
  });
  const movementSystem = new MovementSystem({ ecs, zoneManager });
  const gatheringSystem = new GatheringSystem({
    ecs,
    registry,
    events,
    notifyPlayer,
    syncPrivateState,
  });
  const combatSystem = new CombatSystem({
    ecs,
    registry,
    zoneManager,
    events,
    broadcastToZone,
    notifyPlayer,
    syncPrivateState,
    partySystem,
    guildSystem,
    lootSystem,
  });
  const craftingSystem = new CraftingSystem({
    ecs,
    registry,
    zoneManager,
    events,
    notifyPlayer,
    syncPrivateState,
  });
  const economySystem = new EconomySystem({
    ecs,
    registry,
    events,
    worldState,
    notifyPlayer,
    sendToPlayer,
    syncPrivateState,
  });
  const aiSystem = new AISystem({
    ecs,
    registry,
    zoneManager,
    combatSystem,
  });

  networkManager.bindSystems({
    equipment: equipmentSystem,
    movement: movementSystem,
    gathering: gatheringSystem,
    combat: combatSystem,
    crafting: craftingSystem,
    economy: economySystem,
    market: marketSystem,
    guild: guildSystem,
    siege: siegeScheduler,
    party: partySystem,
    ai: aiSystem,
    loot: lootSystem,
  });

  const tickIntervalMs = Math.round(1000 / tickRate);
  const snapEveryTicks = Math.max(1, Math.round(tickRate / snapshotRate));
  let tickCount = 0;
  let lastTickAt = Date.now();

  const simTimer = setInterval(() => {
    const now = Date.now();
    const dt = Math.min(0.15, Math.max(0.01, (now - lastTickAt) / 1000));
    lastTickAt = now;
    tickCount++;

    movementSystem.update(dt);
    gatheringSystem.update(now);
    aiSystem.update(dt, now);
    combatSystem.update(dt, now);
    lootSystem.update(now);
    economySystem.update(now);
    partySystem.update(now);
    guildSystem.update(now);
    siegeScheduler.update(now);
    events.flush();

    if (tickCount % snapEveryTicks === 0) {
      networkManager.broadcastSnapshots();
    }
  }, tickIntervalMs);

  const autosaveTimer = setInterval(() => {
    networkManager.persistAll();
    worldState.flush();
    worldState.heartbeatShard({
      playersOnline: networkManager.getOnlineCount(),
      zones: activeZoneIds,
    });
  }, 15000);
  autosaveTimer.unref?.();

  worldState.heartbeatShard({ playersOnline: 0, zones: activeZoneIds });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, resolve);
  });

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  async function stop() {
    clearInterval(simTimer);
    clearInterval(autosaveTimer);
    await networkManager.persistAll();
    await worldState.flush();
    wss.closeAll();
    httpBridge.closeAll();
    await new Promise((resolve) => httpServer.close(resolve));
  }

  return {
    port: actualPort,
    httpServer,
    wss,
    httpBridge,
    ecs,
    registry,
    zoneManager,
    worldState,
    marketSystem,
    guildSystem,
    siegeScheduler,
    craftingSystem,
    networkManager,
    stop,
  };
}

// Run directly if invoked via `node server/index.js` or `npm start`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().then((srv) => {
    console.log(
      `[Oakhaven Realms] Authoritative MMORPG server listening on http://localhost:${srv.port}`
    );
  });
}
