/**
 * Pure deterministic RPG & physics formulas shared between authoritative server and client prediction.
 */

export const MAX_SKILL_LEVEL = 99;
export const BASE_CARRY_CAPACITY = 50;
export const BASE_MOVE_SPEED = 6.2;
export const BASE_MAX_HP = 180;
export const BASE_MAX_ENERGY = 100;

/**
 * Total cumulative XP required to reach `level` (Lv 1 = 0 XP).
 * Smooth RuneScape-inspired exponential + polynomial progression.
 */
export function xpForLevel(level) {
  if (level <= 1) return 0;
  let points = 0;
  for (let lvl = 1; lvl < level; lvl++) {
    points += Math.floor(lvl + 140 * Math.pow(2, lvl / 6.5));
  }
  return Math.floor(points / 2);
}

/**
 * Compute current skill level (1..99) from cumulative XP.
 */
export function levelFromXp(xp = 0) {
  const safeXp = Math.max(0, Math.floor(xp));
  let lvl = 1;
  while (lvl < MAX_SKILL_LEVEL && safeXp >= xpForLevel(lvl + 1)) {
    lvl++;
  }
  return lvl;
}

/**
 * Compute normalized progress [0..1] towards next level.
 */
export function xpProgress(xp = 0) {
  const level = levelFromXp(xp);
  if (level >= MAX_SKILL_LEVEL) return { level, current: xp, next: xp, ratio: 1 };
  const floorXp = xpForLevel(level);
  const ceilXp = xpForLevel(level + 1);
  const span = Math.max(1, ceilXp - floorXp);
  return {
    level,
    current: xp - floorXp,
    needed: span,
    nextTotal: ceilXp,
    ratio: Math.min(1, Math.max(0, (xp - floorXp) / span)),
  };
}

/**
 * Albion-style Item Power (IP) soft-cap calculation driven by live zoneRules.
 */
export function computeEffectiveIp(rawIp, zoneRules = {}) {
  const ip = Math.max(0, Number(rawIp) || 0);
  const softCap = Number(zoneRules?.ipSoftCap) || 0;
  if (softCap <= 0 || ip <= softCap) return Math.round(ip);
  const kept = zoneRules?.ipExcessKept ?? 0.2;
  return Math.round(softCap + (ip - softCap) * kept);
}

/**
 * Compute final mitigated damage using Item Power scaling and hyperbolic armor mitigation.
 * Every 100 IP above 500 scales outgoing power by ~9%.
 * Armor reduces damage via 100 / (100 + armor).
 */
export function computeDamage({
  basePower = 20,
  skillPower = 0,
  damageScale = 1,
  attackerIp = 500,
  defenderArmor = 0,
  isPvP = false,
}) {
  const ipMultiplier = Math.pow(1.09, (attackerIp - 500) / 100);
  const raw = (basePower * damageScale + skillPower) * ipMultiplier;
  const effectiveArmor = Math.max(-50, Number(defenderArmor) || 0);
  const mitigation = 100 / (100 + Math.max(0, effectiveArmor));
  const pvpFactor = isPvP ? 0.85 : 1.0;
  return Math.max(1, Math.round(raw * mitigation * pvpFactor));
}

/**
 * Albion-style Resource Return Rate (RRR) from a zone's craftingBonus.
 * Example: craftingBonus 0.22 -> 0.22 / 1.22 = ~18.03% material return rate.
 */
export function computeCraftingReturnRate(craftingBonus = 0) {
  const bonus = Math.max(0, Number(craftingBonus) || 0);
  if (bonus <= 0) return 0;
  return bonus / (1 + bonus);
}

/**
 * Two-tier carry weight capacity:
 * - passiveCarryCapacity (bags, horses) is ALWAYS active.
 * - activeCarryCapacity (transport oxen, carts) is ONLY active while mounted!
 */
export function computeCarryCapacity({
  baseCapacity = BASE_CARRY_CAPACITY,
  passiveBonus = 0,
  activeBonus = 0,
  mounted = false,
}) {
  return baseCapacity + passiveBonus + (mounted ? activeBonus : 0);
}

/**
 * Movement speed multiplier from carry weight encumbrance.
 * <= 100% capacity: 1.0x speed
 * 100%..160% capacity: smoothly slows from 1.0x down to 0.25x
 * > 160% capacity: overburdened crawl (0.15x)
 */
export function computeEncumbranceMultiplier(currentWeight, maxCapacity) {
  const cap = Math.max(1, maxCapacity);
  const ratio = currentWeight / cap;
  if (ratio <= 1.0) return 1.0;
  if (ratio >= 1.6) return 0.15;
  const t = (ratio - 1.0) / 0.6;
  return Number((1.0 - t * 0.75).toFixed(3));
}

