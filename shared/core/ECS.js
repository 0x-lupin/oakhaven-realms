/**
 * Lightweight Entity-Component-System (ECSWorld).
 * Keeps entities as plain IDs and components as pure data objects grouped by component name.
 */
export class ECSWorld {
  constructor() {
    this._nextNumericId = 1;
    /** @type {Set<string>} */
    this.entities = new Set();
    /** @type {Map<string, Map<string, any>>} componentName -> (entityId -> data) */
    this._stores = new Map();
  }

  /**
   * Create a new entity with an optional deterministic prefix or explicit ID.
   * @param {string} [prefix='ent']
   * @param {string|null} [explicitId=null]
   * @returns {string}
   */
  createEntity(prefix = 'ent', explicitId = null) {
    const id = explicitId || `${prefix}_${this._nextNumericId++}`;
    this.entities.add(id);
    return id;
  }

  /**
   * Destroy an entity and remove all of its components.
   * @param {string} entityId
   */
  destroyEntity(entityId) {
    if (!this.entities.delete(entityId)) return false;
    for (const store of this._stores.values()) {
      store.delete(entityId);
    }
    return true;
  }

  /**
   * Check if an entity is alive.
   * @param {string} entityId
   */
  hasEntity(entityId) {
    return this.entities.has(entityId);
  }

  /**
   * Attach or replace a component on an entity.
   * @param {string} entityId
   * @param {string} componentName
   * @param {any} data
   */
  addComponent(entityId, componentName, data = {}) {
    if (!this.entities.has(entityId)) {
      this.entities.add(entityId);
    }
    let store = this._stores.get(componentName);
    if (!store) {
      store = new Map();
      this._stores.set(componentName, store);
    }
    store.set(entityId, data);
    return data;
  }

  /**
   * Remove a single component from an entity.
   * @param {string} entityId
   * @param {string} componentName
   */
  removeComponent(entityId, componentName) {
    const store = this._stores.get(componentName);
    if (store) store.delete(entityId);
  }

  /**
   * Retrieve component data for an entity, or undefined.
   * @param {string} entityId
   * @param {string} componentName
   */
  getComponent(entityId, componentName) {
    const store = this._stores.get(componentName);
    return store ? store.get(entityId) : undefined;
  }

  /**
   * Check if an entity has all specified components.
   * @param {string} entityId
   * @param {string[]} componentNames
   */
  hasComponents(entityId, componentNames) {
    for (const name of componentNames) {
      const store = this._stores.get(name);
      if (!store || !store.has(entityId)) return false;
    }
    return true;
  }

  /**
   * Query all entities possessing every component in `componentNames`.
   * Iterates over the smallest component store first for O(min_store) speed.
   * @param {string[]} componentNames
   * @returns {string[]}
   */
  query(componentNames) {
    if (componentNames.length === 0) return [...this.entities];
    let smallestStore = null;
    for (const name of componentNames) {
      const store = this._stores.get(name);
      if (!store || store.size === 0) return [];
      if (!smallestStore || store.size < smallestStore.size) {
        smallestStore = store;
      }
    }
    const result = [];
    outer: for (const entityId of smallestStore.keys()) {
      for (const name of componentNames) {
        if (!this._stores.get(name).has(entityId)) continue outer;
      }
      result.push(entityId);
    }
    return result;
  }
}
