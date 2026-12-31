import { GameEvents, ServerMsg } from '../../shared/core/Protocol.js';
import { computeDamage, distance2D, stepDash } from '../../shared/rules/Formulas.js';
import {
  addItemToContainer,
  computeTotalWeight,
  grantSkillXp,
} from './InventoryHelper.js';

/**
 * Authoritative PvE / PvP / Raid CombatSystem.
 * - Reads live `zoneManager.getZoneRules(zoneId)` (`pvpMode`, `deathRule`, `ipSoftCap`)
 * - Simulates melee cones, collision-checked homing dashes, moving skillshot projectiles,
 *   delayed ground AoE telegraphs, DoT/HoT/CC status ticks, Purge, Cleanse, and LootBag drops.
 */
export class CombatSystem {
  constructor({
    ecs,
    registry,
    zoneManager,
    events,
    broadcastToZone,
    notifyPlayer,
    syncPrivateState,
    partySystem,
    guildSystem = null,
    lootSystem = null,
  }) {
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.events = events;
    this.broadcastToZone = broadcastToZone;
    this.notifyPlayer = notifyPlayer;
    this.syncPrivateState = syncPrivateState;
    this.partySystem = partySystem;
    this.guildSystem = guildSystem;
    this.lootSystem = lootSystem;
    /** @type {Array<any>} */
    this._telegraphs = [];
    this._nextTelegraphId = 1;
    this._lastRegenTick = Date.now();
  }

  isInCombat(entityId, now = Date.now()) {
    const combat = this.ecs.getComponent(entityId, 'CombatState');
    if (!combat?.alive || !combat.lastCombatAt) return false;
    const combatLockMs = this.registry.gameplay?.combat?.combatLockMs ?? 6000;
    return now - combat.lastCombatAt < combatLockMs;
  }

  canAttack(attackerId, defenderId) {
    if (!attackerId || !defenderId || attackerId === defenderId) return false;
    const aTf = this.ecs.getComponent(attackerId, 'Transform');
    const dTf = this.ecs.getComponent(defenderId, 'Transform');
    const aCombat = this.ecs.getComponent(attackerId, 'CombatState');
    const dCombat = this.ecs.getComponent(defenderId, 'CombatState');
    if (!aTf || !dTf || !aCombat?.alive || !dCombat?.alive) return false;
    if (aTf.zoneId !== dTf.zoneId) return false;

    const aIsPlayer = this.ecs.hasComponents(attackerId, ['Player']);
    const dIsPlayer = this.ecs.hasComponents(defenderId, ['Player']);
    const aIsMob = this.ecs.hasComponents(attackerId, ['Mob']);
    const dIsMob = this.ecs.hasComponents(defenderId, ['Mob']);

    // Mob <-> Player is always valid PvE unless the player is currently stealthed
    if (aIsMob && dIsPlayer) {
      if ((dCombat.statuses || []).some((s) => s.kind === 'stealth')) return false;
      return true;
    }
    if (aIsPlayer && dIsMob) return true;

    // Player <-> Player obeys live composable zoneRules.pvpMode, party, and guild siege alliance
    if (aIsPlayer && dIsPlayer) {
      if (this.partySystem?.areInSameParty(attackerId, defenderId)) return false;
      const rules = this.zoneManager.getZoneRules(aTf.zoneId);
      const mode = rules.pvpMode || 'safe';
      if (
        mode === 'siege' &&
        this.registry.gameplay?.guild?.siegeFriendlyFire === false &&
        this.guildSystem?.areInSameGuild(attackerId, defenderId)
      ) {
        return false;
      }
      if (mode === 'arena' || mode === 'open' || mode === 'siege') return true;
      if (mode === 'flagged') {
        const pA = this.ecs.getComponent(attackerId, 'Player');
        const pB = this.ecs.getComponent(defenderId, 'Player');
        return Boolean(pA?.pvpFlagged && pB?.pvpFlagged);
      }
      return false;
    }

    return false;
  }

