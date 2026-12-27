import {
  computeEncumbranceMultiplier,
  stepMovement,
} from '../../shared/rules/Formulas.js';

/**
 * Authoritative MovementSystem.
 * Processes client movement intents, enforces stun/slow/haste status modifiers,
 * active/passive encumbrance, static obstacle sliding, zone bounds, and records
 * `lastProcessedSeq` so the client can reconcile movement prediction cleanly.
 */
export class MovementSystem {
  constructor({ ecs, zoneManager }) {
    this.ecs = ecs;
    this.zoneManager = zoneManager;
  }

  enqueueInput(playerId, input) {
    const player = this.ecs.getComponent(playerId, 'Player');
    if (!player) return;
    if (player.inputQueue.length >= 24) {
      player.inputQueue.shift();
    }
    player.inputQueue.push({
      seq: Number(input.seq) || 0,
      dirX: Math.max(-1, Math.min(1, Number(input.dirX) || 0)),
      dirZ: Math.max(-1, Math.min(1, Number(input.dirZ) || 0)),
      yaw: Number.isFinite(Number(input.yaw)) ? Number(input.yaw) : 0,
      dt: Math.min(0.12, Math.max(0.01, Number(input.dt) || 0.05)),
    });
  }

  update(tickDt) {
    const entities = this.ecs.query(['Player', 'Transform', 'Loadout', 'Inventory', 'CombatState']);
    for (const pid of entities) {
      const player = this.ecs.getComponent(pid, 'Player');
      const tf = this.ecs.getComponent(pid, 'Transform');
      const loadout = this.ecs.getComponent(pid, 'Loadout');
      const inv = this.ecs.getComponent(pid, 'Inventory');
      const combat = this.ecs.getComponent(pid, 'CombatState');
      const zone = this.zoneManager.getZone(tf.zoneId);

      if (!combat.alive) {
        player.inputQueue.length = 0;
        tf.moving = false;
        tf.anim = 'downed';
        continue;
      }

      if (player.inputQueue.length === 0) {
        tf.moving = false;
        if (!player.gatherState && tf.anim === 'run') {
          tf.anim = 'idle';
        }
        continue;
      }

      const speed = this._computeEffectiveSpeed(loadout, inv, combat);

      // Cap total simulated dt per server tick to prevent speed-hack burst queues
      let dtBudget = tickDt * 1.65;
      let anyMoved = false;

      while (player.inputQueue.length > 0 && dtBudget > 0.001) {
        const cmd = player.inputQueue.shift();
        const stepDt = Math.min(cmd.dt, dtBudget);
        dtBudget -= stepDt;

        const stepped = stepMovement({
          x: tf.x,
          z: tf.z,
          dirX: cmd.dirX,
          dirZ: cmd.dirZ,
          speed,
          dt: stepDt,
          zone,
          entityRadius: loadout.isMounted ? 0.8 : 0.55,
        });

        tf.x = stepped.x;
        tf.z = stepped.z;
        tf.yaw = cmd.yaw;
        if (stepped.moving) anyMoved = true;
        if (cmd.seq > player.lastProcessedSeq) {
          player.lastProcessedSeq = cmd.seq;
        }
      }

      tf.moving = anyMoved;
      if (anyMoved) {
        // Intentional movement interrupts gathering
        if (player.gatherState) {
          player.gatherState = null;
        }
        tf.anim = 'run';
      } else if (!player.gatherState && tf.anim === 'run') {
        tf.anim = 'idle';
      }
    }
  }

  _computeEffectiveSpeed(loadout, inv, combat) {
    let statusMult = 1.0;
    for (const st of combat.statuses || []) {
      if (st.kind === 'stun') return 0;
      if (st.kind === 'slow' && st.speedMult) statusMult *= st.speedMult;
      if (st.kind === 'haste' && st.speedMult) statusMult *= st.speedMult;
    }
    const encMult = computeEncumbranceMultiplier(
      inv.currentWeight || 0,
      loadout.effectiveCarryCapacity || 50
    );
    return loadout.moveSpeed * statusMult * encMult;
  }
}
