import * as THREE from 'three';
import { EventBus } from 'shared/core/EventBus.js';
import { ClientMsg, ServerMsg } from 'shared/core/Protocol.js';
import { distance2D } from 'shared/rules/Formulas.js';
import { CameraController } from '../systems/CameraController.js';
import { EntityRenderer } from '../systems/EntityRenderer.js';
import { InputController } from '../systems/InputController.js';
import { HUDController } from '../ui/HUDController.js';
import { AssetManager } from './AssetManager.js';
import { AudioManager } from './AudioManager.js';
import { FirebaseClient } from './FirebaseClient.js';
import { NetworkClient } from './NetworkClient.js';

/**
 * Main Three.js Sandbox MMORPG Client Engine.
 * Coordinates data-driven zone terrain & lighting, predictive movement, camera orbit/first-person zoom,
 * entity snapshots, procedural Web Audio SFX, Firebase Auth / Journal sync, and HUD interactions.
 */
export class GameClient {
  constructor({ registry }) {
    this.registry = registry;
    this.events = new EventBus();
    this.assetManager = new AssetManager();
    this.audio = new AudioManager();
    this.firebase = new FirebaseClient({ events: this.events });
    this.network = new NetworkClient({ events: this.events });

    this.canvas = document.getElementById('game-canvas');
    this.renderer = this._createWebGLRenderer(this.canvas);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#c7e0ef');
    this.scene.fog = new THREE.FogExp2('#c7e0ef', 0.011);

    const { w, h } = this._measureViewport();
    this.camera = new THREE.PerspectiveCamera(55, w / Math.max(1, h), 0.15, 240);
    this.renderer.setSize(w, h, false);

    this.environmentGroup = new THREE.Group();
    this.scene.add(this.environmentGroup);

    this._setupLighting();

    this.cameraController = new CameraController(this.camera);
    this.entityRenderer = new EntityRenderer({
      scene: this.scene,
      camera: this.camera,
      assetManager: this.assetManager,
      registry: this.registry,
    });
    this.entityRenderer.setViewportSize(w, h);
    this.input = new InputController({
      canvas: this.canvas,
      camera: this.camera,
      cameraController: this.cameraController,
      events: this.events,
    });
    this.hud = new HUDController({
      registry: this.registry,
      events: this.events,
      network: this.network,
      entityRenderer: this.entityRenderer,
      firebase: this.firebase,
      audio: this.audio,
    });

    this.currentZoneId = null;
    this.currentZoneDef = null;
    this.privateState = null;
    this._raycaster = new THREE.Raycaster();
    this._waterMesh = null;
    this._lastFrameTime = performance.now();
    this._contextLost = false;

    this._bindEvents();
    window.addEventListener('resize', () => this._onResize());
    if (typeof ResizeObserver !== 'undefined' && this.canvas?.parentElement) {
      this._resizeObserver = new ResizeObserver(() => this._onResize());
      this._resizeObserver.observe(this.canvas.parentElement);
    }
    this.canvas?.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._contextLost = true;
      this.hud.showToast('3D graphics context paused — restoring...', 'warn');
    });
    this.canvas?.addEventListener('webglcontextrestored', () => {
      this._contextLost = false;
      this._onResize();
      this.hud.showToast('3D graphics restored!', 'success');
    });
  }

  _createWebGLRenderer(canvas) {
    const configs = [
      { canvas, antialias: true, powerPreference: 'high-performance' },
      { canvas, antialias: false, powerPreference: 'default' },
      { canvas, antialias: false, failIfMajorPerformanceCaveat: false },
    ];
    let lastErr = null;
    for (const cfg of configs) {
      try {
        return new THREE.WebGLRenderer(cfg);
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(
      `WebGL could not be initialized in this browser (${lastErr?.message || 'unsupported'}).`
    );
  }

  _measureViewport() {
    const parent = this.canvas?.parentElement;
    const w = Math.max(1, parent?.clientWidth || window.innerWidth || 1280);
    const h = Math.max(1, parent?.clientHeight || window.innerHeight || 720);
    return { w, h };
  }

  async start() {
    await Promise.all([this.assetManager.init(), this.firebase.init()]);
    // Render the starting hub environment immediately so the viewport is never blank while connecting
    if (!this.currentZoneId) {
      const defaultZone = this.registry.zones.has('oakhaven_city')
        ? 'oakhaven_city'
        : this.registry.zones.list()[0]?.id;
      if (defaultZone) {
        this._loadZoneEnvironment(defaultZone);
      }
    }
    this._onResize();
    const joinProfile = await this._buildInitialJoinPayload();
    this.network.connect(joinProfile);
    requestAnimationFrame((t) => this._frame(t));
  }

  async _buildInitialJoinPayload() {
    const params = new URLSearchParams(window.location.search);
    const idToken = await this.firebase.getIdToken();
    const titles = ['Rowan', 'Lyra', 'Garrick', 'Sylvi', 'Kaelen', 'Bram', 'Astrid', 'Thorne'];
    const fallbackName =
      params.get('name') ||
      this.firebase.user?.displayName ||
      `${titles[Math.floor(Math.random() * titles.length)]}${Math.floor(10 + Math.random() * 89)}`;
    return {
      name: fallbackName,
      ...(idToken ? { idToken } : {}),
    };
  }

  _setupLighting() {
    this.hemiLight = new THREE.HemisphereLight(0xdfe9f2, 0x4b5e3c, 0.9);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff1d6, 1.55);
    this.sunLight.position.set(26, 38, 22);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(1024, 1024);
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 120;
    const d = 42;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);
  }

  _bindEvents() {
    this.events.on(ServerMsg.WELCOME, (welcome) => {
      this.entityRenderer.setLocalPlayerId(welcome.playerId);
      this._loadZoneEnvironment(welcome.zoneId);
      this.hud.onWelcome(welcome);
      // If user signed in right as the socket connected, link their verified session
      if (this.firebase.user && !this.privateState?.authenticated) {
        this.firebase.getIdToken().then((idToken) => {
          if (idToken) this.network.send(ClientMsg.AUTH_LINK, { idToken, saveCurrent: false });
        });
      }
    });

    this.events.on('auth:changed', ({ user, idToken }) => {
      if (user && idToken) {
        if (this.network._joinPayload) {
          this.network._joinPayload.idToken = idToken;
          if (user.displayName) this.network._joinPayload.name = user.displayName;
        }
        this.network.send(ClientMsg.AUTH_LINK, { idToken, saveCurrent: false });
      } else if (this.network._joinPayload) {
        delete this.network._joinPayload.idToken;
      }
    });

    this.events.on(ServerMsg.PRIVATE_STATE, (state) => {
      this.privateState = state;
      if (state.zoneId && state.zoneId !== this.currentZoneId) {
        this._loadZoneEnvironment(state.zoneId);
      }
      this.hud.onPrivateState(state);
    });

    this.events.on(ServerMsg.SNAPSHOT, (snap) => {
      if (snap.zoneId !== this.currentZoneId) {
        this._loadZoneEnvironment(snap.zoneId);
      }
      this.entityRenderer.applyFullSnapshot(snap, this.currentZoneDef, this.privateState);
      this.hud.onWorldEntitiesUpdated();
    });

    this.events.on(ServerMsg.DELTA_SNAPSHOT, (delta) => {
      if (delta.zoneId !== this.currentZoneId) return;
      this.entityRenderer.applyDeltaSnapshot(delta, this.currentZoneDef, this.privateState);
      this.hud.onWorldEntitiesUpdated();
    });

    this.events.on(ServerMsg.COMBAT_EVENT, (ev) => {
      this.entityRenderer.handleCombatEvent(ev);
      const myId = this.entityRenderer.localPlayerId;
      const involvesMe = ev.sourceId === myId || ev.targetId === myId;
      if (ev.kind === 'damage' && involvesMe) {
        this.audio.playHit({ crit: Boolean(ev.crit) });
        if (ev.targetId === myId || ev.crit || (ev.amount || 0) >= 45) {
          this.cameraController.addShake(ev.crit ? 0.36 : 0.2);
        }
      } else if (ev.kind === 'heal' && involvesMe) {
        this.audio.playHeal();
      } else if ((ev.kind === 'cast' || ev.kind === 'melee_arc' || ev.kind === 'homing') && ev.sourceId === myId) {
        this.audio.playCast(ev.skillId || '');
      } else if (ev.kind === 'text' && ev.label === 'BLOCKED!' && ev.targetId === myId) {
        this.audio.playBlocked();
      }
    });

    this.events.on(ServerMsg.TELEGRAPH_EVENT, (tg) => {
      this.entityRenderer.spawnTelegraphRing(tg);
      if (tg.isHostile) {
        this.cameraController.addShake(0.16);
      }
    });

    this.events.on(ServerMsg.TOAST, ({ message, tone }) => {
      if (tone === 'levelup') this.audio.playLevelUp();
      else if (/Crafted /i.test(message || '')) {
        this.audio.playCraft({ highQuality: /Excellent|Masterpiece/i.test(message) });
      } else if (/Silver|Looted |Claimed |Sold |Bought /i.test(message || '')) {
        this.audio.playCoin();
      } else if (/Harvested |Chopped |Mined |Caught /i.test(message || '')) {
        this.audio.playGather(/Mined/i.test(message) ? 'mining' : /Caught/i.test(message) ? 'fishing' : 'woodcutting');
      }
    });

    this.events.on(ServerMsg.SIEGE_STATE, (siege) => {
      if (siege?.active && !this._wasSiegeActive) {
        this.audio.playWarhorn();
        this.cameraController.addShake(0.28);
      }
      this._wasSiegeActive = Boolean(siege?.active);
    });

    this.events.on(ServerMsg.ZONE_RULES_SYNC, ({ zoneId, rules }) => {
      if (this.privateState && this.privateState.zoneId === zoneId) {
        this.privateState.zoneRules = rules;
        this.hud.onPrivateState(this.privateState);
      }
    });

    // Input -> Server Intents
    this.events.on('input:toggle_mount', () => {
      this.network.send(ClientMsg.TOGGLE_MOUNT, {});
    });

    this.events.on('input:hotbar_slot', ({ slotIndex, aimX, aimZ }) => {
      const skillId = this.privateState?.loadout?.hotbar?.[slotIndex];
      if (!skillId) return;
      const aim = aimX !== undefined ? { x: aimX, z: aimZ } : this.input.getAimWorld();
      this.network.send(ClientMsg.USE_SKILL, {
        skillId,
        targetId: this.entityRenderer.selectedTargetId,
        aimX: Number(aim.x.toFixed(2)),
        aimZ: Number(aim.z.toFixed(2)),
      });
    });

    this.events.on('input:interact_nearest', () => {
      const nearest = this.entityRenderer.findNearestInteractable(5.4);
      if (nearest) {
        this._interactWithEntity(nearest);
        return;
      }
      const localPos = this.entityRenderer.getLocalPlayerPosition();
      const defaultRadius = this.registry.gameplay?.travel?.portalInteractRadius ?? 4.8;
      const nearPortal = (this.currentZoneDef?.portals || []).find(
        (p) => distance2D(localPos.x, localPos.z, p.x, p.z) <= (p.radius || defaultRadius)
      );
      if (nearPortal) {
        this.network.send(ClientMsg.CHANGE_ZONE, { zoneId: nearPortal.targetZoneId });
      }
    });

    this.events.on('input:world_click', ({ ndcX, ndcY }) => {
      const picked = this.entityRenderer.pickEntityAtNdc(ndcX, ndcY, this._raycaster);
      if (!picked) {
        this.entityRenderer.selectedTargetId = null;
        this.hud.updateTargetFrame(null);
        return;
      }
      this.entityRenderer.selectedTargetId = picked.id;
      this.hud.updateTargetFrame(picked);
      this._interactWithEntity(picked);
    });
  }

  _interactWithEntity(ent) {
    if (ent.kind === 'node' || ent.kind === 'lootbag') {
      this.network.send(ClientMsg.INTERACT, { entityId: ent.id });
    } else if (ent.kind === 'npc') {
      const localPos = this.entityRenderer.getLocalPlayerPosition();
      const dist = distance2D(localPos.x, localPos.z, ent.x, ent.z);
      if (dist > 5.8) {
        this.hud.showToast(`Walk closer to ${ent.name} (${dist.toFixed(1)}m away)`, 'info');
        return;
      }
      this.hud.openNpcStation(ent.npcId);
    }
  }

  /**
   * Procedurally build a rich low-poly 3D environment from `zones.json` theme, bounds, and obstacles!
   */
  _loadZoneEnvironment(zoneId) {
    const zone = this.registry.zones.get(zoneId);
    if (!zone) return;
    if (this.currentZoneId === zoneId && this.environmentGroup.children.length > 0) return;
    if (this.currentZoneId && this.currentZoneId !== zoneId) {
      this.entityRenderer.clearZoneEntities();
    }
    this.currentZoneId = zoneId;
    this.currentZoneDef = zone;

    this.environmentGroup.clear();
    this._waterMesh = null;

    const theme = zone.theme || {};
    this.scene.background = new THREE.Color(theme.fogColor || '#c7e0ef');
    this.scene.fog = new THREE.FogExp2(theme.fogColor || '#c7e0ef', 0.011);
    this.hemiLight.color.set(theme.ambientColor || '#dfe9f2');
    this.sunLight.color.set(theme.sunColor || '#fff1d6');

    const hw = zone.bounds.halfWidth || 38;
    const hd = zone.bounds.halfDepth || 34;

    // 1. Main Ground Meadow / Basalt Floor
    const ground = new THREE.Mesh(
      new THREE.BoxGeometry(hw * 2.6, 1.2, hd * 2.6),
      this.assetManager.mat(theme.groundColor || '#5f824b', { roughness: 0.94, metalness: 0.02 })
    );
    ground.position.y = -0.6;
    ground.receiveShadow = true;
    this.environmentGroup.add(ground);

    // 2. Central Plaza / Arena Ring / Outpost Pad
    if (zoneId === 'oakhaven_city') {
      const plaza = new THREE.Mesh(
        new THREE.CylinderGeometry(14.5, 15.0, 0.14, 16),
        this.assetManager.mat(theme.plazaColor || '#8b8378', { roughness: 0.88 })
      );
      plaza.position.set(0, 0.02, -0.5);
      plaza.receiveShadow = true;
      this.environmentGroup.add(plaza);

      // Cobblestone road south to river dock
      const road = new THREE.Mesh(
        new THREE.BoxGeometry(4.6, 0.1, 14),
        this.assetManager.mat('#80776b', { roughness: 0.9 })
      );
      road.position.set(0, 0.02, 13);
      road.receiveShadow = true;
      this.environmentGroup.add(road);
    } else if (zoneId === 'crimson_arena') {
      const sand = new THREE.Mesh(
        new THREE.CylinderGeometry(24, 24.5, 0.14, 24),
        this.assetManager.mat(theme.plazaColor || '#7a5c44', { roughness: 0.9 })
      );
      sand.position.y = 0.02;
      sand.receiveShadow = true;
      this.environmentGroup.add(sand);
    } else if (zoneId === 'whispering_wilds') {
      // Frontier Outpost stone pad in NE
      const pad = new THREE.Mesh(
        new THREE.CylinderGeometry(8.5, 9.0, 0.14, 12),
        this.assetManager.mat('#756d60', { roughness: 0.9 })
      );
      pad.position.set(19.5, 0.02, -18);
      pad.receiveShadow = true;
      this.environmentGroup.add(pad);
    } else if (zoneId === 'obsidian_citadel') {
      const dais = new THREE.Mesh(
        new THREE.CylinderGeometry(12, 13, 0.22, 8),
        this.assetManager.mat('#1e252e', { roughness: 0.65, metalness: 0.35 })
      );
      dais.position.set(0, 0.04, -12);
      dais.receiveShadow = true;
      this.environmentGroup.add(dais);
    }

    // 3. Optional Scenic River + Wooden Fishing Pier
    if (Number.isFinite(theme.waterZ)) {
      const water = new THREE.Mesh(
        new THREE.PlaneGeometry(hw * 2.6, 18, 12, 2),
        this.assetManager.mat('#2e8bc0', { roughness: 0.18, metalness: 0.15, opacity: 0.86 })
      );
      water.rotation.x = -Math.PI / 2;
      water.position.set(0, 0.05, theme.waterZ + 6);
      this.environmentGroup.add(water);
      this._waterMesh = water;

      const dock = new THREE.Mesh(
        new THREE.BoxGeometry(8.5, 0.24, 4.2),
        this.assetManager.mat('#785536', { roughness: 0.86 })
      );
      dock.position.set(0, 0.14, theme.waterZ - 2.2);
      dock.receiveShadow = true;
      this.environmentGroup.add(dock);
    }

    // 4. Static Collidable Zone Obstacles (Fountains, Pillars, Obelisks, Boulders, Vaults)
    for (const obs of zone.obstacles || []) {
      const prop = this._buildObstacleProp(obs);
      prop.position.set(obs.x, 0, obs.z);
      this.environmentGroup.add(prop);
    }

    // 5. Physical Zone Portals & Caravan Gates
    for (const portal of zone.portals || []) {
      const arch = this.assetManager.createPortalArchModel(portal);
      arch.position.set(portal.x, 0, portal.z);
      this.environmentGroup.add(arch);
    }

    // 6. Low-poly Zone Boundary Markers (Shared geometry, no per-bollard shadow cost)
    const postMat = this.assetManager.mat('#5d6166', { roughness: 0.88 });
    const postGeo = new THREE.BoxGeometry(1.1, 1.3, 1.1);
    for (let x = -hw; x <= hw; x += 8) {
      for (const z of [-hd, hd]) {
        const p = new THREE.Mesh(postGeo, postMat);
        p.position.set(x, 0.65, z);
        this.environmentGroup.add(p);
      }
    }
  }

  _buildObstacleProp(obs) {
    const g = new THREE.Group();
    const baseMat = this.assetManager.mat(obs.color || '#7b756d', { roughness: 0.85 });

    if (obs.kind === 'fountain') {
      const basin = new THREE.Mesh(
        new THREE.CylinderGeometry(obs.radius, obs.radius * 1.06, 0.65, 12),
        baseMat
      );
      basin.position.y = 0.32;
      basin.castShadow = true;
      const pool = new THREE.Mesh(
        new THREE.CylinderGeometry(obs.radius * 0.85, obs.radius * 0.85, 0.52, 12),
        this.assetManager.mat('#46a7d9', { roughness: 0.2, emissive: '#144b69' })
      );
      pool.position.y = 0.42;
      const spire = new THREE.Mesh(new THREE.ConeGeometry(0.45, 2.2, 6), baseMat);
      spire.position.y = 1.45;
      spire.castShadow = true;
      g.add(basin, pool, spire);
      return g;
    }

    if (obs.kind === 'obelisk') {
      const shaft = new THREE.Mesh(
        new THREE.CylinderGeometry(obs.radius * 0.52, obs.radius * 0.8, 4.6, 6),
        baseMat
      );
      shaft.position.y = 2.3;
      shaft.castShadow = true;
      const rune = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.5, 0),
        this.assetManager.mat('#3ef0ff', { roughness: 0.2, emissive: '#22c8d9' })
      );
      rune.position.y = 5.1;
      g.add(shaft, rune);
      return g;
    }

    if (obs.kind === 'boulder') {
      const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(obs.radius, 0), baseMat);
      rock.position.y = obs.radius * 0.65;
      rock.scale.set(1.05, 0.82, 0.96);
      rock.castShadow = true;
      g.add(rock);
      return g;
    }

    if (obs.kind === 'forge_prop' || obs.kind === 'vault_prop') {
      const wall = new THREE.Mesh(
        new THREE.BoxGeometry(obs.radius * 1.6, 2.4, obs.radius * 1.5),
        baseMat
      );
      wall.position.y = 1.2;
      wall.castShadow = true;
      const roof = new THREE.Mesh(
        new THREE.ConeGeometry(obs.radius * 1.45, 1.3, 4),
        this.assetManager.mat(obs.kind === 'forge_prop' ? '#7a3728' : '#335370')
      );
      roof.position.y = 3.05;
      roof.rotation.y = Math.PI / 4;
      roof.castShadow = true;
      g.add(wall, roof);
      return g;
    }

    // Arch / Arena Stone Pillar
    const col = new THREE.Mesh(
      new THREE.CylinderGeometry(obs.radius * 0.78, obs.radius * 0.92, 3.8, 8),
      baseMat
    );
    col.position.y = 1.9;
    col.castShadow = true;
    const cap = new THREE.Mesh(
      new THREE.BoxGeometry(obs.radius * 1.9, 0.45, obs.radius * 1.9),
      baseMat
    );
    cap.position.y = 3.95;
    cap.castShadow = true;
    g.add(col, cap);
    return g;
  }

  _frame(now) {
    const dt = Math.min(0.1, Math.max(0.001, (now - this._lastFrameTime) / 1000));
    this._lastFrameTime = now;

    // 1. Sample movement input, step fixed-20Hz prediction + sub-tick interpolation, and send fixed-step intents
    const moveDir = this.input.sampleMovementWorld();
    const cmds = this.entityRenderer.predictLocalInput({
      dirX: moveDir.dirX,
      dirZ: moveDir.dirZ,
      dt,
      zoneDef: this.currentZoneDef,
      privateState: this.privateState,
    });
    for (let i = 0; i < cmds.length; i++) {
      this.network.send(ClientMsg.INPUT, cmds[i]);
    }

    // 2. Update interpolated entities, animations, and 3D VFX
    this.entityRenderer.update(dt);

    // 3. Update 3rd-person orbit / 1st-person zoom camera phase-locked to rendered player position
    const localPos = this.entityRenderer.getLocalPlayerPosition();
    const fpChanged = this.cameraController.update(
      dt,
      localPos,
      Boolean(this.privateState?.mounted)
    );
    if (fpChanged) {
      this.entityRenderer.setFirstPersonMode(this.cameraController.isFirstPerson);
      this.hud.setFirstPersonIndicator(this.cameraController.isFirstPerson);
    }

    // 4. Project world nameplates & floating numbers AFTER camera update so labels never lag 1 frame behind meshes
    this.entityRenderer.projectLabels();

    // Subtle water shimmer
    if (this._waterMesh) {
      this._waterMesh.position.y = 0.05 + Math.sin(now * 0.0022) * 0.025;
    }

    this.hud.tickCooldowns();
    if (!this._contextLost) {
      this.renderer.render(this.scene, this.camera);
    }
    requestAnimationFrame((t) => this._frame(t));
  }

  _onResize() {
    const { w, h } = this._measureViewport();
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.entityRenderer.setViewportSize(w, h);
    this.input.invalidateCanvasRect();
  }
}
