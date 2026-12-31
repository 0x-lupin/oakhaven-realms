import * as THREE from 'three';

/**
 * Unified Desktop (WASD + Mouse Orbit + Scroll Zoom + Ground Aim Raycast)
 * and Mobile/Tablet (Virtual Analog Thumbstick + Touch Look + Pinch-to-Zoom + Tap Interact) controller.
 */
export class InputController {
  constructor({ canvas, camera, cameraController, events }) {
    this.canvas = canvas;
    this.camera = camera;
    this.cameraController = cameraController;
    this.events = events;

    /** @type {Set<string>} */
    this._keys = new Set();
    this._joyVector = { x: 0, z: 0 };
    this._joyPointerId = null;
    this._joyOrigin = { x: 0, y: 0 };

    // Pointer / Touch look & pinch state on the 3D canvas
    this._mouseOrbiting = false;
    this._mouseDownPos = { x: 0, y: 0 };
    this._mouseMoved = false;
    this._cursorNdc = new THREE.Vector2(0, 0);
    this._raycaster = new THREE.Raycaster();
    this._groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this._aimWorld = new THREE.Vector3(0, 0, 0);
    this._hitVec = new THREE.Vector3();
    this._canvasRect = null;

    /** @type {Map<number, { x: number, y: number, startX: number, startY: number }>} */
    this._activeTouches = new Map();
    this._pinchInitialSpan = 0;
    this._pinchStartCamDist = 11.5;

    this._bindKeyboard();
    this._bindCanvasPointers();
    this._bindMobileJoystick();
  }

