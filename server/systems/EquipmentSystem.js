import { GameEvents } from '../../shared/core/Protocol.js';
import { getBaseItemId, isNoteItemId } from '../../shared/rules/Formulas.js';
import { EQUIP_SLOTS, resolveLoadout } from '../../shared/rules/LoadoutResolver.js';
import {
  addItemToContainer,
  computeTotalWeight,
  removeItemFromContainer,
} from './InventoryHelper.js';

/**
 * Authoritative classless equipment, 2H offHand mutual-exclusion, cosmetic skin overrides,
 * mount toggling, consumable usage, and zone-rule-aware loadout recomputation.
 */
export class EquipmentSystem {
  constructor({ ecs, registry, zoneManager, events, notifyPlayer }) {
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.events = events;
    this.notifyPlayer = notifyPlayer;

    this.events.on(GameEvents.ZONE_RULES_UPDATED, ({ zoneId }) => {
      for (const pid of this.ecs.query(['Player', 'Transform', 'Equipment'])) {
        const tf = this.ecs.getComponent(pid, 'Transform');
        if (tf.zoneId === zoneId) {
          this.recomputeLoadout(pid);
        }
      }
    });

    this.events.on(GameEvents.PLAYER_ZONE_CHANGED, ({ playerId }) => {
      this.recomputeLoadout(playerId);
    });
  }

  recomputeLoadout(playerId) {
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const cosmetics = this.ecs.getComponent(playerId, 'AppearanceOverride');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    if (!tf || !equip || !inv || !combat) return null;

    const zoneRules = this.zoneManager.getZoneRules(tf.zoneId);
    if (zoneRules.allowMounts === false && mountState?.mounted) {
      mountState.mounted = false;
      this.notifyPlayer?.(playerId, 'Mounts are disabled in this zone — dismounted.', 'info');
    }

    const resolved = resolveLoadout({
      equipment: equip,
      cosmetics,
      mounted: Boolean(mountState?.mounted),
      zoneRules,
      registry: this.registry,
    });

    if (!resolved.isMounted && mountState) {
      mountState.mounted = false;
    }

    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

    this.ecs.addComponent(playerId, 'Loadout', resolved);

    // Adjust maxHp / maxEnergy proportionally while preserving current alive status
    const prevMaxHp = combat.maxHp || resolved.maxHp;
    combat.maxHp = resolved.maxHp;
    combat.maxEnergy = resolved.maxEnergy;
    combat.attackPower = resolved.attackPower;
    combat.armor = resolved.armor;
    combat.effectiveIp = resolved.effectiveIp;

    if (combat.alive) {
      if (combat.hp > combat.maxHp) combat.hp = combat.maxHp;
      if (prevMaxHp < combat.maxHp && combat.hp === prevMaxHp) {
        combat.hp = combat.maxHp;
      }
      if (combat.energy > combat.maxEnergy) combat.energy = combat.maxEnergy;
    }

    this.events.emit(GameEvents.LOADOUT_CHANGED, { playerId, loadout: resolved });
    return resolved;
  }

  equipItem(playerId, { invIndex = null, itemId = null } = {}) {
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const cosmetics = this.ecs.getComponent(playerId, 'AppearanceOverride');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    if (!inv || !equip || !combat?.alive) {
      return { ok: false, reason: 'Cannot change gear right now' };
    }

    let slotEntry = null;
    let resolvedIndex = -1;
    if (typeof invIndex === 'number' && inv.slots[invIndex]) {
      slotEntry = inv.slots[invIndex];
      resolvedIndex = invIndex;
    } else if (itemId) {
      resolvedIndex = inv.slots.findIndex((s) => s.itemId === itemId);
      slotEntry = resolvedIndex >= 0 ? inv.slots[resolvedIndex] : null;
    }

    if (!slotEntry) return { ok: false, reason: 'Item not found in inventory' };
    if (isNoteItemId(slotEntry.itemId)) {
      return { ok: false, reason: 'Un-note bank notes at a City Banker before equipping' };
    }

    const rawItemId = slotEntry.itemId;
    const def = this.registry.items.get(getBaseItemId(rawItemId));
    if (!def) return { ok: false, reason: 'Invalid item definition' };

    // Handle Consumables cleanly if user clicks them
    if (def.category === 'consumable') {
      return this.useConsumable(playerId, def.id);
    }

    // Handle Cosmetic Wardrobe skins
    if (def.category === 'cosmetic' && def.slot === 'outfitSkin') {
      const previousSkin = cosmetics.outfitSkin;
      inv.slots.splice(resolvedIndex, 1);
      if (previousSkin) {
        addItemToContainer(inv.slots, previousSkin, 1, this.registry);
      }
      cosmetics.outfitSkin = rawItemId;
      this.recomputeLoadout(playerId);
      return { ok: true, equippedSlot: 'outfitSkin', itemId: rawItemId };
    }

    const targetSlot = def.slot;
    if (!targetSlot || !EQUIP_SLOTS.includes(targetSlot)) {
      return { ok: false, reason: `${def.name} cannot be equipped` };
    }

    // Check inventory space when 2H weapon displaces BOTH mainHand and offHand
    const displaced = [];
    if (targetSlot === 'mainHand') {
      if (equip.mainHand) displaced.push(equip.mainHand);
      if (def.twoHanded && equip.offHand) displaced.push(equip.offHand);
    } else if (targetSlot === 'offHand') {
      if (equip.offHand) displaced.push(equip.offHand);
      const currentMain = equip.mainHand
        ? this.registry.items.get(getBaseItemId(equip.mainHand))
        : null;
      if (currentMain?.twoHanded) {
        displaced.push(equip.mainHand);
      }
    } else if (equip[targetSlot]) {
      displaced.push(equip[targetSlot]);
    }

    // Removing 1 slotEntry frees 1 slot (if qty === 1); ensure displaced items fit
    const maxSlots = this.registry.gameplay?.inventory?.maxSlots ?? 32;
    const freedSlots = slotEntry.qty === 1 ? 1 : 0;
    const freeAfter = maxSlots - inv.slots.length + freedSlots;
    if (displaced.length > freeAfter) {
      return { ok: false, reason: 'Free an inventory slot before swapping 2H + Offhand gear' };
    }

    // Remove item being equipped from inventory
    if (slotEntry.qty > 1) {
      slotEntry.qty -= 1;
    } else {
      inv.slots.splice(resolvedIndex, 1);
    }

    // Clear displaced slots and return to inventory
    if (targetSlot === 'mainHand' && def.twoHanded && equip.offHand) {
      equip.offHand = null;
    }
    if (targetSlot === 'offHand') {
      const currentMain = equip.mainHand
        ? this.registry.items.get(getBaseItemId(equip.mainHand))
        : null;
      if (currentMain?.twoHanded) {
        equip.mainHand = null;
      }
    }
    if (targetSlot === 'mount') {
      const mountState = this.ecs.getComponent(playerId, 'MountState');
      if (mountState) mountState.mounted = false;
    }

    equip[targetSlot] = rawItemId;
    for (const oldItemId of displaced) {
      addItemToContainer(inv.slots, oldItemId, 1, this.registry);
    }

    this.recomputeLoadout(playerId);
    return { ok: true, equippedSlot: targetSlot, itemId: rawItemId };
  }

