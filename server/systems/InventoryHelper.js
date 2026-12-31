import {
  getBaseItemId,
  isNoteItemId,
  levelFromXp,
} from '../../shared/rules/Formulas.js';
import { EQUIP_SLOTS } from '../../shared/rules/LoadoutResolver.js';

export const MAX_INVENTORY_SLOTS = 32;

/**
 * Resolve base item definition even if `itemId` is a Bank Note (`note:<baseId>`)
 * or quality-encoded crafted gear (`<baseId>@<quality>`).
 */
export function getItemDef(registry, itemId) {
  const baseId = getBaseItemId(itemId);
  return registry.items.get(baseId);
}

export function isStackableItem(registry, itemId) {
  if (isNoteItemId(itemId)) return true;
  const def = registry.items.get(getBaseItemId(itemId));
  return Boolean(def?.stackable);
}

/**
 * Add `qty` of `itemId` to an inventory array `[{ itemId, qty }]`.
 * Returns `{ ok: boolean, reason?: string }`.
 */
export function addItemToContainer(slots, itemId, qty, registry, maxSlots = undefined) {
  const resolvedMaxSlots =
    maxSlots ?? registry?.gameplay?.inventory?.maxSlots ?? MAX_INVENTORY_SLOTS;
  const amount = Math.floor(Number(qty) || 0);
  if (amount <= 0) return { ok: false, reason: 'Invalid quantity' };
  const def = getItemDef(registry, itemId);
  if (!def) return { ok: false, reason: `Unknown item: ${itemId}` };

  const stackable = isStackableItem(registry, itemId);
  if (stackable) {
    const existing = slots.find((s) => s.itemId === itemId);
    if (existing) {
      existing.qty += amount;
      return { ok: true };
    }
    if (slots.length >= resolvedMaxSlots) {
      return { ok: false, reason: 'Inventory is full' };
    }
    slots.push({ itemId, qty: amount });
    return { ok: true };
  }

  if (slots.length + amount > resolvedMaxSlots) {
    return { ok: false, reason: 'Not enough free inventory slots' };
  }
  for (let i = 0; i < amount; i++) {
    slots.push({ itemId, qty: 1 });
  }
  return { ok: true };
}

/**
 * Remove `qty` of `itemId` from an inventory array.
 */
export function removeItemFromContainer(slots, itemId, qty = 1) {
  const amount = Math.floor(Number(qty) || 0);
  if (amount <= 0) return false;
  if (countItemInContainer(slots, itemId) < amount) return false;

  let remaining = amount;
  for (let i = slots.length - 1; i >= 0 && remaining > 0; i--) {
    if (slots[i].itemId !== itemId) continue;
    const take = Math.min(slots[i].qty, remaining);
    slots[i].qty -= take;
    remaining -= take;
    if (slots[i].qty <= 0) {
      slots.splice(i, 1);
    }
  }
  return true;
}

export function countItemInContainer(slots, itemId) {
  let total = 0;
  for (const s of slots) {
    if (s.itemId === itemId) total += s.qty;
  }
  return total;
}

export function hasIngredients(slots, ingredients = []) {
  for (const ing of ingredients) {
    if (countItemInContainer(slots, ing.itemId) < ing.qty) return false;
  }
  return true;
}

/**
 * Compute total carry weight in kg (inventory + equipped gear excluding mount).
 * Noted items (`note:<id>`) weigh only `noteUnitWeight` (default 0.01 kg) each!
 */
export function computeTotalWeight(inventorySlots = [], equipment = {}, registry) {
  const noteWeight = registry?.gameplay?.inventory?.noteUnitWeight ?? 0.01;
  let weight = 0;
  for (const entry of inventorySlots) {
    if (isNoteItemId(entry.itemId)) {
      weight += noteWeight * entry.qty;
      continue;
    }
    const def = registry.items.get(getBaseItemId(entry.itemId));
    if (def) {
      weight += (def.weight || 0) * entry.qty;
    }
  }

  for (const slot of EQUIP_SLOTS) {
    if (slot === 'mount') continue;
    const itemId = equipment[slot];
    if (!itemId) continue;
    const def = registry.items.get(getBaseItemId(itemId));
    if (def) weight += def.weight || 0;
  }

  return Number(weight.toFixed(2));
}

/**
 * Award XP to a named skill and detect level-ups.
 */
export function grantSkillXp(skillsXpObj, skillName, amount) {
  const gain = Math.max(0, Math.floor(Number(amount) || 0));
  const prevXp = skillsXpObj[skillName] || 0;
  const oldLevel = levelFromXp(prevXp);
  const nextXp = prevXp + gain;
  skillsXpObj[skillName] = nextXp;
  const newLevel = levelFromXp(nextXp);
  return {
    skill: skillName,
    gained: gain,
    xp: nextXp,
    oldLevel,
    newLevel,
    leveledUp: newLevel > oldLevel,
  };
}