  useSkill(playerId, { skillId, targetId = null, aimX = null, aimZ = null } = {}) {
    const player = this.ecs.getComponent(playerId, 'Player');
    const tf = this.ecs.getComponent(playerId, 'Transform');
    const loadout = this.ecs.getComponent(playerId, 'Loadout');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    const mountState = this.ecs.getComponent(playerId, 'MountState');
    if (!player || !tf || !loadout || !combat?.alive) {
      return { ok: false, reason: 'Cannot cast right now' };
    }

    if (!loadout.hotbar.includes(skillId)) {
      return { ok: false, reason: 'Skill is not equipped on your active gear' };
    }

    if ((combat.statuses || []).some((s) => s.kind === 'stun')) {
      return { ok: false, reason: 'Stunned!' };
    }

    const skill = this.registry.skills.get(skillId);
    if (!skill) return { ok: false, reason: 'Unknown skill' };

    const now = Date.now();
    const readyAt = combat.cooldowns[skill.id] || 0;
    if (readyAt > now) {
      return { ok: false, reason: 'Skill on cooldown' };
    }

    const energyCost = skill.energyCost || 0;
    if (combat.energy < energyCost) {
      return { ok: false, reason: 'Not enough Energy' };
    }

    // Auto-dismount when casting combat abilities
    if (mountState?.mounted) {
      mountState.mounted = false;
      this.events.emit(GameEvents.PLAYER_ZONE_CHANGED, { playerId });
    }
    if (player.gatherState) {
      player.gatherState = null;
    }

    // Resolve target or aim coordinates
    let resolvedTargetId = targetId;
    if (skill.delivery === 'homing') {
      if (!resolvedTargetId || !this.canAttack(playerId, resolvedTargetId)) {
        resolvedTargetId = this._findNearestValidEnemy(playerId, skill.range);
      }
      if (!resolvedTargetId) {
        return { ok: false, reason: 'No valid enemy target in range' };
      }
      const tTf = this.ecs.getComponent(resolvedTargetId, 'Transform');
      if (distance2D(tf.x, tf.z, tTf.x, tTf.z) > skill.range + 0.8) {
        return { ok: false, reason: 'Target is out of range' };
      }
      tf.yaw = Math.atan2(tTf.x - tf.x, tTf.z - tf.z);
    }

    let destX = Number.isFinite(Number(aimX)) ? Number(aimX) : null;
    let destZ = Number.isFinite(Number(aimZ)) ? Number(aimZ) : null;
    if ((destX === null || destZ === null) && resolvedTargetId) {
      const tTf = this.ecs.getComponent(resolvedTargetId, 'Transform');
      if (tTf && tTf.zoneId === tf.zoneId) {
        destX = tTf.x;
        destZ = tTf.z;
      }
    }
    if (destX === null || destZ === null) {
      const dist = Math.max(2, (skill.range || 6) * 0.7);
      destX = tf.x + Math.sin(tf.yaw) * dist;
      destZ = tf.z + Math.cos(tf.yaw) * dist;
    }

    // Spend energy & start cooldown
    combat.energy = Math.max(0, combat.energy - energyCost);
    combat.cooldowns[skill.id] = now + skill.cooldownMs;
    tf.anim = 'attack';

    if (skill.delivery === 'self_buff') {
      this._applyEffects(playerId, playerId, skill, now);
      this._emitCombatEvent(tf.zoneId, {
        kind: 'cast',
        sourceId: playerId,
        targetId: playerId,
        skillId: skill.id,
        color: skill.color,
      });
    } else if (skill.delivery === 'cleanse_aoe') {
      const allies = this._findFriendlyTargetsInRadius(playerId, tf.x, tf.z, skill.aoeRadius || 4.5);
      for (const allyId of allies) {
        this._applyEffects(playerId, allyId, skill, now);
      }
      this._emitCombatEvent(tf.zoneId, {
        kind: 'aoe_burst',
        sourceId: playerId,
        x: tf.x,
        z: tf.z,
        radius: skill.aoeRadius || 4.5,
        skillId: skill.id,
        color: skill.color,
      });
    } else if (skill.delivery === 'melee_arc') {
      if (Number.isFinite(destX) && Number.isFinite(destZ) && distance2D(tf.x, tf.z, destX, destZ) > 0.2) {
        tf.yaw = Math.atan2(destX - tf.x, destZ - tf.z);
      }
      const victims = this._findEnemiesInCone(
        playerId,
        tf.x,
        tf.z,
        tf.yaw,
        skill.range || 3.0,
        skill.arcAngleDeg || 120
      );
      for (const vid of victims) {
        this._applyEffects(playerId, vid, skill, now);
      }
      this._emitCombatEvent(tf.zoneId, {
        kind: 'melee_arc',
        sourceId: playerId,
        x: tf.x,
        z: tf.z,
        yaw: tf.yaw,
        range: skill.range || 3.0,
        skillId: skill.id,
        color: skill.color,
      });
    } else if (skill.delivery === 'homing') {
      const tTf = this.ecs.getComponent(resolvedTargetId, 'Transform');
      let dashBlocked = false;
      if (skill.dashToTarget && tTf) {
        const zone = this.zoneManager.getZone(tf.zoneId);
        const combatCfg = this.registry.gameplay?.combat || {};
        const dashed = stepDash({
          x: tf.x,
          z: tf.z,
          targetX: tTf.x,
          targetZ: tTf.z,
          stopOffset: combatCfg.dashStopOffset ?? 1.25,
          substepDist: combatCfg.dashSubstepDist ?? 0.4,
          entityRadius: 0.55,
          zone,
        });
        tf.x = Number(dashed.x.toFixed(3));
        tf.z = Number(dashed.z.toFixed(3));

        const targetMob = this.ecs.getComponent(resolvedTargetId, 'Mob');
        const reach = (combatCfg.dashHitGraceRange ?? 2.6) + (targetMob?.isBoss ? 1.2 : 0);
        if (distance2D(tf.x, tf.z, tTf.x, tTf.z) > reach) {
          dashBlocked = true;
        }
      }
      if (dashBlocked) {
        this._emitCombatEvent(tf.zoneId, {
          kind: 'text',
          targetId: playerId,
          label: 'BLOCKED!',
          color: '#f0b95b',
        });
      } else {
        this._applyEffects(playerId, resolvedTargetId, skill, now);
        this._emitCombatEvent(tf.zoneId, {
          kind: 'homing',
          sourceId: playerId,
          targetId: resolvedTargetId,
          skillId: skill.id,
          color: skill.color,
        });
      }
    } else if (skill.delivery === 'skillshot') {
      let dx = destX - tf.x;
      let dz = destZ - tf.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.01) {
        dx = Math.sin(tf.yaw);
        dz = Math.cos(tf.yaw);
      } else {
        dx /= len;
        dz /= len;
      }
      tf.yaw = Math.atan2(dx, dz);
      this._spawnProjectile({
        ownerId: playerId,
        zoneId: tf.zoneId,
        x: tf.x + dx * 0.7,
        z: tf.z + dz * 0.7,
        dirX: dx,
        dirZ: dz,
        speed: skill.projectileSpeed || 15,
        radius: skill.projectileRadius || 0.75,
        range: skill.range || 16,
        skill,
        now,
      });
    } else if (skill.delivery === 'ground_aoe') {
      let cx = skill.selfCentered ? tf.x : destX;
      let cz = skill.selfCentered ? tf.z : destZ;
      if (!skill.selfCentered) {
        const dx = cx - tf.x;
        const dz = cz - tf.z;
        const dist = Math.hypot(dx, dz);
        const maxR = skill.range || 15;
        if (dist > maxR && dist > 0.001) {
          cx = tf.x + (dx / dist) * maxR;
          cz = tf.z + (dz / dist) * maxR;
        }
        if (dist > 0.1) tf.yaw = Math.atan2(dx, dz);
      }
      this.spawnTelegraph({
        ownerId: playerId,
        zoneId: tf.zoneId,
        x: cx,
        z: cz,
        radius: skill.aoeRadius || 3.5,
        delayMs: skill.castDelayMs || 800,
        skill,
        color: skill.color || '#ff5722',
        now,
      });
    }

