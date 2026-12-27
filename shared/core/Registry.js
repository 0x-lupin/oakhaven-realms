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

export class RegistryHub {
  constructor() {
    this.items = new DataRegistry('items', ['id', 'name', 'category']);
    this.skills = new DataRegistry('skills', ['id', 'name', 'delivery', 'cooldownMs']);
    this.nodes = new DataRegistry('nodes', ['id', 'name', 'skill', 'levelReq', 'maxCharges']);
    this.recipes = new DataRegistry('recipes', ['id', 'name', 'ingredients', 'output']);
    this.mobs = new DataRegistry('mobs', ['id', 'name', 'maxHp', 'attackPower']);
    this.npcs = new DataRegistry('npcs', ['id', 'name', 'role']);
    this.zones = new DataRegistry('zones', ['id', 'name', 'bounds', 'rules']);
  }

  /**
   * Hydrate all registries at once and validate foreign-key relationships across JSON files.
   */
  hydrate({ items, skills, nodes, recipes, mobs, npcs, zones }) {
    this.skills.load(skills);
    this.items.load(items);
    this.nodes.load(nodes);
    this.recipes.load(recipes);
    this.mobs.load(mobs);
    this.npcs.load(npcs);
    this.zones.load(zones);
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
    }
  }
}
