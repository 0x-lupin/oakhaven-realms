/**
 * Validated, immutable data-driven JSON registries.
 * Ensures every content entry has required schema fields and cross-references resolve cleanly.
 */

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

export class DataRegistry {
  /**
   * @param {string} name
   * @param {string[]} requiredFields
   */
  constructor(name, requiredFields = ['id', 'name']) {
    this.name = name;
    this.requiredFields = requiredFields;
    /** @type {Map<string, any>} */
    this._entries = new Map();
  }

  /**
   * Load an array or map of definitions, validate required fields, and deep-freeze each item.
   * @param {Array<any>|Record<string, any>} rawData
   */
  load(rawData) {
    this._entries.clear();
    const list = Array.isArray(rawData)
      ? rawData
      : Object.entries(rawData || {}).map(([id, val]) => ({ id, ...val }));

    for (const item of list) {
      if (!item || typeof item !== 'object') {
        throw new Error(`[Registry:${this.name}] Invalid entry (expected object)`);
      }
      for (const field of this.requiredFields) {
        if (item[field] === undefined || item[field] === null || item[field] === '') {
          throw new Error(
            `[Registry:${this.name}] Entry "${item.id || 'unknown'}" missing required field "${field}"`
          );
        }
      }
      if (this._entries.has(item.id)) {
        throw new Error(`[Registry:${this.name}] Duplicate id "${item.id}"`);
      }
      this._entries.set(item.id, deepFreeze(structuredClone(item)));
    }
    return this;
  }

  get(id) {
    return this._entries.get(id) || null;
  }

  has(id) {
    return this._entries.has(id);
  }

  all() {
    return [...this._entries.values()];
  }

  ids() {
    return [...this._entries.keys()];
  }

  get size() {
    return this._entries.size;
  }
}

const DEFAULT_GAMEPLAY_CONFIG = Object.freeze({
  inventory: {
    maxSlots: 32,
    maxBankSlots: 96,
    noteUnitWeight: 0.01,
    consumableCooldownMs: 3000,
  },
  combat: {
    combatLockMs: 6000,
    outOfCombatRegenDelayMs: 5500,
    playerRespawnMs: 3500,
    dashStopOffset: 1.25,
    dashSubstepDist: 0.4,
    dashHitGraceRange: 2.6,
    partyShareRadius: 26,
    partyXpShareFactor: 0.75,
  },
  deathRules: {
    safe: { silverDropFraction: 0, inventoryDropFraction: 0, minStackDrop: 0, dropEquipped: false },
    knockdown: { silverDropFraction: 0, inventoryDropFraction: 0, minStackDrop: 0, dropEquipped: false },
    partial_loot: { silverDropFraction: 0.15, inventoryDropFraction: 0.25, minStackDrop: 1, dropEquipped: false },
    full_loot: { silverDropFraction: 1.0, inventoryDropFraction: 1.0, minStackDrop: 1, dropEquipped: true },
  },
  lootBag: {
    ownerPriorityMs: 20000,
    despawnMs: 120000,
    interactRange: 4.2,
  },
  trade: {
    maxDistance: 10,
    requestExpiryMs: 30000,
    disallowedCategories: ['cargo'],
  },
  party: {
    maxMembers: 5,
    inviteExpiryMs: 45000,
    difficulties: {
      normal: { hpMultiplier: 1.0, attackMultiplier: 1.0, telegraphMultiplier: 1.0, xpMultiplier: 1.0, lootQtyMultiplier: 1 },
      heroic: { hpMultiplier: 1.45, attackMultiplier: 1.45, telegraphMultiplier: 1.45, xpMultiplier: 1.8, lootQtyMultiplier: 2 },
    },
  },
  travel: {
    portalInteractRadius: 4.8,
    requireGateWithCargo: true,
  },
  rateLimits: {
    input: { capacity: 180, refillPerSec: 130 },
    actions: { capacity: 30, refillPerSec: 15 },
    chat: { capacity: 5, refillPerSec: 1.0 },
    maxBatchSize: 64,
    maxStrikes: 25,
    strikeDecayPerSec: 2,
    warnThrottleMs: 2000,
  },
  worldEvents: {
    siege: {
      defaultRulesPatch: {
        pvpMode: 'siege',
        deathRule: 'partial_loot',
        ipSoftCap: 950,
        ipExcessKept: 0.25,
        allowCosmeticOverrides: false,
        allowMounts: false,
      },
    },
  },
});

function mergeDeep(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return structuredClone(base);
  }
  const out = structuredClone(base);
  for (const [key, val] of Object.entries(override)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key])
    ) {
      out[key] = mergeDeep(out[key], val);
    } else {
      out[key] = structuredClone(val);
    }
  }
  return out;
}

