import { distance2D, getBaseItemId } from '../../shared/rules/Formulas.js';
import { EQUIP_SLOTS } from '../../shared/rules/LoadoutResolver.js';
import {
  addItemToContainer,
  computeTotalWeight,
  removeItemFromContainer,
} from './InventoryHelper.js';

/**
 * Authoritative Data-Driven Death Loot & Ground LootBag System.
 * Reads drop fractions from `gameplay.json -> deathRules[deathRule]`, spawns ground `LootBag`
 * ECS entities with killer/party owner-priority windows and despawn timers, and handles claiming.
 */
export class LootSystem {
  constructor({
    ecs,
    registry,
    equipmentSystem = null,
    partySystem = null,
    worldState = null,
    notifyPlayer,
    syncPrivateState,
  }) {
    this.ecs = ecs;
    this.registry = registry;
    this.equipmentSystem = equipmentSystem;
    this.partySystem = partySystem;
    this.worldState = worldState;
    this.notifyPlayer = notifyPlayer;
    this.syncPrivateState = syncPrivateState;
  }

  _getBagConfig() {
    return this.registry.gameplay?.lootBag || {
      ownerPriorityMs: 20000,
      despawnMs: 120000,
      interactRange: 4.2,
    };
  }

  /**
   * Apply death loot rules (`safe`, `knockdown`, `partial_loot`, `full_loot`) for a defeated player
   * and spawn a ground `LootBag` entity when any silver or items are dropped.
   */
  handlePlayerDeath({ killerId, victimId, zoneId, deathRule = 'safe', now = Date.now() }) {
    const deathRules = this.registry.gameplay?.deathRules || {};
    const ruleCfg = deathRules[deathRule] || deathRules.safe || {
      silverDropFraction: 0,
      inventoryDropFraction: 0,
      minStackDrop: 0,
      dropEquipped: false,
    };
    const bagCfg = this._getBagConfig();

    const inv = this.ecs.getComponent(victimId, 'Inventory');
    const equip = this.ecs.getComponent(victimId, 'Equipment');
    const vTf = this.ecs.getComponent(victimId, 'Transform');
    const pVictim = this.ecs.getComponent(victimId, 'Player');
    if (!inv || !vTf) {
      return { bagId: null, droppedSilver: 0, droppedItems: [] };
    }

    const silverFrac = Math.max(0, Math.min(1, Number(ruleCfg.silverDropFraction) || 0));
    const droppedSilver = Math.floor((inv.silver || 0) * silverFrac);
    if (droppedSilver > 0) {
      inv.silver -= droppedSilver;
    }

    const invFrac = Math.max(0, Math.min(1, Number(ruleCfg.inventoryDropFraction) || 0));
    const minStackDrop = Math.max(0, Math.floor(Number(ruleCfg.minStackDrop) || 0));
    /** @type {Array<{ itemId: string, qty: number }>} */
    const droppedItems = [];

    if (invFrac > 0 && Array.isArray(inv.slots)) {
      const stackEntries = [];
      const singleEntries = [];

      for (const entry of inv.slots) {
        if (!entry || entry.qty <= 0) continue;
        const def = this.registry.items.get(getBaseItemId(entry.itemId));
        if (!def || def.tradeable === false || def.category === 'cargo') continue;
        if (entry.qty > 1) {
          stackEntries.push({ itemId: entry.itemId, qty: entry.qty });
        } else {
          singleEntries.push({ itemId: entry.itemId, qty: 1 });
        }
      }

      for (const entry of stackEntries) {
        const rawDrop =
          invFrac >= 1
            ? entry.qty
            : Math.max(minStackDrop, Math.round(entry.qty * invFrac));
        const dropQty = Math.min(entry.qty, rawDrop);
        if (dropQty > 0 && removeItemFromContainer(inv.slots, entry.itemId, dropQty)) {
          droppedItems.push({ itemId: entry.itemId, qty: dropQty });
        }
      }

      const numSinglesToDrop =
        invFrac >= 1
          ? singleEntries.length
          : singleEntries.length > 0
            ? Math.max(1, Math.floor(singleEntries.length * invFrac))
            : 0;
      for (let i = singleEntries.length - 1; i >= singleEntries.length - numSinglesToDrop; i--) {
        const entry = singleEntries[i];
        if (entry && removeItemFromContainer(inv.slots, entry.itemId, 1)) {
          droppedItems.push({ itemId: entry.itemId, qty: 1 });
        }
      }
    }

    if (ruleCfg.dropEquipped === true && equip) {
      let strippedAny = false;
      for (const slot of EQUIP_SLOTS) {
        const equippedId = equip[slot];
        if (!equippedId) continue;
        const def = this.registry.items.get(getBaseItemId(equippedId));
        if (!def || def.tradeable === false || def.category === 'cargo') continue;
        droppedItems.push({ itemId: equippedId, qty: 1 });
        equip[slot] = null;
        strippedAny = true;
      }
      if (strippedAny) {
        this.equipmentSystem?.recomputeLoadout(victimId);
      }
    }

    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

    if (droppedSilver <= 0 && droppedItems.length === 0) {
      return { bagId: null, droppedSilver: 0, droppedItems: [] };
    }

    const killerIsPlayer = Boolean(
      killerId && killerId !== victimId && this.ecs.hasComponents(killerId, ['Player'])
    );
    const pKiller = killerIsPlayer ? this.ecs.getComponent(killerId, 'Player') : null;

    const bagId = this.ecs.createEntity('bag');
    this.ecs.addComponent(bagId, 'Transform', {
      zoneId,
      x: Number(vTf.x.toFixed(2)),
      z: Number(vTf.z.toFixed(2)),
      yaw: 0,
    });
    this.ecs.addComponent(bagId, 'LootBag', {
      victimId,
      victimName: pVictim?.name || 'Adventurer',
      ownerId: killerIsPlayer ? killerId : null,
      ownerName: pKiller?.name || null,
      ownerPriorityUntil: killerIsPlayer ? now + (bagCfg.ownerPriorityMs ?? 20000) : 0,
      expiresAt: now + (bagCfg.despawnMs ?? 120000),
      silver: droppedSilver,
      items: droppedItems,
    });

    this.worldState?.recordLedgerEvent({
      kind: 'loot_drop',
      zoneId,
      deathRule,
      killerId: killerIsPlayer ? killerId : null,
      victimId,
      silver: droppedSilver,
      items: droppedItems,
    });

    return { bagId, droppedSilver, droppedItems };
  }

