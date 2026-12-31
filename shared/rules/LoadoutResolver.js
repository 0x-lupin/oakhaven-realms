/**
 * Classless "You Are What You Wear" LoadoutResolver.
 * Dynamically computes stats, Item Power (raw + zone-capped), 6-slot active skill hotbar,
 * gathering tool bonuses, two-tier transport carry capacity, and zone-filtered 3D appearance.
 */
import {
  BASE_CARRY_CAPACITY,
  BASE_MAX_ENERGY,
  BASE_MAX_HP,
  BASE_MOVE_SPEED,
  computeCarryCapacity,
  computeEffectiveIp,
  getBaseItemId,
  getItemQuality,
} from './Formulas.js';

export const EQUIP_SLOTS = Object.freeze([
  'mainHand',
  'offHand',
  'head',
  'chest',
  'legs',
  'cape',
  'bag',
  'mount',
  'tool',
]);

export const COMBAT_IP_SLOTS = Object.freeze([
  'mainHand',
  'offHand',
  'head',
  'chest',
  'legs',
  'cape',
]);

export function createEmptyEquipment() {
  return {
    mainHand: null,
    offHand: null,
    head: null,
    chest: null,
    legs: null,
    cape: null,
    bag: null,
    mount: null,
    tool: null,
  };
}

export function createEmptyCosmetics() {
  return {
    outfitSkin: null,
  };
}

/**
 * Compute full loadout stats, skills, lockouts, carry capacity, quality bonuses, and 3D visual descriptor.
 */