  unequipSlot(playerId, slot) {
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const cosmetics = this.ecs.getComponent(playerId, 'AppearanceOverride');
    if (!inv || !equip) return { ok: false, reason: 'Missing player state' };

    if (slot === 'outfitSkin') {
      if (!cosmetics?.outfitSkin) return { ok: false, reason: 'No cosmetic skin equipped' };
      const added = addItemToContainer(inv.slots, cosmetics.outfitSkin, 1, this.registry);
      if (!added.ok) return added;
      cosmetics.outfitSkin = null;
      this.recomputeLoadout(playerId);
      return { ok: true };
    }

    if (!EQUIP_SLOTS.includes(slot) || !equip[slot]) {
      return { ok: false, reason: 'Nothing equipped in that slot' };
    }

    const added = addItemToContainer(inv.slots, equip[slot], 1, this.registry);
    if (!added.ok) return added;

    if (slot === 'mount') {
      const mountState = this.ecs.getComponent(playerId, 'MountState');
      if (mountState) mountState.mounted = false;
    }

    equip[slot] = null;
    this.recomputeLoadout(playerId);
    return { ok: true };
  }

  setCosmetic(playerId, slot, itemId) {
    if (slot !== 'outfitSkin') return { ok: false, reason: 'Invalid cosmetic slot' };
    if (!itemId) {
      return this.unequipSlot(playerId, 'outfitSkin');
    }
    return this.equipItem(playerId, { itemId });
  }

  toggleMount(playerId) {
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    const player = this.ecs.getComponent(playerId, 'Player');
    if (!tf || !equip || !mountState || !combat?.alive) {
      return { ok: false, reason: 'Cannot mount right now' };
    }
    if (!equip.mount) {
      return { ok: false, reason: 'Equip an Ox or Steed in your Mount slot first' };
    }
    const zoneRules = this.zoneManager.getZoneRules(tf.zoneId);
    if (zoneRules.allowMounts === false) {
      return { ok: false, reason: 'Mounts are prohibited in this zone' };
    }

    mountState.mounted = !mountState.mounted;
    if (mountState.mounted && player?.gatherState) {
      player.gatherState = null;
      tf.anim = 'idle';
    }
    this.recomputeLoadout(playerId);
    return { ok: true, mounted: mountState.mounted };
  }

  useConsumable(playerId, itemId) {
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    if (!inv || !combat?.alive) return { ok: false, reason: 'Cannot consume while knocked out' };

    const def = this.registry.items.get(itemId);
    if (!def || def.category !== 'consumable') {
      return { ok: false, reason: 'Not a consumable item' };
    }

    const now = Date.now();
    const cdMs = this.registry.gameplay?.inventory?.consumableCooldownMs ?? 3000;
    if ((combat.cooldowns._potion || 0) > now) {
      return { ok: false, reason: `Food cooldown active (${Math.round(cdMs / 1000)}s)` };
    }

    if (!removeItemFromContainer(inv.slots, itemId, 1)) {
      return { ok: false, reason: 'No rations left' };
    }

    combat.cooldowns._potion = now + cdMs;
    const healed = Math.min(combat.maxHp - combat.hp, def.healAmount || 0);
    const energized = Math.min(combat.maxEnergy - combat.energy, def.energyAmount || 0);
    combat.hp = Math.min(combat.maxHp, combat.hp + (def.healAmount || 0));
    combat.energy = Math.min(combat.maxEnergy, combat.energy + (def.energyAmount || 0));
    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

    this.notifyPlayer?.(
      playerId,
      `Ate ${def.name} (+${healed} HP, +${energized} Energy)`,
      'success'
    );
    return { ok: true, healed, energized };
  }
}