  claimLootBag(playerId, bagEntityId, now = Date.now()) {
    const req = ['Player', 'Transform', 'CombatState', 'Inventory', 'Equipment'];
    if (!this.ecs.hasComponents(playerId, req)) {
      return { ok: false, reason: 'Invalid player' };
    }
    if (!this.ecs.hasComponents(bagEntityId, ['LootBag', 'Transform'])) {
      return { ok: false, reason: 'Loot bag no longer exists' };
    }

    const combat = this.ecs.getComponent(playerId, 'CombatState');
    if (!combat?.alive) {
      return { ok: false, reason: 'Cannot loot while knocked down' };
    }

    const pTf = this.ecs.getComponent(playerId, 'Transform');
    const bTf = this.ecs.getComponent(bagEntityId, 'Transform');
    const bag = this.ecs.getComponent(bagEntityId, 'LootBag');
    const bagCfg = this._getBagConfig();

    if (pTf.zoneId !== bTf.zoneId) {
      return { ok: false, reason: 'Loot bag is in another zone' };
    }
    if (distance2D(pTf.x, pTf.z, bTf.x, bTf.z) > (bagCfg.interactRange ?? 4.2)) {
      this.notifyPlayer?.(playerId, 'Move closer to loot this bag.', 'warn');
      return { ok: false, reason: 'Too far to loot' };
    }

    if (
      bag.ownerId &&
      bag.ownerId !== playerId &&
      !this.partySystem?.areInSameParty(bag.ownerId, playerId) &&
      now < bag.ownerPriorityUntil
    ) {
      const rem = Math.max(1, Math.ceil((bag.ownerPriorityUntil - now) / 1000));
      this.notifyPlayer?.(
        playerId,
        `Reserved for ${bag.ownerName || 'victor'} (${rem}s remaining).`,
        'warn'
      );
      return { ok: false, reason: 'Reserved for killer' };
    }

    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');

    const claimedSilver = bag.silver || 0;
    if (claimedSilver > 0) {
      inv.silver = (inv.silver || 0) + claimedSilver;
      bag.silver = 0;
    }

    const claimedItems = [];
    const remainingItems = [];
    for (const entry of bag.items || []) {
      const added = addItemToContainer(inv.slots, entry.itemId, entry.qty, this.registry);
      if (added.ok) {
        claimedItems.push(entry);
      } else {
        remainingItems.push(entry);
      }
    }
    bag.items = remainingItems;
    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

    const parts = [];
    if (claimedSilver > 0) parts.push(`+${claimedSilver} Silver`);
    if (claimedItems.length > 0) {
      const totalQty = claimedItems.reduce((acc, it) => acc + it.qty, 0);
      parts.push(`${totalQty} item${totalQty === 1 ? '' : 's'}`);
    }

    if (parts.length > 0) {
      this.notifyPlayer?.(
        playerId,
        `Looted ${parts.join(' and ')} from ${bag.victimName}'s bag!`,
        'success'
      );
    }
    if (remainingItems.length > 0) {
      this.notifyPlayer?.(playerId, 'Inventory full — some items remain in the bag.', 'warn');
    }

    if (bag.silver <= 0 && bag.items.length === 0) {
      this.ecs.destroyEntity(bagEntityId);
    }

    this.syncPrivateState?.(playerId);
    return { ok: true, claimedSilver, claimedItems };
  }

  update(now = Date.now()) {
    for (const bagId of this.ecs.query(['LootBag'])) {
      const bag = this.ecs.getComponent(bagId, 'LootBag');
      if (
        !bag ||
        now >= bag.expiresAt ||
        ((bag.silver || 0) <= 0 && (!bag.items || bag.items.length === 0))
      ) {
        this.ecs.destroyEntity(bagId);
      }
    }
  }
}