/**
 * Bank Note item ID helpers (`note:<itemId>`).
 * Noted items weigh 0.01 kg each and stack for hauling/trading, redeemable at any City Bank.
 */
export function isNoteItemId(itemId) {
  return typeof itemId === 'string' && itemId.startsWith('note:');
}

export function toNoteItemId(itemId) {
  return isNoteItemId(itemId) ? itemId : `note:${itemId}`;
}

export function fromNoteItemId(itemId) {
  return isNoteItemId(itemId) ? itemId.slice(5) : itemId;
}

export const ITEM_QUALITY_ORDER = Object.freeze([
  'normal',
  'good',
  'outstanding',
  'excellent',
  'masterpiece',
]);

/**
 * Parse canonical encoded item IDs supporting both Bank Notes (`note:<baseId>`)
 * and Crafting Quality Tiers (`<baseId>@<quality>`, where `normal` omits the suffix).
 */
export function parseItemId(itemId) {
  if (typeof itemId !== 'string' || !itemId) {
    return { raw: '', noted: false, baseId: '', quality: 'normal' };
  }
  const noted = isNoteItemId(itemId);
  const body = noted ? itemId.slice(5) : itemId;
  const atIdx = body.indexOf('@');
  if (atIdx <= 0) {
    return { raw: itemId, noted, baseId: body, quality: 'normal' };
  }
  const baseId = body.slice(0, atIdx);
  const rawQuality = body.slice(atIdx + 1);
  const quality = ITEM_QUALITY_ORDER.includes(rawQuality) ? rawQuality : 'normal';
  return { raw: itemId, noted, baseId, quality };
}

export function getBaseItemId(itemId) {
  return parseItemId(itemId).baseId;
}

export function getItemQuality(itemId) {
  return parseItemId(itemId).quality;
}

export function withItemQuality(baseId, quality = 'normal') {
  const cleanBase = getBaseItemId(baseId);
  if (!cleanBase) return '';
  if (!quality || quality === 'normal' || !ITEM_QUALITY_ORDER.includes(quality)) {
    return cleanBase;
  }
  return `${cleanBase}@${quality}`;
}

/**
 * Roll crafting item quality weighted by crafter skill level from `gameplay.json -> crafting`.
 */
export function rollCraftingQuality(skillLevel = 1, craftingCfg = null, rng = Math.random) {
  const qualities = craftingCfg?.qualities;
  if (!qualities || typeof qualities !== 'object') return 'normal';
  const bonusPerLevel = Math.max(0, Number(craftingCfg.levelWeightBonusPerLevel) || 0.04);
  const lvlFactor = Math.max(0, (Number(skillLevel) || 1) - 1) * bonusPerLevel;

  const entries = [];
  let totalWeight = 0;
  for (let i = 0; i < ITEM_QUALITY_ORDER.length; i++) {
    const key = ITEM_QUALITY_ORDER[i];
    const def = qualities[key];
    if (!def) continue;
    const baseWeight = Math.max(0, Number(def.weight) || 0);
    // Higher qualities scale up with crafting level; normal stays constant so high-level crafters beat odds cleanly
    const adjusted = i === 0 ? baseWeight : baseWeight * (1 + lvlFactor * i);
    if (adjusted > 0) {
      entries.push({ key, weight: adjusted });
      totalWeight += adjusted;
    }
  }
  if (totalWeight <= 0) return 'normal';
  let pick = Math.max(0, Math.min(0.999999, Number(rng()) || 0)) * totalWeight;
  for (const e of entries) {
    pick -= e.weight;
    if (pick <= 0) return e.key;
  }
  return entries[entries.length - 1].key;
}

/**
 * Resolve circle-vs-circle static obstacle collisions with smooth tangential sliding.
 */
export function resolveCircleObstacles(x, z, entityRadius = 0.55, obstacles = []) {
  let rx = x;
  let rz = z;
  for (let pass = 0; pass < 2; pass++) {
    for (const obs of obstacles) {
      const minDist = entityRadius + (obs.radius || 1.0);
      const dx = rx - obs.x;
      const dz = rz - obs.z;
      const distSq = dx * dx + dz * dz;
      if (distSq < minDist * minDist) {
        const dist = Math.sqrt(distSq);
        if (dist < 0.0001) {
          rx = obs.x + minDist;
        } else {
          const push = (minDist - dist) / dist;
          rx += dx * push;
          rz += dz * push;
        }
      }
    }
  }
  return { x: rx, z: rz };
}

