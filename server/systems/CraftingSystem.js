import { GameEvents } from '../../shared/core/Protocol.js';
import {
  computeCraftingReturnRate,
  distance2D,
  levelFromXp,
  rollCraftingQuality,
  withItemQuality,
} from '../../shared/rules/Formulas.js';
import {
  addItemToContainer,
  computeTotalWeight,
  grantSkillXp,
  hasIngredients,
  removeItemFromContainer,
} from './InventoryHelper.js';

/**
 * Authoritative CraftingSystem.
 * Enforces `stationType` proximity (e.g., Blacksmith Forge, Carpentry Workbench, Campfire),
 * rolls data-driven crafting quality tiers (`Normal` -> `Masterpiece`),
 * and calculates Albion-style city Resource Return Rate (RRR) material refunds!
 */
export class CraftingSystem {
  constructor({ ecs, registry, zoneManager, events, notifyPlayer, syncPrivateState, rng = Math.random }) {
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.events = events;
    this.notifyPlayer = notifyPlayer;
    this.syncPrivateState = syncPrivateState;
    this._rng = rng;
  }

  craft(playerId, { recipeId, count = 1 } = {}) {
    const recipe = this.registry.recipes.get(recipeId);
    if (!recipe) return { ok: false, reason: 'Unknown recipe' };

    const pTf = this.ecs.getComponent(playerId, 'Transform');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const skills = this.ecs.getComponent(playerId, 'Skills');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    if (!pTf || !inv || !skills || !combat?.alive) {
      return { ok: false, reason: 'Cannot craft right now' };
    }

    // 1. Validate proximity to matching crafting station NPC
    if (recipe.stationType && recipe.stationType !== 'none') {
      const nearStation = this._isNearStation(pTf.zoneId, pTf.x, pTf.z, recipe.stationType);
      if (!nearStation) {
        const msg = `Move closer to a ${recipe.stationType.toUpperCase()} station to craft ${recipe.name}`;
        this.notifyPlayer?.(playerId, msg, 'warn');
        return { ok: false, reason: msg };
      }
    }

    // 2. Validate crafting/cooking skill level
    const skillName = recipe.skill || 'crafting';
    const currentLevel = levelFromXp(skills.xp[skillName] || 0);
    if (currentLevel < (recipe.levelReq || 1)) {
      const msg = `Requires ${skillName} Lv.${recipe.levelReq} (you are Lv.${currentLevel})`;
      this.notifyPlayer?.(playerId, msg, 'warn');
      return { ok: false, reason: msg };
    }

    const batches = Math.max(1, Math.min(20, Math.floor(Number(count) || 1)));
    const zoneRules = this.zoneManager.getZoneRules(pTf.zoneId);
    const rrr = computeCraftingReturnRate(zoneRules.craftingBonus || 0);
    const craftingCfg = this.registry.gameplay?.crafting || null;
    const outItem = this.registry.items.get(recipe.output.itemId);
    const qualityCats = craftingCfg?.qualityCategories || ['weapon', 'offhand', 'armor', 'bag', 'tool'];
    const canRollQuality = Boolean(
      outItem && !outItem.stackable && qualityCats.includes(outItem.category)
    );

    let craftedCount = 0;
    const refundedTotals = {};
    const craftedItems = [];
    const notableQualities = [];

    for (let b = 0; b < batches; b++) {
      if (!hasIngredients(inv.slots, recipe.ingredients)) {
        if (craftedCount === 0) {
          return { ok: false, reason: 'Missing required crafting ingredients' };
        }
        break;
      }

      // Deduct ingredients
      for (const ing of recipe.ingredients) {
        removeItemFromContainer(inv.slots, ing.itemId, ing.qty);
      }

      const rolledQuality = canRollQuality
        ? rollCraftingQuality(currentLevel, craftingCfg, this._rng)
        : 'normal';
      const outputItemId = canRollQuality
        ? withItemQuality(recipe.output.itemId, rolledQuality)
        : recipe.output.itemId;

      // Add crafted output
      const added = addItemToContainer(
        inv.slots,
        outputItemId,
        recipe.output.qty,
        this.registry
      );
      if (!added.ok) {
        // Rollback ingredients if inventory has no free slot
        for (const ing of recipe.ingredients) {
          addItemToContainer(inv.slots, ing.itemId, ing.qty, this.registry);
        }
        if (craftedCount === 0) return added;
        break;
      }

      craftedItems.push({ itemId: outputItemId, quality: rolledQuality, qty: recipe.output.qty });
      if (rolledQuality !== 'normal') {
        const qLabel = craftingCfg?.qualities?.[rolledQuality]?.label || rolledQuality;
        notableQualities.push(qLabel);
      }

      // Albion-style Resource Return Rate (RRR): deterministic integer part + probabilistic remainder
      if (rrr > 0) {
        for (const ing of recipe.ingredients) {
          const expectedReturn = ing.qty * rrr;
          let returned = Math.floor(expectedReturn);
          if (this._rng() < expectedReturn - returned) {
            returned += 1;
          }
          if (returned > 0) {
            const refRes = addItemToContainer(inv.slots, ing.itemId, returned, this.registry);
            if (refRes.ok) {
              refundedTotals[ing.itemId] = (refundedTotals[ing.itemId] || 0) + returned;
            }
          }
        }
      }

      craftedCount++;
    }

    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
    const xpRes = grantSkillXp(skills.xp, skillName, (recipe.xp || 25) * craftedCount);

    const refundSummary = Object.entries(refundedTotals)
      .map(([id, q]) => `${q}x ${this.registry.items.get(id)?.name || id}`)
      .join(', ');
    const qualityTag = notableQualities.length ? ` [${notableQualities.join(', ')}!]` : '';

    const msg = refundSummary
      ? `Crafted ${craftedCount * recipe.output.qty}x ${outItem?.name}${qualityTag} (RRR refunded: ${refundSummary})`
      : `Crafted ${craftedCount * recipe.output.qty}x ${outItem?.name}${qualityTag}`;
    const hasHighQuality = craftedItems.some(
      (ci) => ci.quality === 'excellent' || ci.quality === 'masterpiece'
    );
    this.notifyPlayer?.(playerId, msg, hasHighQuality ? 'levelup' : 'success');

    if (xpRes.leveledUp) {
      this.notifyPlayer?.(
        playerId,
        `Level Up! ${skillName[0].toUpperCase() + skillName.slice(1)} reached Lv.${xpRes.newLevel}!`,
        'levelup'
      );
    }

    this.events.emit(GameEvents.ITEM_CRAFTED, {
      playerId,
      recipeId,
      craftedCount,
      craftedItems,
      refundedTotals,
    });
    this.syncPrivateState?.(playerId);

    return { ok: true, craftedCount, craftedItems, refundedTotals, rrr };
  }

  _isNearStation(zoneId, x, z, stationType) {
    for (const nid of this.ecs.query(['Npc', 'Transform'])) {
      const npc = this.ecs.getComponent(nid, 'Npc');
      const tf = this.ecs.getComponent(nid, 'Transform');
      if (tf.zoneId !== zoneId || npc.stationType !== stationType) continue;
      if (distance2D(x, z, tf.x, tf.z) <= (npc.interactRange || 4.5) + 1.2) {
        return true;
      }
    }
    return false;
  }
}