export function resolveLoadout({
  equipment = {},
  cosmetics = {},
  mounted = false,
  zoneRules = {},
  registry,
}) {
  const itemsReg = registry.items;
  const qualityMap = registry.gameplay?.crafting?.qualities || {};
  const equippedItems = {};
  const equippedQualities = {};
  for (const slot of EQUIP_SLOTS) {
    const rawId = equipment[slot];
    const baseId = rawId ? getBaseItemId(rawId) : null;
    equippedItems[slot] = baseId ? itemsReg.get(baseId) : null;
    equippedQualities[slot] = rawId ? getItemQuality(rawId) : 'normal';
  }

  const getQualityDef = (slot) => {
    const q = equippedQualities[slot] || 'normal';
    return qualityMap[q] || { ipBonus: 0, statMult: 1.0 };
  };

  const mainHandItem = equippedItems.mainHand;
  const offHandLocked = Boolean(mainHandItem?.twoHanded);
  if (offHandLocked) {
    equippedItems.offHand = null;
    equippedQualities.offHand = 'normal';
  }

  const canMount = zoneRules?.allowMounts !== false && Boolean(equippedItems.mount);
  const isMounted = Boolean(mounted && canMount);

  let bonusHp = 0;
  let bonusEnergy = 0;
  let attackPower = 14; // unarmed baseline
  let armor = 8;
  let moveSpeedBonus = 0;
  let passiveCarryBonus = 0;
  let activeCarryBonus = 0;
  const gatherBonuses = { woodcutting: 0, mining: 0, fishing: 0 };
  const toolTiers = { woodcutting: 0, mining: 0, fishing: 0 };

  for (const slot of EQUIP_SLOTS) {
    const item = equippedItems[slot];
    if (!item) continue;
    const stats = item.stats || {};
    const qDef = getQualityDef(slot);
    const statMult = Number(qDef.statMult) || 1.0;

    bonusHp += Math.round((stats.maxHp || 0) * statMult);
    bonusEnergy += Math.round((stats.maxEnergy || 0) * statMult);
    attackPower += Math.round((stats.attackPower || 0) * statMult);
    armor += Math.round((stats.armor || 0) * statMult);

    // Mount active speed only applies while mounted; boots/armor speed applies while unmounted or always
    if (slot === 'mount') {
      passiveCarryBonus += item.passiveCarryCapacity || 0;
      activeCarryBonus += item.activeCarryCapacity || 0;
      if (isMounted) {
        moveSpeedBonus += stats.moveSpeedBonus || 0;
        armor += Math.round((stats.mountedArmor || 0) * statMult);
      }
    } else {
      moveSpeedBonus += stats.moveSpeedBonus || 0;
      passiveCarryBonus += Math.round((item.passiveCarryCapacity || 0) * statMult);
      activeCarryBonus += item.activeCarryCapacity || 0;
    }

    if (item.toolType && item.gatherSpeedBonus) {
      gatherBonuses[item.toolType] = Math.max(
        gatherBonuses[item.toolType] || 0,
        Number((item.gatherSpeedBonus * statMult).toFixed(3))
      );
      toolTiers[item.toolType] = Math.max(toolTiers[item.toolType] || 0, item.tier || 1);
    }
  }

  // Item Power (IP) average across 6 combat slots; 2H mainHand counts for both mainHand + offHand
  let ipSum = 0;
  let ipCount = 0;
  for (const slot of COMBAT_IP_SLOTS) {
    if (slot === 'offHand' && offHandLocked && mainHandItem) {
      const mainQ = getQualityDef('mainHand');
      ipSum += (mainHandItem.itemPower || 500) + (mainQ.ipBonus || 0);
      ipCount++;
      continue;
    }
    const item = equippedItems[slot];
    const qDef = getQualityDef(slot);
    ipSum += item ? (item.itemPower || 500) + (qDef.ipBonus || 0) : 400;
    ipCount++;
  }
  const rawIp = Math.round(ipSum / Math.max(1, ipCount));
  const effectiveIp = computeEffectiveIp(rawIp, zoneRules);

  // Dynamic 6-slot Hotbar: [Q, W, E] from weapon/offhand, [R] chest, [D] head, [F] legs/cape
  const mainSkills = mainHandItem?.skills ? [...mainHandItem.skills] : ['unarmed_jab'];
  const offSkills = !offHandLocked && equippedItems.offHand?.skills ? equippedItems.offHand.skills : [];

  const slotQ = mainSkills[0] || 'unarmed_jab';
  const slotW = mainSkills[1] || offSkills[0] || null;
  const slotE = mainSkills[2] || (mainSkills[1] ? offSkills[0] : offSkills[1]) || null;
  const slotR = equippedItems.chest?.skills?.[0] || null;
  const slotD = equippedItems.head?.skills?.[0] || null;
  const slotF = equippedItems.legs?.skills?.[0] || equippedItems.cape?.skills?.[0] || null;

  const hotbar = [slotQ, slotW, slotE, slotR, slotD, slotF];

  // Cosmetic overrides automatically strip in competitive PvP zones where allowCosmeticOverrides === false
  const allowCosmetics = zoneRules?.allowCosmeticOverrides !== false;
  const activeSkinItem =
    allowCosmetics && cosmetics?.outfitSkin
      ? itemsReg.get(getBaseItemId(cosmetics.outfitSkin))
      : null;

  const appearance = {
    skinUsed: activeSkinItem ? activeSkinItem.id : null,
    cosmeticsSuppressed: Boolean(cosmetics?.outfitSkin && !allowCosmetics),
    mainHandModel: mainHandItem?.modelId || (equippedItems.tool?.modelId ?? null),
    mainHandColor: mainHandItem?.color || equippedItems.tool?.color || null,
    offHandModel: !offHandLocked ? equippedItems.offHand?.modelId || null : null,
    offHandColor: !offHandLocked ? equippedItems.offHand?.color || null : null,
    headModel: activeSkinItem?.visual?.headModel ?? equippedItems.head?.modelId ?? null,
    headColor: activeSkinItem?.visual?.primaryColor ?? equippedItems.head?.color ?? null,
    chestModel: activeSkinItem?.visual?.chestModel ?? equippedItems.chest?.modelId ?? 'tunic_linen',
    chestColor: activeSkinItem?.visual?.primaryColor ?? equippedItems.chest?.color ?? '#7c6a56',
    trimColor: activeSkinItem?.visual?.trimColor ?? equippedItems.chest?.trimColor ?? '#c89d54',
    legsColor: activeSkinItem?.visual?.secondaryColor ?? equippedItems.legs?.color ?? '#4a433b',
    capeColor: activeSkinItem?.visual?.capeColor ?? equippedItems.cape?.color ?? null,
    mountModel: isMounted ? equippedItems.mount?.modelId || null : null,
    mountColor: isMounted ? equippedItems.mount?.color || null : null,
  };

  const passiveCarryCapacity = BASE_CARRY_CAPACITY + passiveCarryBonus;
  const activeCarryCapacity = activeCarryBonus;
  const effectiveCarryCapacity = computeCarryCapacity({
    baseCapacity: BASE_CARRY_CAPACITY,
    passiveBonus: passiveCarryBonus,
    activeBonus: activeCarryBonus,
    mounted: isMounted,
  });

  return {
    offHandLocked,
    isMounted,
    rawIp,
    effectiveIp,
    equippedQualities,
    maxHp: BASE_MAX_HP + bonusHp,
    maxEnergy: BASE_MAX_ENERGY + bonusEnergy,
    attackPower,
    armor,
    moveSpeed: Number((BASE_MOVE_SPEED + moveSpeedBonus).toFixed(2)),
    gatherBonuses,
    toolTiers,
    passiveCarryCapacity,
    activeCarryCapacity,
    effectiveCarryCapacity,
    hotbar,
    appearance,
  };
}