/**
 * Clamp entity coordinates inside a rectangular zone boundary (`halfWidth`, `halfDepth`).
 */
export function clampToZoneBounds(x, z, entityRadius = 0.55, bounds = { halfWidth: 55, halfDepth: 55 }) {
  const maxX = Math.max(2, (bounds.halfWidth || 55) - entityRadius);
  const maxZ = Math.max(2, (bounds.halfDepth || 55) - entityRadius);
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    z: Math.max(-maxZ, Math.min(maxZ, z)),
  };
}

/**
 * Deterministic single-step 2D ground movement integrator.
 * Shared verbatim between authoritative Server MovementSystem and Client movement prediction!
 */
export function stepMovement({
  x,
  z,
  dirX = 0,
  dirZ = 0,
  speed = BASE_MOVE_SPEED,
  dt = 0.05,
  zone = null,
  entityRadius = 0.55,
}) {
  const clampedDt = Math.min(0.2, Math.max(0, Number(dt) || 0));
  let nx = Number(dirX) || 0;
  let nz = Number(dirZ) || 0;
  const magSq = nx * nx + nz * nz;
  if (magSq > 0.00001) {
    const mag = Math.sqrt(magSq);
    if (mag > 1) {
      nx /= mag;
      nz /= mag;
    }
  } else {
    nx = 0;
    nz = 0;
  }

  let nextX = x + nx * speed * clampedDt;
  let nextZ = z + nz * speed * clampedDt;

  if (zone?.obstacles?.length) {
    const slid = resolveCircleObstacles(nextX, nextZ, entityRadius, zone.obstacles);
    nextX = slid.x;
    nextZ = slid.z;
  }
  if (zone?.bounds) {
    const clamped = clampToZoneBounds(nextX, nextZ, entityRadius, zone.bounds);
    nextX = clamped.x;
    nextZ = clamped.z;
  }

  return {
    x: Number(nextX.toFixed(4)),
    z: Number(nextZ.toFixed(4)),
    moving: magSq > 0.001 && speed > 0.01,
  };
}

/**
 * Stepped collision-aware dash integrator that respects zone obstacles and bounds
 * so dash skills cannot tunnel through fountains, pillars, or arena boundaries.
 */
export function stepDash({
  x,
  z,
  targetX,
  targetZ,
  stopOffset = 1.25,
  substepDist = 0.4,
  entityRadius = 0.55,
  zone = null,
}) {
  let curX = Number(x) || 0;
  let curZ = Number(z) || 0;
  const rawDist = distance2D(curX, curZ, targetX, targetZ);
  const totalDist = Math.max(0, rawDist - Math.max(0, stopOffset));

  if (totalDist <= 0.001 || rawDist <= 0.001) {
    if (zone?.obstacles?.length) {
      const slid = resolveCircleObstacles(curX, curZ, entityRadius, zone.obstacles);
      curX = slid.x;
      curZ = slid.z;
    }
    if (zone?.bounds) {
      const clamped = clampToZoneBounds(curX, curZ, entityRadius, zone.bounds);
      curX = clamped.x;
      curZ = clamped.z;
    }
    return {
      x: Number(curX.toFixed(4)),
      z: Number(curZ.toFixed(4)),
    };
  }

  const dirX = (targetX - curX) / rawDist;
  const dirZ = (targetZ - curZ) / rawDist;
  const steps = Math.max(1, Math.ceil(totalDist / Math.max(0.1, substepDist)));
  const stepLen = totalDist / steps;

  for (let i = 0; i < steps; i++) {
    const prevX = curX;
    const prevZ = curZ;
    let nextX = curX + dirX * stepLen;
    let nextZ = curZ + dirZ * stepLen;

    if (zone?.obstacles?.length) {
      const slid = resolveCircleObstacles(nextX, nextZ, entityRadius, zone.obstacles);
      nextX = slid.x;
      nextZ = slid.z;
    }
    if (zone?.bounds) {
      const clamped = clampToZoneBounds(nextX, nextZ, entityRadius, zone.bounds);
      nextX = clamped.x;
      nextZ = clamped.z;
    }

    const forwardProgress = (nextX - prevX) * dirX + (nextZ - prevZ) * dirZ;
    curX = nextX;
    curZ = nextZ;
    if (forwardProgress < 0.005) {
      break;
    }
  }

  return {
    x: Number(curX.toFixed(4)),
    z: Number(curZ.toFixed(4)),
  };
}

export function distance2D(ax, az, bx, bz) {
  const dx = ax - bx;
  const dz = az - bz;
  return Math.sqrt(dx * dx + dz * dz);
}
