import * as THREE from 'three';
import {
  computeEncumbranceMultiplier,
  distance2D,
  stepMovement,
} from 'shared/rules/Formulas.js';

function shortestAngleDiff(from, to) {
  let diff = ((to - from + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

/**
 * 3D Entity Renderer, Local Player Movement Predictor + Reconciler,
 * Remote Entity Snapshot Interpolator, Limb Animator, and Telegraph/VFX Visualizer.
 */
export class EntityRenderer {
  constructor({ scene, camera, assetManager, registry }) {
    this.scene = scene;
    this.camera = camera;
    this.assetManager = assetManager;
    this.registry = registry;

    this.entityRoot = new THREE.Group();
    this.vfxRoot = new THREE.Group();
    this.scene.add(this.entityRoot, this.vfxRoot);

    /** @type {Map<string, any>} entityId -> visual record */
    this.actors = new Map();
    this.localPlayerId = null;
    this.selectedTargetId = null;
    this.isFirstPerson = false;

    // Fixed-20Hz client-side movement prediction + smooth sub-tick interpolation
    this._fixedDt = 0.05;
    this._simAccum = 0;
    this._inputSeq = 0;
    this._pendingInputs = [];
    this._predictedPos = { x: 0, z: 0, yaw: 0, initialized: false };
    this._prevPredictedPos = { x: 0, z: 0, yaw: 0 };
    this._renderPos = { x: 0, z: 0, yaw: 0 };
    this._errOffset = { x: 0, z: 0 };
    this._wasSendingMove = false;
    this._wasMovingVisual = false;

    // Pre-allocated scratch projection vector & cached viewport dimensions (0 per-frame allocations)
    this._projVec = new THREE.Vector3();
    this._viewW = window.innerWidth || 1280;
    this._viewH = window.innerHeight || 720;

    // Target selection ground ring
    this.selectionRing = new THREE.Mesh(
      new THREE.RingGeometry(0.75, 0.95, 24),
      new THREE.MeshBasicMaterial({
        color: 0xf0b95b,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.88,
      })
    );
    this.selectionRing.rotation.x = -Math.PI / 2;
    this.selectionRing.position.y = 0.05;
    this.selectionRing.visible = false;
    this.vfxRoot.add(this.selectionRing);

    /** @type {Array<any>} */
    this._vfxItems = [];
    this._labelContainer = document.getElementById('world-labels');
  }

  setViewportSize(w, h) {
    this._viewW = Math.max(1, Number(w) || window.innerWidth || 1280);
    this._viewH = Math.max(1, Number(h) || window.innerHeight || 720);
  }

  setLocalPlayerId(id) {
    this.localPlayerId = id;
    this._predictedPos.initialized = false;
    this._simAccum = 0;
    this._errOffset.x = 0;
    this._errOffset.z = 0;
    this._pendingInputs.length = 0;
  }

  setFirstPersonMode(enabled) {
    this.isFirstPerson = enabled;
    const localRec = this.actors.get(this.localPlayerId);
    if (localRec?.rig) {
      for (const part of localRec.rig.firstPersonHiddenParts || []) {
        part.visible = !enabled;
      }
      if (localRec.labelEl) {
        localRec.labelEl.style.display = enabled ? 'none' : '';
        localRec._labelVisible = !enabled;
      }
    }
  }

  clearZoneEntities() {
    for (const rec of this.actors.values()) {
      this.entityRoot.remove(rec.root);
      rec.labelEl?.remove();
    }
    this.actors.clear();
    this._predictedPos.initialized = false;
    this._simAccum = 0;
    this._errOffset.x = 0;
    this._errOffset.z = 0;
    this._pendingInputs.length = 0;
    this.selectedTargetId = null;
    this.selectionRing.visible = false;
  }

  /**
   * Apply full zone keyframe SNAPSHOT and reconcile local prediction.
   */
  applyFullSnapshot(snapshot, zoneDef, privateState) {
    const present = new Set();
    for (const ent of snapshot.entities || []) {
      present.add(ent.id);
      this._upsertEntity(ent);
    }
    for (const [id, rec] of this.actors.entries()) {
      if (!present.has(id)) {
        this.entityRoot.remove(rec.root);
        rec.labelEl?.remove();
        this.actors.delete(id);
        if (this.selectedTargetId === id) this.selectedTargetId = null;
      }
    }
    this._reconcileLocalPrediction(snapshot.ackSeq || 0, zoneDef, privateState);
  }

  /**
   * Apply compact DELTA_SNAPSHOT (`changed[]`, `removed[]`, `ackSeq`).
   */
  applyDeltaSnapshot(delta, zoneDef, privateState) {
    for (const ent of delta.changed || []) {
      this._upsertEntity(ent);
    }
    for (const id of delta.removed || []) {
      const rec = this.actors.get(id);
      if (rec) {
        this.entityRoot.remove(rec.root);
        rec.labelEl?.remove();
        this.actors.delete(id);
        if (this.selectedTargetId === id) this.selectedTargetId = null;
      }
    }
    this._reconcileLocalPrediction(delta.ackSeq || 0, zoneDef, privateState);
  }

  /**
   * Step local prediction at fixed 20Hz (`dt = 0.05s`) matching the server simulation tick
   * 1-to-1, while maintaining smooth 60/120/144 FPS sub-tick visual interpolation.
   * Returns an array of sequenced input packets to send to the server (0..3 per frame).
   */
  predictLocalInput({ dirX, dirZ, dt, zoneDef, privateState }) {
    const localRec = this.actors.get(this.localPlayerId);
    if (!localRec || !privateState || localRec.data?.alive === false) return [];

    if (!this._predictedPos.initialized) {
      const sx = Number.isFinite(localRec.authX) ? localRec.authX : localRec.targetX;
      const sz = Number.isFinite(localRec.authZ) ? localRec.authZ : localRec.targetZ;
      const syaw = localRec.targetYaw || 0;
      this._predictedPos.x = sx;
      this._predictedPos.z = sz;
      this._predictedPos.yaw = syaw;
      this._prevPredictedPos.x = sx;
      this._prevPredictedPos.z = sz;
      this._prevPredictedPos.yaw = syaw;
      this._renderPos.x = sx;
      this._renderPos.z = sz;
      this._renderPos.yaw = syaw;
      this._errOffset.x = 0;
      this._errOffset.z = 0;
      this._simAccum = 0;
      this._predictedPos.initialized = true;
    }

    const moving = Math.hypot(dirX, dirZ) > 0.01;
    // Instant keydown responsiveness: fire the first 50ms fixed step immediately on movement start
    if (moving && !this._wasMovingVisual && this._simAccum < this._fixedDt) {
      this._simAccum = this._fixedDt;
    }
    this._wasMovingVisual = moving;

    this._simAccum = Math.min(this._fixedDt * 3, this._simAccum + dt);

    const cmds = [];
    const speed = this._computePredictedSpeed(privateState);
    const radius = privateState.mounted ? 0.8 : 0.55;

    while (this._simAccum >= this._fixedDt) {
      this._simAccum -= this._fixedDt;
      this._prevPredictedPos.x = this._predictedPos.x;
      this._prevPredictedPos.z = this._predictedPos.z;
      this._prevPredictedPos.yaw = this._predictedPos.yaw;

      const qDirX = moving ? Number(dirX.toFixed(3)) : 0;
      const qDirZ = moving ? Number(dirZ.toFixed(3)) : 0;
      const yaw = moving ? Math.atan2(qDirX, qDirZ) : this._predictedPos.yaw;
      const stepped = stepMovement({
        x: this._predictedPos.x,
        z: this._predictedPos.z,
        dirX: qDirX,
        dirZ: qDirZ,
        speed,
        dt: this._fixedDt,
        zone: zoneDef,
        entityRadius: radius,
      });

      this._predictedPos.x = stepped.x;
      this._predictedPos.z = stepped.z;
      this._predictedPos.yaw = yaw;

      if (moving || this._wasSendingMove) {
        this._wasSendingMove = moving;
        const seq = ++this._inputSeq;
        const cmd = {
          seq,
          dirX: qDirX,
          dirZ: qDirZ,
          yaw: Number(yaw.toFixed(3)),
          dt: this._fixedDt,
        };
        this._pendingInputs.push(cmd);
        if (this._pendingInputs.length > 64) this._pendingInputs.shift();
        cmds.push(cmd);
      }
    }

    // Smoothly decay visual reconciliation offset and compute sub-tick interpolated render position
    const errDecay = Math.exp(-12 * dt);
    this._errOffset.x *= errDecay;
    this._errOffset.z *= errDecay;
    if (Math.abs(this._errOffset.x) < 0.001) this._errOffset.x = 0;
    if (Math.abs(this._errOffset.z) < 0.001) this._errOffset.z = 0;

    const alpha = Math.max(0, Math.min(1, this._simAccum / this._fixedDt));
    this._renderPos.x =
      this._prevPredictedPos.x +
      (this._predictedPos.x - this._prevPredictedPos.x) * alpha +
      this._errOffset.x;
    this._renderPos.z =
      this._prevPredictedPos.z +
      (this._predictedPos.z - this._prevPredictedPos.z) * alpha +
      this._errOffset.z;
    const rotLerp = 1 - Math.exp(-18 * dt);
    const desiredYaw = moving ? Math.atan2(dirX, dirZ) : this._predictedPos.yaw;
    this._renderPos.yaw += shortestAngleDiff(this._renderPos.yaw, desiredYaw) * rotLerp;

    return cmds;
  }

  _reconcileLocalPrediction(ackSeq, zoneDef, privateState) {
    const localRec = this.actors.get(this.localPlayerId);
    if (!localRec) return;

    this._pendingInputs = this._pendingInputs.filter((cmd) => cmd.seq > ackSeq);

    if (!this._predictedPos.initialized || !privateState) {
      this._predictedPos.x = localRec.authX;
      this._predictedPos.z = localRec.authZ;
      this._predictedPos.yaw = localRec.targetYaw;
      this._prevPredictedPos.x = localRec.authX;
      this._prevPredictedPos.z = localRec.authZ;
      this._prevPredictedPos.yaw = localRec.targetYaw;
      this._renderPos.x = localRec.authX;
      this._renderPos.z = localRec.authZ;
      this._renderPos.yaw = localRec.targetYaw;
      this._errOffset.x = 0;
      this._errOffset.z = 0;
      this._predictedPos.initialized = true;
      return;
    }

    const speed = this._computePredictedSpeed(privateState);
    const radius = privateState.mounted ? 0.8 : 0.55;
    let rx = localRec.authX;
    let rz = localRec.authZ;

    for (const cmd of this._pendingInputs) {
      const stepped = stepMovement({
        x: rx,
        z: rz,
        dirX: cmd.dirX,
        dirZ: cmd.dirZ,
        speed,
        dt: cmd.dt,
        zone: zoneDef,
        entityRadius: radius,
      });
      rx = stepped.x;
      rz = stepped.z;
    }

    const err = distance2D(this._predictedPos.x, this._predictedPos.z, rx, rz);
    if (err > 4.0) {
      // Teleport / zone transition / respawn -> snap cleanly
      this._predictedPos.x = rx;
      this._predictedPos.z = rz;
      this._prevPredictedPos.x = rx;
      this._prevPredictedPos.z = rz;
      this._renderPos.x = rx;
      this._renderPos.z = rz;
      this._errOffset.x = 0;
      this._errOffset.z = 0;
    } else if (err > 0.06) {
      // Preserve visual continuity: shift simulation anchor to server truth and absorb delta into smooth _errOffset
      const dx = this._predictedPos.x - rx;
      const dz = this._predictedPos.z - rz;
      this._predictedPos.x = rx;
      this._predictedPos.z = rz;
      this._prevPredictedPos.x -= dx;
      this._prevPredictedPos.z -= dz;
      this._errOffset.x = Math.max(-2.5, Math.min(2.5, this._errOffset.x + dx));
      this._errOffset.z = Math.max(-2.5, Math.min(2.5, this._errOffset.z + dz));
    }
  }

  _computePredictedSpeed(privateState) {
    const loadout = privateState?.loadout;
    if (!loadout) return 6.2;
    let statusMult = 1.0;
    for (const st of privateState.statuses || []) {
      if (st.kind === 'stun') return 0;
      if (st.kind === 'slow') statusMult *= st.speedMult || 0.65;
      if (st.kind === 'haste') statusMult *= st.speedMult || 1.3;
    }
    const enc = computeEncumbranceMultiplier(
      privateState.inventory?.currentWeight || 0,
      loadout.effectiveCarryCapacity || 50
    );
    return loadout.moveSpeed * statusMult * enc;
  }

  _upsertEntity(ent) {
    let rec = this.actors.get(ent.id);
    if (!rec) {
      rec = this._createVisualRecord(ent);
      this.actors.set(ent.id, rec);
      this.entityRoot.add(rec.root);
    }

    rec.data = ent;
    rec.authX = ent.x;
    rec.authZ = ent.z;
    rec.targetX = ent.x;
    rec.targetZ = ent.z;
    rec.targetYaw = ent.yaw || 0;

    if (ent.kind === 'player' && rec.rig) {
      const appKey = JSON.stringify(ent.appearance || {});
      if (appKey !== rec.appearanceKey) {
        rec.appearanceKey = appKey;
        this.assetManager.applyAppearanceToRig(rec.rig, ent.appearance || {});
        if (ent.id === this.localPlayerId && this.isFirstPerson) {
          this.setFirstPersonMode(true);
        }
      }
    } else if (ent.kind === 'node' && rec.nodeParts) {
      const hasCharges = (ent.charges || 0) > 0;
      rec.nodeParts.activeGroup.visible = hasCharges;
      rec.nodeParts.depletedGroup.visible = !hasCharges;
    }

    this._updateLabelContent(rec, ent);
  }

  _createVisualRecord(ent) {
    let root;
    let rig = null;
    let mobParts = null;
    let nodeParts = null;

    if (ent.kind === 'player') {
      rig = this.assetManager.createHumanoidRig(ent.appearance || {});
      root = rig.root;
    } else if (ent.kind === 'mob') {
      mobParts = this.assetManager.createMobRig(ent);
      root = mobParts.root;
      rig = mobParts.rig || null;
    } else if (ent.kind === 'node') {
      nodeParts = this.assetManager.createNodeModel(ent);
      root = nodeParts.root;
    } else if (ent.kind === 'npc') {
      const npcBuilt = this.assetManager.createNpcRig(ent);
      root = npcBuilt.root;
      rig = npcBuilt.rig;
    } else if (ent.kind === 'lootbag') {
      root = this.assetManager.createLootBagModel(ent);
    } else if (ent.kind === 'projectile') {
      const mesh = new THREE.Mesh(
        new THREE.OctahedronGeometry(Math.max(0.22, (ent.radius || 0.6) * 0.42), 0),
        this.assetManager.mat(ent.color || '#ff8533', {
          roughness: 0.2,
          emissive: ent.color || '#ff8533',
        })
      );
      mesh.position.y = 1.05;
      root = new THREE.Group();
      root.add(mesh);
    } else {
      root = new THREE.Group();
    }

    root.position.set(ent.x, 0, ent.z);
    root.rotation.y = ent.yaw || 0;
    root.userData.entityId = ent.id;
    root.traverse((obj) => {
      obj.userData.entityId = ent.id;
    });

    let labelEl = null;
    if (ent.kind !== 'projectile' && this._labelContainer) {
      labelEl = document.createElement('div');
      labelEl.className = `world-nameplate kind-${ent.kind}`;
      this._labelContainer.appendChild(labelEl);
    }

    return {
      id: ent.id,
      kind: ent.kind,
      root,
      rig,
      mobParts,
      nodeParts,
      labelEl,
      data: ent,
      authX: ent.x,
      authZ: ent.z,
      targetX: ent.x,
      targetZ: ent.z,
      targetYaw: ent.yaw || 0,
      appearanceKey: ent.kind === 'player' ? JSON.stringify(ent.appearance || {}) : '',
      animPhase: Math.random() * 6.28,
      attackPulse: 0,
      hitFlash: 0,
      _labelSig: '',
      _labelVisible: true,
      _lastTransform: '',
    };
  }

  _updateLabelContent(rec, ent) {
    if (!rec.labelEl) return;
    if (ent.kind === 'player') {
      const isStealthed = (ent.statuses || []).includes('stealth');
      const isRemoteStealthed = isStealthed && ent.id !== this.localPlayerId;
      rec.root.visible = !isRemoteStealthed && !(ent.id === this.localPlayerId && this.isFirstPerson);
      if (isRemoteStealthed) {
        if (rec._labelSig !== '__hidden__') {
          rec._labelSig = '__hidden__';
          rec.labelEl.innerHTML = '';
        }
        return;
      }
      const pct = Math.max(0, Math.min(100, Math.round((ent.hp / Math.max(1, ent.maxHp)) * 100)));
      const sig = `p|${ent.name}|${ent.ip}|${pct}|${ent.pvpFlagged ? 1 : 0}|${ent.guildTag || ''}|${isStealthed ? 1 : 0}`;
      if (sig === rec._labelSig) return;
      rec._labelSig = sig;
      const flagBadge = ent.pvpFlagged ? '<span class="np-tag hostile">PVP</span>' : '';
      const guildBadge = ent.guildTag
        ? `<span class="np-tag guild">[${this._escape(ent.guildTag)}]</span>`
        : '';
      const stealthBadge = isStealthed ? '<span class="np-tag stealth">STEALTH</span>' : '';
      rec.labelEl.innerHTML = `
        <div class="np-title">${flagBadge}${guildBadge}${stealthBadge}${this._escape(ent.name)} <span class="np-ip">${ent.ip} IP</span></div>
        <div class="np-bar"><span style="width:${pct}%"></span></div>
      `;
    } else if (ent.kind === 'mob') {
      const pct = Math.max(0, Math.min(100, Math.round((ent.hp / Math.max(1, ent.maxHp)) * 100)));
      const sig = `m|${ent.name}|${ent.level}|${ent.isBoss ? 1 : 0}|${ent.difficulty || ''}|${pct}`;
      if (sig === rec._labelSig) return;
      rec._labelSig = sig;
      const bossTag = ent.isBoss
        ? `<span class="np-tag boss">RAID BOSS • ${(ent.difficulty || 'normal').toUpperCase()}</span>`
        : `<span class="np-lvl">Lv.${ent.level || 1}</span>`;
      rec.labelEl.innerHTML = `
        <div class="np-title">${bossTag} ${this._escape(ent.name)}</div>
        <div class="np-bar mob"><span style="width:${pct}%"></span></div>
      `;
    } else if (ent.kind === 'npc') {
      const sig = `n|${ent.name}|${ent.title || ent.role}`;
      if (sig === rec._labelSig) return;
      rec._labelSig = sig;
      rec.labelEl.innerHTML = `
        <div class="np-role">${this._escape(ent.title || ent.role)}</div>
        <div class="np-title npc">${this._escape(ent.name)}</div>
      `;
    } else if (ent.kind === 'lootbag') {
      const sig = `b|${ent.name}|${ent.silver || 0}|${ent.itemCount || 0}`;
      if (sig === rec._labelSig) return;
      rec._labelSig = sig;
      const meta = `${ent.silver || 0} Ag • ${ent.itemCount || 0} items`;
      rec.labelEl.innerHTML = `
        <div class="np-role">${this._escape(meta)}</div>
        <div class="np-title npc">${this._escape(ent.name || 'Loot Bag')}</div>
      `;
    } else if (ent.kind === 'node') {
      const sig = `r|${ent.name}|${ent.charges || 0}|${ent.maxCharges || 0}`;
      if (sig === rec._labelSig) return;
      rec._labelSig = sig;
      if ((ent.charges || 0) <= 0) {
        rec.labelEl.innerHTML = `<div class="np-role depleted">Regrowing...</div>`;
      } else {
        rec.labelEl.innerHTML = `
          <div class="np-title node">${this._escape(ent.name)} <span class="np-charges">${ent.charges}/${ent.maxCharges}</span></div>
        `;
      }
    }
  }

  /**
   * Spawn ground AoE telegraph warning ring (`TELEGRAPH_EVENT`).
   */
  spawnTelegraphRing({ x, z, radius, delayMs, color, isHostile }) {
    const group = new THREE.Group();
    group.position.set(x, 0.06, z);

    const ringColor = new THREE.Color(isHostile ? '#ff3b30' : color || '#ff8533');
    const border = new THREE.Mesh(
      new THREE.RingGeometry(Math.max(0.2, radius - 0.14), radius, 36),
      new THREE.MeshBasicMaterial({
        color: ringColor,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.9,
      })
    );
    border.rotation.x = -Math.PI / 2;

    const fill = new THREE.Mesh(
      new THREE.CircleGeometry(radius, 36),
      new THREE.MeshBasicMaterial({
        color: ringColor,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.25,
      })
    );
    fill.rotation.x = -Math.PI / 2;
    fill.scale.setScalar(0.05);

    group.add(border, fill);
    this.vfxRoot.add(group);
    this._vfxItems.push({
      kind: 'telegraph',
      group,
      fill,
      startedAt: performance.now(),
      durationMs: Math.max(250, delayMs || 850),
    });
  }

  /**
   * Spawn combat visual effects & floating damage/heal numbers (`COMBAT_EVENT`).
   */
  handleCombatEvent(ev) {
    if (ev.sourceId) {
      const src = this.actors.get(ev.sourceId);
      if (src) src.attackPulse = 0.34;
    }

    if (ev.kind === 'damage' || ev.kind === 'dot' || ev.kind === 'heal' || ev.kind === 'text') {
      const target = this.actors.get(ev.targetId);
      if (target) {
        if (ev.kind === 'damage') {
          target.hitFlash = 0.18;
        }
        const text =
          ev.kind === 'text'
            ? ev.label
            : ev.kind === 'heal'
            ? `+${ev.amount}`
            : ev.crit
            ? `CRIT -${ev.amount}!`
            : `-${ev.amount}`;
        const cls =
          ev.kind === 'heal'
            ? 'heal'
            : ev.kind === 'dot'
            ? 'dot'
            : ev.kind === 'text' || ev.crit
            ? 'special'
            : 'dmg';
        this.spawnFloatingText(target.root.position.x, target.root.position.z, text, cls);
      }
    }

    if (ev.kind === 'aoe_burst') {
      const burst = new THREE.Mesh(
        new THREE.CylinderGeometry(ev.radius || 3.2, ev.radius || 3.2, 0.45, 24, 1, true),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color(ev.color || '#ff6b35'),
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.72,
        })
      );
      burst.position.set(ev.x, 0.25, ev.z);
      this.vfxRoot.add(burst);
      this._vfxItems.push({
        kind: 'burst',
        group: burst,
        startedAt: performance.now(),
        durationMs: 380,
      });
    } else if (ev.kind === 'melee_arc') {
      const disc = new THREE.Mesh(
        new THREE.RingGeometry(0.7, ev.range || 3.0, 16, 1, -1.1, 2.2),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color(ev.color || '#f0b95b'),
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.75,
        })
      );
      disc.rotation.x = -Math.PI / 2;
      disc.rotation.z = -(ev.yaw || 0) + Math.PI / 2;
      disc.position.set(ev.x, 0.9, ev.z);
      this.vfxRoot.add(disc);
      this._vfxItems.push({
        kind: 'burst',
        group: disc,
        startedAt: performance.now(),
        durationMs: 240,
      });
    } else if (ev.kind === 'homing') {
      const src = this.actors.get(ev.sourceId);
      const dst = this.actors.get(ev.targetId);
      if (src && dst) {
        const bolt = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.22, 0),
          new THREE.MeshBasicMaterial({ color: new THREE.Color(ev.color || '#ef6b3a') })
        );
        bolt.position.set(src.root.position.x, 1.15, src.root.position.z);
        this.vfxRoot.add(bolt);
        this._vfxItems.push({
          kind: 'bolt',
          group: bolt,
          from: new THREE.Vector3(src.root.position.x, 1.15, src.root.position.z),
          to: new THREE.Vector3(dst.root.position.x, 1.1, dst.root.position.z),
          startedAt: performance.now(),
          durationMs: 210,
        });
      }
    }
  }

  spawnFloatingText(worldX, worldZ, text, tone = 'dmg') {
    if (!this._labelContainer) return;
    const el = document.createElement('div');
    el.className = `floating-combat-text ${tone}`;
    el.textContent = text;
    this._labelContainer.appendChild(el);
    this._vfxItems.push({
      kind: 'float_text',
      el,
      x: worldX + (Math.random() - 0.5) * 0.6,
      y: 2.0,
      z: worldZ,
      startedAt: performance.now(),
      durationMs: 950,
    });
  }

  /**
   * Raycast a 2D click in NDC coordinates against 3D entity meshes.
   */
  pickEntityAtNdc(ndcX, ndcY, raycaster) {
    raycaster.setFromCamera({ x: ndcX, y: ndcY }, this.camera);
    const hits = raycaster.intersectObjects(this.entityRoot.children, true);
    for (const h of hits) {
      const id = h.object?.userData?.entityId;
      if (id && id !== this.localPlayerId && this.actors.has(id)) {
        return this.actors.get(id).data;
      }
    }
    return null;
  }

  findNearestInteractable(maxDist = 5.2) {
    const localPos = this.getLocalPlayerPosition();
    let best = null;
    let bestD = maxDist;
    for (const rec of this.actors.values()) {
      if (rec.id === this.localPlayerId) continue;
      if (rec.kind !== 'node' && rec.kind !== 'npc' && rec.kind !== 'lootbag') continue;
      if (rec.kind === 'node' && (rec.data.charges || 0) <= 0) continue;
      const d = distance2D(localPos.x, localPos.z, rec.root.position.x, rec.root.position.z);
      if (d <= bestD) {
        bestD = d;
        best = rec.data;
      }
    }
    return best;
  }

  getLocalPlayerPosition() {
    if (this._predictedPos.initialized) {
      return { x: this._renderPos.x, z: this._renderPos.z };
    }
    const localRec = this.actors.get(this.localPlayerId);
    return localRec
      ? { x: localRec.root.position.x, z: localRec.root.position.z }
      : { x: 0, z: 0 };
  }

  update(dt) {
    const now = performance.now();
    const posLerp = 1 - Math.exp(-16 * dt);
    const rotLerp = 1 - Math.exp(-18 * dt);

    for (const rec of this.actors.values()) {
      const isLocal = rec.id === this.localPlayerId;
      const prevX = rec.root.position.x;
      const prevZ = rec.root.position.z;

      if (isLocal && this._predictedPos.initialized) {
        // Direct phase-locked placement onto sub-tick interpolated _renderPos (no competing double-lerp!)
        rec.root.position.x = this._renderPos.x;
        rec.root.position.z = this._renderPos.z;
        rec.root.rotation.y = this._renderPos.yaw;
      } else if (rec.kind === 'projectile') {
        rec.root.position.x += (rec.targetX - rec.root.position.x) * Math.min(1, posLerp * 1.8);
        rec.root.position.z += (rec.targetZ - rec.root.position.z) * Math.min(1, posLerp * 1.8);
        rec.root.rotation.y += dt * 9;
      } else {
        rec.root.position.x += (rec.targetX - rec.root.position.x) * posLerp;
        rec.root.position.z += (rec.targetZ - rec.root.position.z) * posLerp;
        rec.root.rotation.y += shortestAngleDiff(rec.root.rotation.y, rec.targetYaw) * rotLerp;
      }

      const velocity = Math.hypot(rec.root.position.x - prevX, rec.root.position.z - prevZ) / Math.max(0.001, dt);
      this._animateActor(rec, dt, velocity);
    }

    // Selection ring tracking
    const sel = this.selectedTargetId ? this.actors.get(this.selectedTargetId) : null;
    if (sel) {
      this.selectionRing.visible = true;
      this.selectionRing.position.x = sel.root.position.x;
      this.selectionRing.position.z = sel.root.position.z;
      const scale = sel.data?.isBoss ? 1.8 : 1.05;
      this.selectionRing.scale.setScalar(scale + Math.sin(now * 0.006) * 0.06);
    } else {
      this.selectionRing.visible = false;
    }

    // Update active 3D VFX & floating combat numbers
    for (let i = this._vfxItems.length - 1; i >= 0; i--) {
      const item = this._vfxItems[i];
      const t = Math.min(1, (now - item.startedAt) / item.durationMs);
      if (item.kind === 'telegraph') {
        item.fill.scale.setScalar(0.06 + 0.94 * t);
        item.fill.material.opacity = 0.18 + 0.35 * t;
      } else if (item.kind === 'burst') {
        item.group.scale.setScalar(0.85 + 0.3 * t);
        item.group.material.opacity = (1 - t) * 0.75;
      } else if (item.kind === 'bolt') {
        item.group.position.lerpVectors(item.from, item.to, t);
      } else if (item.kind === 'float_text') {
        item.y += dt * 1.35;
        item.opacity = 1 - t * t;
      }

      if (t >= 1) {
        if (item.group) this.vfxRoot.remove(item.group);
        if (item.el) item.el.remove();
        this._vfxItems.splice(i, 1);
      }
    }
  }

  /**
   * Project all 3D nameplates & floating combat text AFTER CameraController updates the camera
   * so DOM overlays stay locked to the exact same frame as the WebGL meshes with zero wobble.
   */
  projectLabels() {
    this.camera.updateMatrixWorld();
    const camX = this.camera.position.x;
    const camZ = this.camera.position.z;

    for (const rec of this.actors.values()) {
      this._projectLabel(rec, camX, camZ);
    }
    for (let i = 0; i < this._vfxItems.length; i++) {
      const item = this._vfxItems[i];
      if (item.kind === 'float_text' && item.el) {
        this._projectWorldPointToDom(item.x, item.y, item.z, item.el, item.opacity ?? 1, item);
      }
    }
  }

  _animateActor(rec, dt, velocity) {
    rec.animPhase += dt * (velocity > 0.35 ? 11.5 : 2.6);
    if (rec.attackPulse > 0) rec.attackPulse = Math.max(0, rec.attackPulse - dt);
    if (rec.hitFlash > 0) {
      rec.hitFlash = Math.max(0, rec.hitFlash - dt);
      const baseScale = rec.baseScale || (rec.mobParts ? rec.mobParts.root.scale.x : rec.data?.scale) || 1;
      if (!rec.baseScale) rec.baseScale = baseScale;
      const pulse = Math.sin((rec.hitFlash / 0.18) * Math.PI) * 0.12;
      const targetObj = rec.mobParts ? rec.mobParts.root : rec.rig?.root || rec.root;
      targetObj.scale.set(baseScale * (1 + pulse), baseScale * (1 - pulse * 0.7), baseScale * (1 + pulse));
    } else if (rec.baseScale) {
      const targetObj = rec.mobParts ? rec.mobParts.root : rec.rig?.root || rec.root;
      targetObj.scale.setScalar(rec.baseScale);
      rec.baseScale = null;
    }

    const anim = rec.data?.anim || 'idle';
    const isMoving =
      rec.id === this.localPlayerId
        ? velocity > 0.25 || this._wasMovingVisual
        : velocity > 0.3 || anim === 'run';

    // Quadruped mob animation (Meadow Boar)
    if (rec.mobParts?.kind === 'quadruped') {
      const amp = isMoving ? 0.55 : 0.04;
      const legs = rec.mobParts.legs;
      legs[0].rotation.x = Math.sin(rec.animPhase) * amp;
      legs[1].rotation.x = -Math.sin(rec.animPhase) * amp;
      legs[2].rotation.x = -Math.sin(rec.animPhase) * amp;
      legs[3].rotation.x = Math.sin(rec.animPhase) * amp;
      return;
    }

    if (rec.mobParts?.kind === 'dummy' && rec.attackPulse > 0) {
      rec.mobParts.root.rotation.z = Math.sin(rec.attackPulse * 35) * 0.16;
      return;
    }

    const rig = rec.rig;
    if (!rig) return;

    if (rec.data?.alive === false) {
      rig.pelvis.position.y = 0.35;
      rig.waist.rotation.x = 0.9;
      return;
    }
    rig.pelvis.position.y = 0.76;

    // Mounted animation: animate Ox/Steed 4 legs while rider sits in saddle!
    if (rig.mountRig) {
      const mAmp = isMoving ? 0.52 : 0.03;
      const mLegs = rig.mountRig.legs;
      mLegs[0].rotation.x = Math.sin(rec.animPhase) * mAmp;
      mLegs[1].rotation.x = -Math.sin(rec.animPhase) * mAmp;
      mLegs[2].rotation.x = -Math.sin(rec.animPhase) * mAmp;
      mLegs[3].rotation.x = Math.sin(rec.animPhase) * mAmp;
      rig.waist.rotation.x = isMoving ? 0.08 : 0;
      rig.leftShoulder.rotation.x = -0.35;
      rig.rightShoulder.rotation.x = -0.35;
      return;
    }

    if (rec.attackPulse > 0 || anim === 'attack') {
      const swing = Math.sin((1 - rec.attackPulse / 0.34) * Math.PI);
      rig.rightShoulder.rotation.x = -1.35 + swing * 2.1;
      rig.waist.rotation.y = -0.3 + swing * 0.6;
      return;
    }

    rig.waist.rotation.y = 0;

    if (anim === 'chop' || anim === 'mine') {
      const swing = Math.sin(rec.animPhase * 2.3);
      rig.rightShoulder.rotation.x = -1.1 + swing * 0.95;
      rig.waist.rotation.x = 0.15 + Math.max(0, swing) * 0.2;
      rig.leftShoulder.rotation.x = -0.3;
      return;
    }

    if (anim === 'fish') {
      rig.rightShoulder.rotation.x = -0.65 + Math.sin(rec.animPhase * 0.9) * 0.1;
      rig.waist.rotation.x = 0.05;
      return;
    }

    if (isMoving) {
      const stride = Math.sin(rec.animPhase);
      rig.leftHip.rotation.x = stride * 0.65;
      rig.rightHip.rotation.x = -stride * 0.65;
      rig.leftShoulder.rotation.x = -stride * 0.55;
      rig.rightShoulder.rotation.x = stride * 0.55;
      rig.waist.rotation.x = 0.08;
      rig.pelvis.position.y = 0.76 + Math.abs(Math.cos(rec.animPhase)) * 0.045;
    } else {
      const breath = Math.sin(rec.animPhase) * 0.04;
      rig.leftHip.rotation.x = 0;
      rig.rightHip.rotation.x = 0;
      rig.leftShoulder.rotation.x = breath;
      rig.rightShoulder.rotation.x = -breath;
      rig.waist.rotation.x = 0;
    }
  }

  _projectLabel(rec, camX, camZ) {
    if (!rec.labelEl) return;
    if ((rec.id === this.localPlayerId && this.isFirstPerson) || !rec.root.visible) {
      if (rec._labelVisible !== false) {
        rec.labelEl.style.display = 'none';
        rec._labelVisible = false;
      }
      return;
    }
    const dx = rec.root.position.x - camX;
    const dz = rec.root.position.z - camZ;
    if (dx * dx + dz * dz > 58 * 58) {
      if (rec._labelVisible !== false) {
        rec.labelEl.style.display = 'none';
        rec._labelVisible = false;
      }
      return;
    }
    const heightOffset =
      rec.data?.isBoss
        ? 3.7
        : rec.data?.mounted
        ? 2.85
        : rec.kind === 'lootbag'
        ? 1.35
        : rec.kind === 'node'
        ? 2.35
        : 2.15;
    this._projectWorldPointToDom(
      rec.root.position.x,
      heightOffset,
      rec.root.position.z,
      rec.labelEl,
      1,
      rec
    );
  }

  _projectWorldPointToDom(wx, wy, wz, el, opacity = 1, cache = null) {
    const v = this._projVec;
    v.set(wx, wy, wz);
    v.project(this.camera);
    if (v.z > 1 || v.z < -1 || Math.abs(v.x) > 1.12 || Math.abs(v.y) > 1.12) {
      if (!cache || cache._labelVisible !== false) {
        el.style.display = 'none';
        if (cache) cache._labelVisible = false;
      }
      return;
    }
    const x = Math.round((v.x * 0.5 + 0.5) * this._viewW * 2) * 0.5;
    const y = Math.round((-v.y * 0.5 + 0.5) * this._viewH * 2) * 0.5;
    if (!cache || cache._labelVisible !== true) {
      el.style.display = '';
      if (cache) cache._labelVisible = true;
    }
    const transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -100%)`;
    if (!cache || cache._lastTransform !== transform) {
      el.style.transform = transform;
      if (cache) cache._lastTransform = transform;
    }
    if (opacity < 0.995) {
      el.style.opacity = opacity.toFixed(2);
    }
  }

  _escape(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])
    );
  }
}