  _isTypingInField(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  _bindKeyboard() {
    window.addEventListener('keydown', (e) => {
      if (this._isTypingInField(e.target)) return;
      const code = e.code;
      this._keys.add(code);

      if (e.repeat) return;

      // 6-slot Classless Hotbar: Q/W/E/R/D/F or 1..6
      const hotbarMap = {
        KeyQ: 0,
        Digit1: 0,
        KeyW_SKILL: -1, // W is forward movement; 1-6 and Q/E/R/F/C or HUD click trigger skills!
      };
      // Note: Since WASD is movement, hotkeys 1-6 cast slots 0..5, plus Q (slot 0), E (slot 2), R (slot 3), F (slot 4), V (slot 5)!
      const slotByCode = {
        Digit1: 0,
        Digit2: 1,
        Digit3: 2,
        Digit4: 3,
        Digit5: 4,
        Digit6: 5,
        KeyQ: 0,
        KeyE: 1,
        KeyR: 2,
        KeyF: 3,
        KeyC: 4,
        KeyV: 5,
      };
      if (code in slotByCode) {
        this.events.emit('input:hotbar_slot', {
          slotIndex: slotByCode[code],
          aimX: this._aimWorld.x,
          aimZ: this._aimWorld.z,
        });
        return;
      }

      if (code === 'KeyZ') {
        this.events.emit('input:toggle_mount');
      } else if (code === 'Space') {
        e.preventDefault();
        this.events.emit('input:interact_nearest');
      } else if (code === 'KeyI' || code === 'KeyB') {
        this.events.emit('ui:toggle_drawer', { tab: 'gear' });
      } else if (code === 'KeyK') {
        this.events.emit('ui:toggle_drawer', { tab: 'skills' });
      } else if (code === 'KeyM') {
        this.events.emit('ui:toggle_travel');
      }
    });

    window.addEventListener('keyup', (e) => {
      this._keys.delete(e.code);
    });

    window.addEventListener('blur', () => {
      this._keys.clear();
    });
  }

  _bindCanvasPointers() {
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Mouse Wheel Zoom (smoothly transitions from 3rd-person orbit all the way into 1st-person!)
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const step = Math.sign(e.deltaY) * 1.35;
        this.cameraController.zoom(step);
      },
      { passive: false }
    );

    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') {
        this._activeTouches.set(e.pointerId, {
          x: e.clientX,
          y: e.clientY,
          startX: e.clientX,
          startY: e.clientY,
        });
        if (this._activeTouches.size === 2) {
          const pts = [...this._activeTouches.values()];
          this._pinchInitialSpan = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          this._pinchStartCamDist = Math.max(0.9, this.cameraController.targetDistance);
        }
        return;
      }

      // Desktop Mouse: Left or Right drag rotates camera; short Left click selects/interacts in 3D world
      this._mouseOrbiting = true;
      this._mouseMoved = false;
      this._mouseDownPos = { x: e.clientX, y: e.clientY };
      this._updateAimFromClientXY(e.clientX, e.clientY);
    });

    window.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') {
        const rec = this._activeTouches.get(e.pointerId);
        if (!rec) return;
        const dx = e.clientX - rec.x;
        const dy = e.clientY - rec.y;
        rec.x = e.clientX;
        rec.y = e.clientY;

        if (this._activeTouches.size === 1) {
          this.cameraController.rotate(dx * 0.0065, dy * 0.0055);
        } else if (this._activeTouches.size === 2 && this._pinchInitialSpan > 10) {
          const pts = [...this._activeTouches.values()];
          const span = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          this.cameraController.setPinchScale(
            this._pinchStartCamDist,
            span / this._pinchInitialSpan
          );
        }
        return;
      }

      if (this._mouseOrbiting) {
        const totalMove = Math.hypot(
          e.clientX - this._mouseDownPos.x,
          e.clientY - this._mouseDownPos.y
        );
        if (totalMove > 5) this._mouseMoved = true;
        if (this._mouseMoved) {
          this.cameraController.rotate(e.movementX * 0.0052, e.movementY * 0.0045);
        }
      } else {
        this._updateAimFromClientXY(e.clientX, e.clientY);
      }
    });

    window.addEventListener('pointerup', (e) => {
      if (e.pointerType === 'touch') {
        const rec = this._activeTouches.get(e.pointerId);
        this._activeTouches.delete(e.pointerId);
        if (rec && this._activeTouches.size === 0) {
          const moved = Math.hypot(e.clientX - rec.startX, e.clientY - rec.startY);
          if (moved < 12) {
            this._updateAimFromClientXY(e.clientX, e.clientY);
            this.events.emit('input:world_click', {
              ndcX: this._cursorNdc.x,
              ndcY: this._cursorNdc.y,
              worldX: this._aimWorld.x,
              worldZ: this._aimWorld.z,
            });
          }
        }
        return;
      }

      if (this._mouseOrbiting) {
        const wasClick = !this._mouseMoved && e.button === 0;
        this._mouseOrbiting = false;
        if (wasClick && e.target === this.canvas) {
          this._updateAimFromClientXY(e.clientX, e.clientY);
          this.events.emit('input:world_click', {
            ndcX: this._cursorNdc.x,
            ndcY: this._cursorNdc.y,
            worldX: this._aimWorld.x,
            worldZ: this._aimWorld.z,
          });
        }
      }
    });
  }

  _bindMobileJoystick() {
    const zoneEl = document.getElementById('mobile-joystick');
    const knobEl = document.getElementById('mobile-joystick-knob');
    if (!zoneEl || !knobEl) return;

    const maxRadius = 42;

    zoneEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      zoneEl.setPointerCapture(e.pointerId);
      this._joyPointerId = e.pointerId;
      const rect = zoneEl.getBoundingClientRect();
      this._joyOrigin = {
        x: rect.left + rect.width * 0.5,
        y: rect.top + rect.height * 0.5,
      };
      this._updateJoystick(e.clientX, e.clientY, knobEl, maxRadius);
    });

    zoneEl.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this._joyPointerId) return;
      e.stopPropagation();
      this._updateJoystick(e.clientX, e.clientY, knobEl, maxRadius);
    });

    const resetJoy = (e) => {
      if (e.pointerId !== this._joyPointerId) return;
      this._joyPointerId = null;
      this._joyVector.x = 0;
      this._joyVector.z = 0;
      knobEl.style.transform = 'translate(-50%, -50%)';
    };

    zoneEl.addEventListener('pointerup', resetJoy);
    zoneEl.addEventListener('pointercancel', resetJoy);
  }

  _updateJoystick(clientX, clientY, knobEl, maxRadius) {
    let dx = clientX - this._joyOrigin.x;
    let dy = clientY - this._joyOrigin.y;
    const dist = Math.hypot(dx, dy);
    if (dist > maxRadius && dist > 0) {
      dx = (dx / dist) * maxRadius;
      dy = (dy / dist) * maxRadius;
    }
    knobEl.style.transform = `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${dy.toFixed(1)}px))`;
    this._joyVector.x = dx / maxRadius;
    this._joyVector.z = dy / maxRadius;
  }

  invalidateCanvasRect() {
    this._canvasRect = null;
  }

  _updateAimFromClientXY(clientX, clientY) {
    if (!this._canvasRect) {
      this._canvasRect = this.canvas.getBoundingClientRect();
    }
    const rect = this._canvasRect;
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    this._cursorNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this._cursorNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;

    this._raycaster.setFromCamera(this._cursorNdc, this.camera);
    if (this._raycaster.ray.intersectPlane(this._groundPlane, this._hitVec)) {
      this._aimWorld.copy(this._hitVec);
    }
  }

  getAimWorld() {
    return { x: this._aimWorld.x, z: this._aimWorld.z };
  }

  /**
   * Read combined Keyboard WASD + Virtual Thumbstick movement vector in world space.
   */
  sampleMovementWorld() {
    let ix = this._joyVector.x;
    let iz = this._joyVector.z;

    if (this._keys.has('KeyW') || this._keys.has('ArrowUp')) iz -= 1;
    if (this._keys.has('KeyS') || this._keys.has('ArrowDown')) iz += 1;
    if (this._keys.has('KeyA') || this._keys.has('ArrowLeft')) ix -= 1;
    if (this._keys.has('KeyD') || this._keys.has('ArrowRight')) ix += 1;

    const mag = Math.hypot(ix, iz);
    if (mag > 1) {
      ix /= mag;
      iz /= mag;
    }

    return this.cameraController.inputToWorldDirection(ix, iz);
  }
}
