import { GameEvents } from '../../shared/core/Protocol.js';
import { distance2D, levelFromXp } from '../../shared/rules/Formulas.js';
import {
  addItemToContainer,
  computeTotalWeight,
  grantSkillXp,
} from './InventoryHelper.js';

/**
 * Authoritative multi-charge resource gathering & fishing system.
 * Enforces proximity, skill level requirements, tool speed bonuses, animations,
 * XP leveling, charge depletion, and timed node respawns.
 */
export class GatheringSystem {
  constructor({ ecs, registry, events, notifyPlayer, syncPrivateState }) {
    this.ecs = ecs;
    this.registry = registry;
    this.events = events;
    this.notifyPlayer = notifyPlayer;
    this.syncPrivateState = syncPrivateState;
  }

  startGathering(playerId, nodeEntityId) {
    const player = this.ecs.getComponent(playerId, 'Player');
    const pTf = this.ecs.getComponent(playerId, 'Transform');
    const skills = this.ecs.getComponent(playerId, 'Skills');
    const loadout = this.ecs.getComponent(playerId, 'Loadout');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    const nTf = this.ecs.getComponent(nodeEntityId, 'Transform');
    const nodeComp = this.ecs.getComponent(nodeEntityId, 'ResourceNode');

    if (!player || !pTf || !skills || !loadout || !combat?.alive || !nTf || !nodeComp) {
      return { ok: false, reason: 'Invalid resource target' };
    }
    if (pTf.zoneId !== nTf.zoneId) {
      return { ok: false, reason: 'Target is in another zone' };
    }
    if (nodeComp.charges <= 0) {
      return { ok: false, reason: `${nodeComp.name} is depleted and regrowing` };
    }

    const dist = distance2D(pTf.x, pTf.z, nTf.x, nTf.z);
    if (dist > 4.6) {
      return { ok: false, reason: 'Move closer to harvest this node' };
    }

    const def = this.registry.nodes.get(nodeComp.nodeId);
    const skillXp = skills.xp[def.skill] || 0;
    const playerLevel = levelFromXp(skillXp);
    if (playerLevel < def.levelReq) {
      const msg = `Requires ${def.skill} Lv.${def.levelReq} (you are Lv.${playerLevel})`;
      this.notifyPlayer?.(playerId, msg, 'warn');
      return { ok: false, reason: msg };
    }

    // Auto-dismount when starting to harvest/fish
    if (mountState?.mounted) {
      mountState.mounted = false;
      this.events.emit(GameEvents.PLAYER_ZONE_CHANGED, { playerId });
    }

    // Face the resource node
    pTf.yaw = Math.atan2(nTf.x - pTf.x, nTf.z - pTf.z);

    const durationMs = this._computeDurationMs(def, playerLevel, loadout);
    const now = Date.now();
    player.gatherState = {
      nodeEntityId,
      nodeId: def.id,
      startedAt: now,
      completeAt: now + durationMs,
      durationMs,
      animation: def.animation || 'chop',
    };
    pTf.anim = def.animation || 'chop';

    return { ok: true, durationMs, animation: pTf.anim };
  }

  _computeDurationMs(nodeDef, skillLevel, loadout) {
    const toolBonus = loadout?.gatherBonuses?.[nodeDef.toolType] || 0;
    const levelBonus = (skillLevel - 1) * 0.04;
    const speedFactor = 1 + toolBonus + levelBonus;
    return Math.max(650, Math.round(nodeDef.gatherDurationMs / speedFactor));
  }

  update(now = Date.now()) {
    // 1. Respawn depleted resource nodes
    for (const nid of this.ecs.query(['ResourceNode'])) {
      const node = this.ecs.getComponent(nid, 'ResourceNode');
      if (node.charges <= 0 && node.respawnAt > 0 && now >= node.respawnAt) {
        node.charges = node.maxCharges;
        node.respawnAt = 0;
      }
    }

    // 2. Advance active player gathering actions
    for (const pid of this.ecs.query(['Player', 'Transform', 'Inventory', 'Skills', 'Loadout', 'Equipment'])) {
      const player = this.ecs.getComponent(pid, 'Player');
      const gs = player.gatherState;
      if (!gs) continue;

      const pTf = this.ecs.getComponent(pid, 'Transform');
      const nTf = this.ecs.getComponent(gs.nodeEntityId, 'Transform');
      const node = this.ecs.getComponent(gs.nodeEntityId, 'ResourceNode');

      if (!nTf || !node || node.charges <= 0 || pTf.zoneId !== nTf.zoneId) {
        player.gatherState = null;
        if (pTf.anim !== 'run') pTf.anim = 'idle';
        continue;
      }

      if (distance2D(pTf.x, pTf.z, nTf.x, nTf.z) > 5.0) {
        player.gatherState = null;
        if (pTf.anim !== 'run') pTf.anim = 'idle';
        continue;
      }

      pTf.anim = gs.animation;

      if (now < gs.completeAt) continue;

      // Harvest 1 charge!
      const def = this.registry.nodes.get(node.nodeId);
      const inv = this.ecs.getComponent(pid, 'Inventory');
      const equip = this.ecs.getComponent(pid, 'Equipment');
      const skills = this.ecs.getComponent(pid, 'Skills');
      const loadout = this.ecs.getComponent(pid, 'Loadout');

      const awarded = [];
      let bagFull = false;
      for (const drop of def.loot || []) {
        if (Math.random() > (drop.chance ?? 1.0)) continue;
        const qty =
          drop.min === drop.max
            ? drop.min
            : drop.min + Math.floor(Math.random() * (drop.max - drop.min + 1));
        const res = addItemToContainer(inv.slots, drop.itemId, qty, this.registry);
        if (!res.ok) {
          bagFull = true;
          break;
        }
        const itemDef = this.registry.items.get(drop.itemId);
        awarded.push(`${qty}x ${itemDef?.name || drop.itemId}`);
      }

      if (bagFull && awarded.length === 0) {
        player.gatherState = null;
        pTf.anim = 'idle';
        this.notifyPlayer?.(pid, 'Inventory is full!', 'warn');
        continue;
      }

      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
      const xpRes = grantSkillXp(skills.xp, def.skill, def.xp);

      node.charges = Math.max(0, node.charges - 1);
      if (node.charges <= 0) {
        node.respawnAt = now + (def.respawnMs || 15000);
      }

      this.events.emit(GameEvents.NODE_HARVESTED, {
        playerId: pid,
        nodeEntityId: gs.nodeEntityId,
        skill: def.skill,
        xpGained: xpRes.gained,
        leveledUp: xpRes.leveledUp,
        newLevel: xpRes.newLevel,
        awarded,
      });

      if (xpRes.leveledUp) {
        this.notifyPlayer?.(
          pid,
          `Level Up! ${def.skill[0].toUpperCase() + def.skill.slice(1)} reached Lv.${xpRes.newLevel}!`,
          'levelup'
        );
      }

      this.syncPrivateState?.(pid);

      // Automatically chain next charge if charges remain
      if (node.charges > 0 && !bagFull) {
        const durationMs = this._computeDurationMs(def, xpRes.newLevel, loadout);
        player.gatherState = {
          ...gs,
          startedAt: now,
          completeAt: now + durationMs,
          durationMs,
        };
      } else {
        player.gatherState = null;
        pTf.anim = 'idle';
      }
    }
  }
}
