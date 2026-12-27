import { distance2D, stepMovement } from '../../shared/rules/Formulas.js';

/**
 * Authoritative Mob & Raid Boss AI System.
 * Handles aggro detection, obstacle-aware chase, melee/ranged strikes,
 * periodic Raid Boss ground-AoE telegraph slams, and leash resets.
 */
export class AISystem {
  constructor({ ecs, registry, zoneManager, combatSystem }) {
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.combatSystem = combatSystem;
  }

  update(dt, now = Date.now()) {
    const playersByZone = new Map();
    for (const pid of this.ecs.query(['Player', 'Transform', 'CombatState'])) {
      const c = this.ecs.getComponent(pid, 'CombatState');
      if (!c.alive) continue;
      const tf = this.ecs.getComponent(pid, 'Transform');
      let arr = playersByZone.get(tf.zoneId);
      if (!arr) {
        arr = [];
        playersByZone.set(tf.zoneId, arr);
      }
      arr.push({ id: pid, tf });
    }

    for (const mid of this.ecs.query(['Mob', 'Transform', 'CombatState'])) {
      const mob = this.ecs.getComponent(mid, 'Mob');
      const tf = this.ecs.getComponent(mid, 'Transform');
      const combat = this.ecs.getComponent(mid, 'CombatState');
      if (!combat.alive || mob.isDummy) continue;

      // Stun check
      if ((combat.statuses || []).some((s) => s.kind === 'stun')) {
        tf.moving = false;
        continue;
      }

      const def = this.registry.mobs.get(mob.mobId);
      if (!def) continue;

      const zone = this.zoneManager.getZone(tf.zoneId);
      const zonePlayers = playersByZone.get(tf.zoneId) || [];

      // Validate current target
      if (mob.targetId) {
        const tTf = this.ecs.getComponent(mob.targetId, 'Transform');
        const tCombat = this.ecs.getComponent(mob.targetId, 'CombatState');
        const leashDist = distance2D(tf.x, tf.z, mob.homeX, mob.homeZ);
        if (
          !tTf ||
          !tCombat?.alive ||
          tTf.zoneId !== tf.zoneId ||
          leashDist > (def.leashRange || 18)
        ) {
          mob.targetId = null;
          mob.state = 'return';
        }
      }

      // Scan for aggro when idle
      if (!mob.targetId && mob.state !== 'return' && def.aggroRange > 0) {
        let bestPid = null;
        let bestDist = def.aggroRange;
        for (const p of zonePlayers) {
          const d = distance2D(tf.x, tf.z, p.tf.x, p.tf.z);
          if (d <= bestDist) {
            bestDist = d;
            bestPid = p.id;
          }
        }
        if (bestPid) {
          mob.targetId = bestPid;
          mob.state = 'chase';
          if (def.telegraphCooldownMs && !mob.nextTelegraphAt) {
            mob.nextTelegraphAt = now + 2200;
          }
        }
      }

      // Return to leash origin
      if (mob.state === 'return') {
        const homeDist = distance2D(tf.x, tf.z, mob.homeX, mob.homeZ);
        if (homeDist <= 0.45) {
          tf.x = mob.homeX;
          tf.z = mob.homeZ;
          tf.moving = false;
          tf.anim = 'idle';
          mob.state = 'idle';
          combat.hp = combat.maxHp;
        } else {
          const dx = (mob.homeX - tf.x) / homeDist;
          const dz = (mob.homeZ - tf.z) / homeDist;
          const stepped = stepMovement({
            x: tf.x,
            z: tf.z,
            dirX: dx,
            dirZ: dz,
            speed: (def.moveSpeed || 4.5) * 1.25,
            dt,
            zone,
          });
          tf.x = stepped.x;
          tf.z = stepped.z;
          tf.yaw = Math.atan2(dx, dz);
          tf.moving = true;
          tf.anim = 'run';
        }
        continue;
      }

      // Chase & Attack active target
      if (mob.targetId) {
        const tTf = this.ecs.getComponent(mob.targetId, 'Transform');
        const dist = distance2D(tf.x, tf.z, tTf.x, tTf.z);
        const dx = dist > 0.001 ? (tTf.x - tf.x) / dist : 0;
        const dz = dist > 0.001 ? (tTf.z - tf.z) / dist : 1;
        tf.yaw = Math.atan2(dx, dz);

        // Raid Boss / Champion periodic telegraphed Ground AoE Slam!
        if (def.telegraphCooldownMs && now >= (mob.nextTelegraphAt || 0) && dist <= 13) {
          mob.nextTelegraphAt = now + def.telegraphCooldownMs;
          const diffCfg =
            this.registry.gameplay?.party?.difficulties?.[mob.difficulty || 'normal'] ||
            this.registry.gameplay?.party?.difficulties?.normal;
          const mult = diffCfg?.telegraphMultiplier ?? (mob.difficulty === 'heroic' ? 1.45 : 1.0);
          this.combatSystem.spawnTelegraph({
            ownerId: mid,
            zoneId: tf.zoneId,
            x: tTf.x,
            z: tTf.z,
            radius: def.telegraphRadius || 4.2,
            delayMs: def.telegraphDelayMs || 1200,
            rawDamagePower: Math.round((def.telegraphPower || 65) * mult),
            color: '#ff3b30',
            now,
          });
          tf.anim = 'attack';
        }

        if (dist > (def.attackRange || 2.2)) {
          let slowMult = 1.0;
          for (const st of combat.statuses || []) {
            if (st.kind === 'slow' && st.speedMult) slowMult *= st.speedMult;
          }
          const stepped = stepMovement({
            x: tf.x,
            z: tf.z,
            dirX: dx,
            dirZ: dz,
            speed: (def.moveSpeed || 4.5) * slowMult,
            dt,
            zone,
          });
          tf.x = stepped.x;
          tf.z = stepped.z;
          tf.moving = true;
          tf.anim = 'run';
        } else {
          tf.moving = false;
          if (now >= (mob.nextAttackAt || 0)) {
            mob.nextAttackAt = now + (def.attackCooldownMs || 1600);
            tf.anim = 'attack';
            this.combatSystem.performMobAttack(mid, mob.targetId, null, now);
          } else if (tf.anim === 'run') {
            tf.anim = 'idle';
          }
        }
      }
    }
  }
}