export class RegistryHub {
  constructor() {
    this.items = new DataRegistry('items', ['id', 'name', 'category']);
    this.skills = new DataRegistry('skills', ['id', 'name', 'delivery', 'cooldownMs']);
    this.nodes = new DataRegistry('nodes', ['id', 'name', 'skill', 'levelReq', 'maxCharges']);
    this.recipes = new DataRegistry('recipes', ['id', 'name', 'ingredients', 'output']);
    this.mobs = new DataRegistry('mobs', ['id', 'name', 'maxHp', 'attackPower']);
    this.npcs = new DataRegistry('npcs', ['id', 'name', 'role']);
    this.zones = new DataRegistry('zones', ['id', 'name', 'bounds', 'rules']);
    this.gameplay = deepFreeze(structuredClone(DEFAULT_GAMEPLAY_CONFIG));
  }

  /**
   * Hydrate all registries at once and validate foreign-key relationships across JSON files.
   */
  hydrate({ items, skills, nodes, recipes, mobs, npcs, zones, gameplay = null }) {
    this.skills.load(skills);
    this.items.load(items);
    this.nodes.load(nodes);
    this.recipes.load(recipes);
    this.mobs.load(mobs);
    this.npcs.load(npcs);
    this.zones.load(zones);
    if (gameplay && typeof gameplay === 'object') {
      this.gameplay = deepFreeze(mergeDeep(DEFAULT_GAMEPLAY_CONFIG, gameplay));
    }
    this.validateCrossReferences();
    return this;
  }

  validateCrossReferences() {
    for (const item of this.items.all()) {
      if (Array.isArray(item.skills)) {
        for (const skillId of item.skills) {
          if (!this.skills.has(skillId)) {
            throw new Error(`[RegistryHub] Item "${item.id}" references unknown skill "${skillId}"`);
          }
        }
      }
    }

    for (const node of this.nodes.all()) {
      for (const drop of node.loot || []) {
        if (!this.items.has(drop.itemId)) {
          throw new Error(`[RegistryHub] Node "${node.id}" drops unknown item "${drop.itemId}"`);
        }
      }
    }

    for (const recipe of this.recipes.all()) {
      for (const ing of recipe.ingredients) {
        if (!this.items.has(ing.itemId)) {
          throw new Error(`[RegistryHub] Recipe "${recipe.id}" uses unknown ingredient "${ing.itemId}"`);
        }
      }
      if (!this.items.has(recipe.output.itemId)) {
        throw new Error(`[RegistryHub] Recipe "${recipe.id}" outputs unknown item "${recipe.output.itemId}"`);
      }
    }

    for (const mob of this.mobs.all()) {
      for (const drop of mob.loot || []) {
        if (drop.itemId !== 'silver' && !this.items.has(drop.itemId)) {
          throw new Error(`[RegistryHub] Mob "${mob.id}" drops unknown item "${drop.itemId}"`);
        }
      }
    }

    for (const zone of this.zones.all()) {
      for (const spawn of zone.nodeSpawns || []) {
        if (!this.nodes.has(spawn.nodeId)) {
          throw new Error(`[RegistryHub] Zone "${zone.id}" spawns unknown node "${spawn.nodeId}"`);
        }
      }
      for (const spawn of zone.mobSpawns || []) {
        if (!this.mobs.has(spawn.mobId)) {
          throw new Error(`[RegistryHub] Zone "${zone.id}" spawns unknown mob "${spawn.mobId}"`);
        }
      }
      for (const spawn of zone.npcSpawns || []) {
        if (!this.npcs.has(spawn.npcId)) {
          throw new Error(`[RegistryHub] Zone "${zone.id}" spawns unknown npc "${spawn.npcId}"`);
        }
      }
      for (const portal of zone.portals || []) {
        if (!portal?.targetZoneId || !this.zones.has(portal.targetZoneId)) {
          throw new Error(
            `[RegistryHub] Zone "${zone.id}" portal "${portal?.id || 'unknown'}" targets unknown zone "${portal?.targetZoneId}"`
          );
        }
      }
    }

    const gp = this.gameplay;
    if (!gp || !(gp.inventory?.maxSlots > 0)) {
      throw new Error('[RegistryHub] Invalid gameplay.inventory.maxSlots');
    }
    if (!(gp.party?.maxMembers > 0)) {
      throw new Error('[RegistryHub] Invalid gameplay.party.maxMembers');
    }
    if (!gp.party?.difficulties?.normal || !gp.party?.difficulties?.heroic) {
      throw new Error('[RegistryHub] Missing normal/heroic difficulty definitions in gameplay.party.difficulties');
    }
  }
}
