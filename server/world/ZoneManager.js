import { GameEvents } from '../../shared/core/Protocol.js';

/**
 * Spawns all static world entities (NPCs, multi-charge resource nodes, PvE mobs & raid bosses)
 * and holds live, runtime-mutable composable `zoneRules` (supporting city sieges / live events).
 */
export class ZoneManager {
  /**
   * @param {{ ecs: import('../../shared/core/ECS.js').ECSWorld, registry: import('../../shared/core/Registry.js').RegistryHub, events: import('../../shared/core/EventBus.js').EventBus }} deps
   */
  constructor({ ecs, registry, events }) {
    this.ecs = ecs;
    this.registry = registry;
    this.events = events;
    /** @type {Map<string, any>} */
    this._liveRules = new Map();
  }

  initZones() {
    for (const zone of this.registry.zones.all()) {
      this._liveRules.set(zone.id, structuredClone(zone.rules));
      this._spawnZoneContents(zone);
    }
  }

  getZone(zoneId) {
    return this.registry.zones.get(zoneId);
  }

  getZoneRules(zoneId) {
    return this._liveRules.get(zoneId) || this.registry.zones.get(zoneId)?.rules || {};
  }

  /**
   * Dynamically override zone rules at runtime (e.g., City Siege event or Dynamic PvP flag)
   * and notify EquipmentSystem + connected clients immediately.
   */
  setZoneRules(zoneId, patch = {}) {
    const current = this._liveRules.get(zoneId);
    if (!current) return null;
    const next = { ...current, ...patch };
    this._liveRules.set(zoneId, next);
    this.events.emit(GameEvents.ZONE_RULES_UPDATED, { zoneId, rules: structuredClone(next) });
    return structuredClone(next);
  }

  resetZoneRules(zoneId) {
    const base = this.registry.zones.get(zoneId);
    if (!base) return null;
    const restored = structuredClone(base.rules);
    this._liveRules.set(zoneId, restored);
    this.events.emit(GameEvents.ZONE_RULES_UPDATED, { zoneId, rules: structuredClone(restored) });
    return restored;
  }

  _spawnZoneContents(zone) {
    // 1. Spawn NPCs & Crafting Stations
    (zone.npcSpawns || []).forEach((spawn, idx) => {
      const def = this.registry.npcs.get(spawn.npcId);
      if (!def) return;
      const eid = this.ecs.createEntity('npc', `npc_${zone.id}_${spawn.npcId}_${idx}`);
      this.ecs.addComponent(eid, 'Transform', {
        zoneId: zone.id,
        x: spawn.x,
        z: spawn.z,
        yaw: spawn.yaw || 0,
      });
      this.ecs.addComponent(eid, 'Npc', {
        npcId: def.id,
        name: def.name,
        role: def.role,
        title: def.title || '',
        stationType: def.stationType || null,
        interactRange: def.interactRange || 4.2,
        modelId: def.modelId,
        color: def.color,
      });
    });

    // 2. Spawn Multi-Charge Resource & Fishing Nodes
    (zone.nodeSpawns || []).forEach((spawn, idx) => {
      const def = this.registry.nodes.get(spawn.nodeId);
      if (!def) return;
      const eid = this.ecs.createEntity('node', `node_${zone.id}_${spawn.nodeId}_${idx}`);
      this.ecs.addComponent(eid, 'Transform', {
        zoneId: zone.id,
        x: spawn.x,
        z: spawn.z,
        yaw: ((idx * 1.7) % 6.28),
      });
      this.ecs.addComponent(eid, 'ResourceNode', {
        nodeId: def.id,
        name: def.name,
        skill: def.skill,
        toolType: def.toolType,
        levelReq: def.levelReq,
        charges: def.maxCharges,
        maxCharges: def.maxCharges,
        respawnAt: 0,
        modelId: def.modelId,
        color: def.color,
      });
    });

    // 3. Spawn PvE Mobs & Raid Bosses
    (zone.mobSpawns || []).forEach((spawn, idx) => {
      const def = this.registry.mobs.get(spawn.mobId);
      if (!def) return;
      const eid = this.ecs.createEntity('mob', `mob_${zone.id}_${spawn.mobId}_${idx}`);
      this.ecs.addComponent(eid, 'Transform', {
        zoneId: zone.id,
        x: spawn.x,
        z: spawn.z,
        yaw: 0,
      });
      this.ecs.addComponent(eid, 'CombatState', {
        hp: def.maxHp,
        maxHp: def.maxHp,
        energy: 100,
        maxEnergy: 100,
        attackPower: def.attackPower,
        armor: def.armor,
        effectiveIp: 600 + (def.level || 1) * 90,
        alive: true,
        respawnAt: 0,
        cooldowns: {},
        statuses: [],
        lastCombatAt: 0,
      });
      this.ecs.addComponent(eid, 'Mob', {
        mobId: def.id,
        name: def.name,
        level: def.level || 1,
        isBoss: Boolean(def.isBoss),
        isDummy: Boolean(def.isDummy),
        homeX: spawn.x,
        homeZ: spawn.z,
        targetId: null,
        state: 'idle',
        nextAttackAt: 0,
        nextTelegraphAt: 0,
        difficulty: 'normal',
        modelId: def.modelId,
        color: def.color,
        scale: def.scale || 1,
      });
    });
  }
}