    this.syncPrivateState?.(playerId);
    return { ok: true, skillId: skill.id, cooldownUntil: combat.cooldowns[skill.id] };
  }

  _spawnProjectile({ ownerId, zoneId, x, z, dirX, dirZ, speed, radius, range, skill, now }) {
    const pid = this.ecs.createEntity('proj');
    const durationMs = Math.round((range / Math.max(1, speed)) * 1000);
    this.ecs.addComponent(pid, 'Transform', {
      zoneId,
      x,
      z,
      yaw: Math.atan2(dirX, dirZ),
    });
    this.ecs.addComponent(pid, 'Projectile', {
      ownerId,
      skillId: skill.id,
      vx: dirX * speed,
      vz: dirZ * speed,
      radius,
      color: skill.color || '#ff8533',
      expiresAt: now + durationMs,
    });
  }

  /**
   * Spawn a delayed ground AoE telegraph (used by both player spells and Raid Boss slams!).
   */
  spawnTelegraph({
    ownerId,
    zoneId,
    x,
    z,
    radius = 3.5,
    delayMs = 900,
    skill = null,
    rawDamagePower = null,
    color = '#ff5722',
    now = Date.now(),
  }) {
    const id = `tg_${this._nextTelegraphId++}`;
    this._telegraphs.push({
      id,
      ownerId,
      zoneId,
      x: Number(x.toFixed(2)),
      z: Number(z.toFixed(2)),
      radius,
      createdAt: now,
      detonateAt: now + delayMs,
      delayMs,
      skill,
      rawDamagePower,
      color,
    });
    this.broadcastToZone?.(zoneId, ServerMsg.TELEGRAPH_EVENT, {
      id,
      x: Number(x.toFixed(2)),
      z: Number(z.toFixed(2)),
      radius,
      delayMs,
      color,
      isHostile: !this.ecs.hasComponents(ownerId, ['Player']),
    });
    return id;
  }

  /**
   * Direct attack helper used by Mob AI.
   */
  performMobAttack(mobId, targetId, rawPower = null, now = Date.now()) {
    if (!this.canAttack(mobId, targetId)) return;
    const mCombat = this.ecs.getComponent(mobId, 'CombatState');
    const tCombat = this.ecs.getComponent(targetId, 'CombatState');
    const mTf = this.ecs.getComponent(mobId, 'Transform');
    if (!mCombat || !tCombat || !mTf) return;

    const dmg = computeDamage({
      basePower: rawPower ?? mCombat.attackPower,
      skillPower: 0,
      damageScale: 1.0,
      attackerIp: mCombat.effectiveIp || 650,
      defenderArmor: this._getEffectiveArmor(tCombat),
      isPvP: false,
    });

    this._dealDamage(mobId, targetId, dmg, 'mob_attack', now);
  }

  update(dt, now = Date.now()) {
    // 1. Advance server-simulated skillshot projectiles
    for (const projId of this.ecs.query(['Projectile', 'Transform'])) {
      const proj = this.ecs.getComponent(projId, 'Projectile');
      const tf = this.ecs.getComponent(projId, 'Transform');
      if (now >= proj.expiresAt || !this.ecs.hasEntity(proj.ownerId)) {
        this.ecs.destroyEntity(projId);
        continue;
      }

      tf.x = Number((tf.x + proj.vx * dt).toFixed(4));
      tf.z = Number((tf.z + proj.vz * dt).toFixed(4));

      // Obstacle collision check
      const zone = this.zoneManager.getZone(tf.zoneId);
      let blocked = false;
      for (const obs of zone?.obstacles || []) {
        if (distance2D(tf.x, tf.z, obs.x, obs.z) <= obs.radius + proj.radius * 0.4) {
          blocked = true;
          break;
        }
      }
      if (blocked) {
        this.ecs.destroyEntity(projId);
        continue;
      }

      // Entity hit check
      const hitId = this._findFirstHitEnemy(proj.ownerId, tf.zoneId, tf.x, tf.z, proj.radius);
      if (hitId) {
        const skill = this.registry.skills.get(proj.skillId);
        if (skill) {
          this._applyEffects(proj.ownerId, hitId, skill, now);
        }
        this.ecs.destroyEntity(projId);
      }
    }

    // 2. Detonate ready Ground AoE Telegraphs
    for (let i = this._telegraphs.length - 1; i >= 0; i--) {
      const tg = this._telegraphs[i];
      if (now < tg.detonateAt) continue;
      this._telegraphs.splice(i, 1);

      if (!this.ecs.hasEntity(tg.ownerId)) continue;
      const oCombat = this.ecs.getComponent(tg.ownerId, 'CombatState');
      if (!oCombat?.alive) continue;

      const candidates = this.ecs.query(['Transform', 'CombatState']);
      for (const cid of candidates) {
        if (!this.canAttack(tg.ownerId, cid)) continue;
        const cTf = this.ecs.getComponent(cid, 'Transform');
        if (cTf.zoneId !== tg.zoneId) continue;
        if (distance2D(tg.x, tg.z, cTf.x, cTf.z) <= tg.radius + 0.55) {
          if (tg.skill) {
            this._applyEffects(tg.ownerId, cid, tg.skill, now);
          } else if (tg.rawDamagePower) {
            this.performMobAttack(tg.ownerId, cid, tg.rawDamagePower, now);
          }
        }
      }

      this._emitCombatEvent(tg.zoneId, {
        kind: 'aoe_burst',
        sourceId: tg.ownerId,
        x: tg.x,
        z: tg.z,
        radius: tg.radius,
        color: tg.color,
      });
    }

    // 3. Tick DoT / HoT / CC Status Effects & Respawns
    for (const eid of this.ecs.query(['CombatState', 'Transform'])) {
      const combat = this.ecs.getComponent(eid, 'CombatState');
      const tf = this.ecs.getComponent(eid, 'Transform');

      if (!combat.alive) {
        if (combat.respawnAt > 0 && now >= combat.respawnAt) {
          this._respawnEntity(eid);
        }
        continue;
      }

      if (combat.statuses?.length) {
        for (let i = combat.statuses.length - 1; i >= 0; i--) {
          const st = combat.statuses[i];
          if (st.tickIntervalMs && now >= st.nextTickAt) {
            st.nextTickAt += st.tickIntervalMs;
            if (st.kind === 'dot' && st.tickDamage) {
              this._dealDamage(st.sourceId || eid, eid, st.tickDamage, st.statusId, now, true);
              if (!combat.alive) break;
            } else if (st.kind === 'hot' && st.tickHeal) {
              this._healEntity(eid, st.tickHeal, st.statusId);
            }
          }
          if (now >= st.expiresAt) {
            combat.statuses.splice(i, 1);
          }
        }
      }
    }

    // 4. Natural HP & Energy regeneration every 1000ms
    if (now - this._lastRegenTick >= 1000) {
      this._lastRegenTick = now;
      const outOfCombatDelay = this.registry.gameplay?.combat?.outOfCombatRegenDelayMs ?? 5500;
      for (const pid of this.ecs.query(['Player', 'CombatState'])) {
        const combat = this.ecs.getComponent(pid, 'CombatState');
        if (!combat.alive) continue;
        const outOfCombat = now - (combat.lastCombatAt || 0) > outOfCombatDelay;
        const hpRegen = outOfCombat ? Math.ceil(combat.maxHp * 0.045) : 2;
        const enRegen = outOfCombat ? 10 : 5;
        combat.hp = Math.min(combat.maxHp, combat.hp + hpRegen);
        combat.energy = Math.min(combat.maxEnergy, combat.energy + enRegen);
      }
    }
  }

  _applyEffects(sourceId, targetId, skill, now) {
    const sCombat = this.ecs.getComponent(sourceId, 'CombatState');
    const tCombat = this.ecs.getComponent(targetId, 'CombatState');
    const tTf = this.ecs.getComponent(targetId, 'Transform');
    if (!sCombat || !tCombat || !tCombat.alive || !tTf) return;

    if (sourceId !== targetId && this.canAttack(sourceId, targetId)) {
      sCombat.lastCombatAt = now;
      tCombat.lastCombatAt = now;
      if ((sCombat.statuses || []).some((s) => s.kind === 'stealth')) {
        sCombat.statuses = sCombat.statuses.filter((s) => s.kind !== 'stealth');
      }
    }

    const isPvP =
      this.ecs.hasComponents(sourceId, ['Player']) &&
      this.ecs.hasComponents(targetId, ['Player']);

    for (const eff of skill.effects || []) {
      if (eff.type === 'damage') {
        let dmg = computeDamage({
          basePower: sCombat.attackPower,
          skillPower: eff.power || 0,
          damageScale: eff.damageScale ?? 1.0,
          attackerIp: sCombat.effectiveIp || 700,
          defenderArmor: this._getEffectiveArmor(tCombat),
          isPvP,
        });
        let isExecute = false;
        if (
          eff.executeThreshold &&
          tCombat.maxHp > 0 &&
          tCombat.hp / tCombat.maxHp <= eff.executeThreshold
        ) {
          dmg = Math.round(dmg * (eff.executeMult || 1.5));
          isExecute = true;
        }
        this._dealDamage(sourceId, targetId, dmg, skill.id, now, false, isExecute);
        if (!tCombat.alive) break;
      } else if (eff.type === 'heal') {
        const recipientId = eff.target === 'self' ? sourceId : targetId;
        this._healEntity(recipientId, eff.power || 25, skill.id);
      } else if (eff.type === 'energy') {
        const recipient = this.ecs.getComponent(sourceId, 'CombatState');
        if (recipient) {
          recipient.energy = Math.min(recipient.maxEnergy, recipient.energy + (eff.power || 25));
        }
      } else if (eff.type === 'status') {
        const recipientId = eff.target === 'self' ? sourceId : targetId;
        const rCombat = this.ecs.getComponent(recipientId, 'CombatState');
        if (!rCombat?.alive) continue;
        // Refresh existing status with same statusId
        rCombat.statuses = (rCombat.statuses || []).filter((s) => s.statusId !== eff.statusId);
        rCombat.statuses.push({
          statusId: eff.statusId,
          kind: eff.kind,
          sourceId,
          speedMult: eff.speedMult || 1,
          armorBonus: eff.armorBonus || 0,
          tickDamage: eff.tickDamage || 0,
          tickHeal: eff.tickHeal || 0,
          tickIntervalMs: eff.tickIntervalMs || 0,
          nextTickAt: eff.tickIntervalMs ? now + eff.tickIntervalMs : 0,
          expiresAt: now + (eff.durationMs || 3000),
          isPurgeable: Boolean(eff.isPurgeable),
          isCleanseable: Boolean(eff.isCleanseable),
        });
      } else if (eff.type === 'purge') {
        const before = (tCombat.statuses || []).length;
        tCombat.statuses = (tCombat.statuses || []).filter((s) => !s.isPurgeable);
        const removed = before - tCombat.statuses.length;
        if (removed > 0) {
          this._emitCombatEvent(tTf.zoneId, {
            kind: 'text',
            targetId,
            label: 'PURGED!',
            color: '#58c4c7',
          });
        }
      } else if (eff.type === 'cleanse') {
        const before = (tCombat.statuses || []).length;
        tCombat.statuses = (tCombat.statuses || []).filter((s) => !s.isCleanseable);
        const removed = before - tCombat.statuses.length;
        if (removed > 0) {
          this._emitCombatEvent(tTf.zoneId, {
            kind: 'text',
            targetId,
            label: 'CLEANSED!',
            color: '#e8c872',
          });
        }
      }
    }

    if (targetId !== sourceId && this.ecs.hasComponents(targetId, ['Player'])) {
      this.syncPrivateState?.(targetId);
    }
  }

  _dealDamage(sourceId, targetId, amount, label, now, isDot = false, isCrit = false) {
    const tCombat = this.ecs.getComponent(targetId, 'CombatState');
    const tTf = this.ecs.getComponent(targetId, 'Transform');
    if (!tCombat || !tCombat.alive || !tTf) return;

    if ((tCombat.statuses || []).some((s) => s.kind === 'stealth')) {
      tCombat.statuses = tCombat.statuses.filter((s) => s.kind !== 'stealth');
    }

    const mob = this.ecs.getComponent(targetId, 'Mob');
    if (mob?.isDummy) {
      // Training Automaton never dies; flashes damage numbers and resets when low
      tCombat.hp = Math.max(50, tCombat.hp - amount);
      if (tCombat.hp <= 60) tCombat.hp = tCombat.maxHp;
    } else {
      tCombat.hp = Math.max(0, tCombat.hp - amount);
    }

    tCombat.lastCombatAt = now;
    if (sourceId && sourceId !== targetId) {
      const sCombat = this.ecs.getComponent(sourceId, 'CombatState');
      if (sCombat) sCombat.lastCombatAt = now;
    }
    if (mob && !mob.isDummy && !mob.targetId && this.ecs.hasComponents(sourceId, ['Player'])) {
      mob.targetId = sourceId;
      mob.state = 'chase';
    }

    this._emitCombatEvent(tTf.zoneId, {
      kind: isDot ? 'dot' : 'damage',
      sourceId,
      targetId,
      amount,
      crit: isCrit,
      skillId: label,
    });

    if (tCombat.hp <= 0 && !mob?.isDummy) {
      this._handleEntityDeath(sourceId, targetId, now);
    }
  }

  _healEntity(targetId, amount, label) {
    const combat = this.ecs.getComponent(targetId, 'CombatState');
    const tf = this.ecs.getComponent(targetId, 'Transform');
    if (!combat?.alive || !tf) return;
    const actual = Math.min(combat.maxHp - combat.hp, amount);
    combat.hp = Math.min(combat.maxHp, combat.hp + amount);
    if (actual > 0) {
      this._emitCombatEvent(tf.zoneId, {
        kind: 'heal',
        targetId,
        amount: actual,
        skillId: label,
      });
    }
  }

  _handleEntityDeath(killerId, victimId, now) {
    const vCombat = this.ecs.getComponent(victimId, 'CombatState');
    const vTf = this.ecs.getComponent(victimId, 'Transform');
    vCombat.alive = false;
    vCombat.statuses = [];
    vCombat.lastCombatAt = 0;

    const combatCfg = this.registry.gameplay?.combat || {};
    const mob = this.ecs.getComponent(victimId, 'Mob');
    if (mob) {
      const def = this.registry.mobs.get(mob.mobId);
      vCombat.respawnAt = now + (def?.respawnMs || 15000);
      mob.targetId = null;
      mob.state = 'dead';

      // Distribute XP & Loot to killer (and nearby party allies!)
      if (this.ecs.hasComponents(killerId, ['Player'])) {
        const shareRadius = combatCfg.partyShareRadius ?? 26;
        const recipients = this.partySystem
          ? this.partySystem.getNearbyPartyMembers(killerId, vTf.zoneId, vTf.x, vTf.z, shareRadius)
          : [killerId];

        const diffCfg =
          this.registry.gameplay?.party?.difficulties?.[mob.difficulty || 'normal'] ||
          this.registry.gameplay?.party?.difficulties?.normal;
        const diffXpMult = diffCfg?.xpMultiplier ?? (mob.difficulty === 'heroic' ? 1.8 : 1.0);
        const diffLootMult = diffCfg?.lootQtyMultiplier ?? (mob.difficulty === 'heroic' ? 2 : 1);
        const shareFactor = recipients.length > 1 ? (combatCfg.partyXpShareFactor ?? 0.75) : 1.0;
        const xpEach = Math.max(5, Math.round((def.xp || 30) * diffXpMult * shareFactor));

        for (const pid of recipients) {
          const skills = this.ecs.getComponent(pid, 'Skills');
          const inv = this.ecs.getComponent(pid, 'Inventory');
          const equip = this.ecs.getComponent(pid, 'Equipment');
          if (!skills || !inv) continue;

          const xpRes = grantSkillXp(skills.xp, 'combat', xpEach);
          if (xpRes.leveledUp) {
            this.notifyPlayer?.(pid, `Combat reached Lv.${xpRes.newLevel}!`, 'levelup');
          }

          for (const drop of def.loot || []) {
            if (Math.random() > (drop.chance ?? 1.0)) continue;
            const baseQty =
              drop.min === drop.max
                ? drop.min
                : drop.min + Math.floor(Math.random() * (drop.max - drop.min + 1));
            const qty = Math.max(1, Math.round(baseQty * diffLootMult));
            if (drop.itemId === 'silver') {
              inv.silver = (inv.silver || 0) + qty;
            } else {
              addItemToContainer(inv.slots, drop.itemId, qty, this.registry);
            }
          }
          inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
          this.syncPrivateState?.(pid);
        }
      }
    } else if (this.ecs.hasComponents(victimId, ['Player'])) {
      const rules = this.zoneManager.getZoneRules(vTf.zoneId);
      vCombat.respawnAt = now + (combatCfg.playerRespawnMs ?? 3500);
      const pVictim = this.ecs.getComponent(victimId, 'Player');
      if (pVictim) pVictim.gatherState = null;

      if (this.ecs.hasComponents(killerId, ['Player'])) {
        const pKiller = this.ecs.getComponent(killerId, 'Player');
        if (pKiller) pKiller.pvpKills = (pKiller.pvpKills || 0) + 1;
        this.notifyPlayer?.(
          killerId,
          `Defeated ${pVictim?.name || 'rival'} in ${(rules.pvpMode || 'pvp').toUpperCase()} combat!`,
          'success'
        );
      }

      const dropRes = this.lootSystem?.handlePlayerDeath({
        killerId,
        victimId,
        zoneId: vTf.zoneId,
        deathRule: rules.deathRule,
        now,
      });

      if (dropRes?.bagId) {
        const itemQtyTotal = (dropRes.droppedItems || []).reduce((acc, it) => acc + it.qty, 0);
        this.notifyPlayer?.(
          victimId,
          `Knocked down (${rules.deathRule})! Dropped a Loot Bag (${dropRes.droppedSilver} Silver, ${itemQtyTotal} items). Respawning...`,
          'warn'
        );
        if (this.ecs.hasComponents(killerId, ['Player'])) {
          this.notifyPlayer?.(
            killerId,
            `${pVictim?.name || 'Rival'} dropped a Loot Bag — interact to claim your spoils!`,
            'info'
          );
        }
      } else {
        this.notifyPlayer?.(
          victimId,
          'Knocked down! Your gear is safe — respawning shortly...',
          'info'
        );
      }
      this.syncPrivateState?.(victimId);
    }

    this.events.emit(GameEvents.ENTITY_DIED, { killerId, victimId, zoneId: vTf.zoneId });
  }

  _respawnEntity(entityId) {
    const combat = this.ecs.getComponent(entityId, 'CombatState');
    const tf = this.ecs.getComponent(entityId, 'Transform');
    if (!combat || !tf) return;

    combat.alive = true;
    combat.respawnAt = 0;
    combat.lastCombatAt = 0;
    combat.statuses = [];
    combat.hp = combat.maxHp;
    combat.energy = combat.maxEnergy;

    const mob = this.ecs.getComponent(entityId, 'Mob');
    if (mob) {
      tf.x = mob.homeX;
      tf.z = mob.homeZ;
      mob.state = 'idle';
      mob.targetId = null;
      return;
    }

    const zone = this.zoneManager.getZone(tf.zoneId);
    if (zone?.spawnPoint) {
      tf.x = zone.spawnPoint.x + (Math.random() - 0.5) * 2;
      tf.z = zone.spawnPoint.z + (Math.random() - 0.5) * 2;
    }
    tf.anim = 'idle';
    this.syncPrivateState?.(entityId);
  }

  _getEffectiveArmor(combat) {
    let bonus = 0;
    for (const st of combat.statuses || []) {
      if (st.armorBonus) bonus += st.armorBonus;
    }
    return (combat.armor || 0) + bonus;
  }

  _findNearestValidEnemy(playerId, maxRange) {
    const pTf = this.ecs.getComponent(playerId, 'Transform');
    let bestId = null;
    let bestDist = maxRange + 0.8;
    for (const cid of this.ecs.query(['Transform', 'CombatState'])) {
      if (!this.canAttack(playerId, cid)) continue;
      const cTf = this.ecs.getComponent(cid, 'Transform');
      const d = distance2D(pTf.x, pTf.z, cTf.x, cTf.z);
      if (d <= bestDist) {
        bestDist = d;
        bestId = cid;
      }
    }
    return bestId;
  }

  _findEnemiesInCone(playerId, x, z, yaw, range, arcAngleDeg) {
    const halfCos = Math.cos(((arcAngleDeg || 120) * 0.5 * Math.PI) / 180);
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const hits = [];

    for (const cid of this.ecs.query(['Transform', 'CombatState'])) {
      if (!this.canAttack(playerId, cid)) continue;
      const cTf = this.ecs.getComponent(cid, 'Transform');
      const dx = cTf.x - x;
      const dz = cTf.z - z;
      const dist = Math.hypot(dx, dz);
      if (dist > range + 0.65) continue;
      if (dist < 0.5) {
        hits.push(cid);
        continue;
      }
      const dot = (dx / dist) * fx + (dz / dist) * fz;
      if (dot >= halfCos) hits.push(cid);
    }
    return hits;
  }

  _findFirstHitEnemy(ownerId, zoneId, x, z, radius) {
    for (const cid of this.ecs.query(['Transform', 'CombatState'])) {
      if (!this.canAttack(ownerId, cid)) continue;
      const cTf = this.ecs.getComponent(cid, 'Transform');
      if (cTf.zoneId !== zoneId) continue;
      const mob = this.ecs.getComponent(cid, 'Mob');
      const hitRadius = mob?.isBoss ? 1.35 : 0.75;
      if (distance2D(x, z, cTf.x, cTf.z) <= radius + hitRadius) {
        return cid;
      }
    }
    return null;
  }

  _findFriendlyTargetsInRadius(playerId, x, z, radius) {
    const pTf = this.ecs.getComponent(playerId, 'Transform');
    if (!this.partySystem) return [playerId];
    return this.partySystem.getNearbyPartyMembers(playerId, pTf.zoneId, x, z, radius);
  }

  _emitCombatEvent(zoneId, payload) {
    this.broadcastToZone?.(zoneId, ServerMsg.COMBAT_EVENT, payload);
  }
}
