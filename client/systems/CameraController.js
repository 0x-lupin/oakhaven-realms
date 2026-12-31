import * as THREE from 'three';

/**
 * Third-Person Orbit Camera that smoothly converts into First-Person Eye-Level View
 * when zoomed all the way in (via mouse scroll wheel or two-finger touch pinch).
 */
export class CameraController {
  constructor(camera) {
    this.camera = camera;
    this.yaw = 0; // radians around Y
    this.pitch = 0.48; // radians above horizon
    this.distance = 11.5;
    this.targetDistance = 11.5;
    this.minDistance = 0.0; // 0.0 = full First-Person mode!
    this.maxDistance = 24.0;
    this.firstPersonThreshold = 1.25;
    this.isFirstPerson = false;

    this._focusPos = new THREE.Vector3(0, 1.35, 0);
    this._targetVec = new THREE.Vector3();
    this._desiredCamPos = new THREE.Vector3();
    this._lookTarget = new THREE.Vector3();
    this._shakeTrauma = 0;
    this._initialized = false;
  }

  addShake(amount = 0.22) {
    this._shakeTrauma = Math.min(1, this._shakeTrauma + Math.max(0, Number(amount) || 0));
  }

  rotate(deltaYaw, deltaPitch) {
    this.yaw -= deltaYaw;
    const minPitch = this.isFirstPerson ? -0.95 : -0.15;
    const maxPitch = this.isFirstPerson ? 1.15 : 1.32;
    this.pitch = Math.max(minPitch, Math.min(maxPitch, this.pitch + deltaPitch));
  }

  zoom(delta) {
    this.targetDistance = Math.max(
      this.minDistance,
      Math.min(this.maxDistance, this.targetDistance + delta)
    );
    // Snap cleanly into full 1st-person when zoomed inside 0.75m
    if (this.targetDistance < 0.75 && delta < 0) {
      this.targetDistance = 0;
    } else if (this.targetDistance > 0 && this.targetDistance < 1.35 && delta > 0) {
      this.targetDistance = 1.8;
    }
  }

  setPinchScale(startDistance, scaleFactor) {
    if (scaleFactor <= 0.01) return;
    const next = startDistance / scaleFactor;
    this.targetDistance = Math.max(
      this.minDistance,
      Math.min(this.maxDistance, next < 0.85 ? 0 : next)
    );
  }

  update(dt, targetWorldPos, isMounted = false) {
    const smooth = 1 - Math.exp(-16 * dt);
    this.distance += (this.targetDistance - this.distance) * smooth;

    const wasFp = this.isFirstPerson;
    this.isFirstPerson = this.distance < this.firstPersonThreshold;

    const eyeHeight = isMounted ? 2.24 : 1.52;
    const shoulderHeight = isMounted ? 1.85 : 1.25;

    // Blend focus anchor between 3rd-person chest/shoulder pivot and 1st-person eye level
    const fpBlend = 1 - Math.min(1, Math.max(0, this.distance / this.firstPersonThreshold));
    const anchorY = shoulderHeight + (eyeHeight - shoulderHeight) * fpBlend;

    this._targetVec.set(targetWorldPos.x, anchorY, targetWorldPos.z);
    if (!this._initialized || this.isFirstPerson || this._focusPos.distanceToSquared(this._targetVec) > 25) {
      this._focusPos.copy(this._targetVec);
      this._initialized = true;
    } else {
      // Phase-locked tight follow eliminates character-vs-camera stutter while keeping smooth vertical mount transitions
      const followAlpha = 1 - Math.exp(-26 * dt);
      this._focusPos.lerp(this._targetVec, followAlpha);
    }

    let shakeX = 0;
    let shakeY = 0;
    if (this._shakeTrauma > 0.001) {
      const mag = this._shakeTrauma * this._shakeTrauma * 0.28;
      shakeX = (Math.random() - 0.5) * 2 * mag;
      shakeY = (Math.random() - 0.5) * 2 * mag;
      this._shakeTrauma = Math.max(0, this._shakeTrauma - dt * 2.8);
    }

    if (this.isFirstPerson) {
      this.camera.position.set(
        this._focusPos.x + shakeX * 0.4,
        this._focusPos.y + shakeY * 0.4,
        this._focusPos.z
      );
      const lookDist = 10;
      const cosP = Math.cos(-this.pitch);
      this._lookTarget.set(
        this._focusPos.x - Math.sin(this.yaw) * cosP * lookDist,
        this._focusPos.y + Math.sin(-this.pitch) * lookDist,
        this._focusPos.z - Math.cos(this.yaw) * cosP * lookDist
      );
      this.camera.lookAt(this._lookTarget);
    } else {
      const horiz = this.distance * Math.cos(this.pitch);
      const vert = this.distance * Math.sin(this.pitch);
      this._desiredCamPos.set(
        this._focusPos.x + Math.sin(this.yaw) * horiz + shakeX,
        Math.max(0.45, this._focusPos.y + vert + shakeY),
        this._focusPos.z + Math.cos(this.yaw) * horiz
      );
      this.camera.position.copy(this._desiredCamPos);
      this.camera.lookAt(this._focusPos);
    }

    return this.isFirstPerson !== wasFp;
  }

  /**
   * Convert local 2D input `(forward, strafeRight)` into world-space `(dirX, dirZ)` aligned with camera yaw.
   */
  inputToWorldDirection(inputX, inputZ) {
    // Camera sits at (+sin(yaw), +cos(yaw)) looking toward (-sin(yaw), -cos(yaw))
    const fwdX = -Math.sin(this.yaw);
    const fwdZ = -Math.cos(this.yaw);
    const rightX = Math.cos(this.yaw);
    const rightZ = -Math.sin(this.yaw);

    // inputZ < 0 means pressing W / pushing joystick UP (forward)
    const forwardAmount = -inputZ;
    const strafeAmount = inputX;

    const wx = fwdX * forwardAmount + rightX * strafeAmount;
    const wz = fwdZ * forwardAmount + rightZ * strafeAmount;
    const len = Math.hypot(wx, wz);
    if (len < 0.001) return { dirX: 0, dirZ: 0 };
    const scale = Math.min(1, len) / len;
    return { dirX: wx * scale, dirZ: wz * scale };
  }
}
