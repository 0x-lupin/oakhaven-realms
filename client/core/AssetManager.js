import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Data-driven 3D AssetManager.
 * - Automatically loads drop-in `/assets/models/<modelId>.glb` files discovered via `/api/models`.
 * - Falls back seamlessly to anatomically & mechanically hierarchical flat-shaded low-poly rigs:
 *   pelvis -> hip-pivoted legs -> waist-pivoted torso (belt, sleeves, cape, neck, eyes, headSocket)
 *   + shoulder-pivoted arms with `leftHand` / `rightHand` equipment sockets, plus animated 4-legged Ox & Steed mounts!
 */
export class AssetManager {
  constructor() {
    this.gltfLoader = new GLTFLoader();
    /** @type {Set<string>} */
    this.availableGlbs = new Set();
    /** @type {Map<string, Promise<THREE.Object3D>>} */
    this._glbCache = new Map();
    /** @type {Map<string, THREE.MeshStandardMaterial>} */
    this._matCache = new Map();
  }

  async init() {
    try {
      const modelsApiUrl = new URL('../api/models', import.meta.url).href;
      const res = await fetch(modelsApiUrl);
      if (res.ok) {
        const data = await res.json();
        for (const id of data.models || []) {
          this.availableGlbs.add(id);
        }
      }
    } catch {
      // Proceed cleanly with procedural low-poly models
    }
  }

  mat(hexColor, { roughness = 0.78, metalness = 0.12, emissive = null, opacity = 1 } = {}) {
    const key = `${hexColor}_${roughness}_${metalness}_${emissive || ''}_${opacity}`;
    let m = this._matCache.get(key);
    if (!m) {
      m = new THREE.MeshStandardMaterial({
        color: new THREE.Color(hexColor || '#999999'),
        roughness,
        metalness,
        flatShading: true,
        transparent: opacity < 1,
        opacity,
      });
      if (emissive) {
        m.emissive = new THREE.Color(emissive);
        m.emissiveIntensity = 0.55;
      }
      this._matCache.set(key, m);
    }
    return m;
  }

  async loadGlbIfPresent(modelId) {
    if (!modelId || !this.availableGlbs.has(modelId)) return null;
    if (!this._glbCache.has(modelId)) {
      const glbUrl = new URL(`../assets/models/${modelId}.glb`, import.meta.url).href;
      const promise = new Promise((resolve) => {
        this.gltfLoader.load(
          glbUrl,
          (gltf) => {
            gltf.scene.traverse((child) => {
              if (child.isMesh) {
                child.castShadow = true;
                child.receiveShadow = true;
              }
            });
            resolve(gltf.scene);
          },
          undefined,
          () => resolve(null)
        );
      });
      this._glbCache.set(modelId, promise);
    }
    const base = await this._glbCache.get(modelId);
    return base ? base.clone(true) : null;
  }

  /**
   * Build an anatomically hierarchical humanoid character rig with live equipment & mount sockets.
   */
  createHumanoidRig(appearance = {}) {
    const root = new THREE.Group();
    const mountSocket = new THREE.Group();
    const riderGroup = new THREE.Group();
    root.add(mountSocket);
    root.add(riderGroup);

    const skinMat = this.mat('#e5b895', { roughness: 0.85 });
    const eyeMat = this.mat('#1d2228', { roughness: 0.3 });
    const beltMat = this.mat('#3d2b1f', { roughness: 0.8 });
    const buckleMat = this.mat(appearance.trimColor || '#d9a74a', { roughness: 0.35, metalness: 0.65 });
    const chestMat = this.mat(appearance.chestColor || '#6f8299', { roughness: 0.68, metalness: 0.2 });
    const trimMat = this.mat(appearance.trimColor || '#c89d54', { roughness: 0.45, metalness: 0.45 });
    const legMat = this.mat(appearance.legsColor || '#4a433b', { roughness: 0.8 });
    const bootMat = this.mat('#2e251d', { roughness: 0.82 });

    // 1. Pelvis (Root of character skeleton at hip height)
    const pelvis = new THREE.Group();
    pelvis.position.set(0, 0.76, 0);
    riderGroup.add(pelvis);

    const hipMesh = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.16, 0.26), legMat);
    hipMesh.castShadow = true;
    pelvis.add(hipMesh);

    // 2. Hip-Pivoted Left & Right Legs
    const createLeg = (side) => {
      const hipPivot = new THREE.Group();
      hipPivot.position.set(side * 0.13, -0.05, 0);
      const thigh = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.38, 0.18), legMat);
      thigh.position.set(0, -0.19, 0);
      thigh.castShadow = true;
      hipPivot.add(thigh);

      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.34, 0.22), bootMat);
      boot.position.set(0, -0.52, 0.02);
      boot.castShadow = true;
      hipPivot.add(boot);
      pelvis.add(hipPivot);
      return hipPivot;
    };
    const leftHip = createLeg(-1);
    const rightHip = createLeg(1);

    // 3. Waist-Pivoted Torso + Belt + Sleeves + Neck + Head + Cape
    const waist = new THREE.Group();
    waist.position.set(0, 0.07, 0);
    pelvis.add(waist);

    const torsoGroup = new THREE.Group();
    waist.add(torsoGroup);

    const belt = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.09, 0.29), beltMat);
    belt.position.set(0, 0.04, 0);
    belt.castShadow = true;
    torsoGroup.add(belt);

    const buckle = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.09, 0.04), buckleMat);
    buckle.position.set(0, 0.04, 0.15);
    torsoGroup.add(buckle);

    const chest = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.21, 0.48, 6), chestMat);
    chest.position.set(0, 0.31, 0);
    chest.scale.set(1.05, 1, 0.72);
    chest.castShadow = true;
    torsoGroup.add(chest);

    // Shoulder pauldrons / collar trim
    const collar = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.09, 0.3), trimMat);
    collar.position.set(0, 0.51, 0);
    collar.castShadow = true;
    torsoGroup.add(collar);

    // Flowing Cape socket
    const capePivot = new THREE.Group();
    capePivot.position.set(0, 0.5, -0.14);
    torsoGroup.add(capePivot);

    // Neck & Expressive Head (hidden in 1st-person mode so camera never clips!)
    const headGroup = new THREE.Group();
    headGroup.position.set(0, 0.56, 0);
    waist.add(headGroup);

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.09, 0.1, 6), skinMat);
    neck.position.set(0, 0.04, 0);
    headGroup.add(neck);

    const skull = new THREE.Mesh(new THREE.DodecahedronGeometry(0.2, 0), skinMat);
    skull.position.set(0, 0.22, 0);
    skull.scale.set(0.95, 1.05, 0.95);
    skull.castShadow = true;
    headGroup.add(skull);

    // Eyes
    const leftEye = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.03), eyeMat);
    leftEye.position.set(-0.07, 0.23, 0.17);
    const rightEye = leftEye.clone();
    rightEye.position.x = 0.07;
    headGroup.add(leftEye, rightEye);

    const headSocket = new THREE.Group();
    headSocket.position.set(0, 0.24, 0);
    headGroup.add(headSocket);

    // 4. Shoulder-Pivoted Left & Right Arms with Hand Sockets
    const createArm = (side) => {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.32, 0.48, 0);
      waist.add(shoulder);

      const sleeve = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.22, 0.16), chestMat);
      sleeve.position.set(0, -0.09, 0);
      sleeve.castShadow = true;
      shoulder.add(sleeve);

      const forearm = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.24, 0.13), skinMat);
      forearm.position.set(0, -0.3, 0);
      forearm.castShadow = true;
      shoulder.add(forearm);

      const handSocket = new THREE.Group();
      handSocket.position.set(0, -0.42, 0.03);
      shoulder.add(handSocket);

      return { shoulder, sleeve, handSocket };
    };

    const leftArm = createArm(-1);
    const rightArm = createArm(1);

    const rig = {
      root,
      mountSocket,
      riderGroup,
      pelvis,
      leftHip,
      rightHip,
      waist,
      torsoGroup,
      chest,
      collar,
      buckle,
      hipMesh,
      capePivot,
      headGroup,
      headSocket,
      leftShoulder: leftArm.shoulder,
      rightShoulder: rightArm.shoulder,
      leftSleeve: leftArm.sleeve,
      rightSleeve: rightArm.sleeve,
      leftHand: leftArm.handSocket,
      rightHand: rightArm.handSocket,
      mountRig: null,
      firstPersonHiddenParts: [torsoGroup, headGroup, capePivot],
    };

    this.applyAppearanceToRig(rig, appearance);
    return rig;
  }

  /**
   * Live hot-swap outfits, helmets, capes, mainHand/offHand props, and mounts on an existing rig!
   */
  applyAppearanceToRig(rig, appearance = {}) {
    const chestMat = this.mat(appearance.chestColor || '#6f8299', { roughness: 0.68, metalness: 0.2 });
    const trimMat = this.mat(appearance.trimColor || '#c89d54', { roughness: 0.45, metalness: 0.45 });
    const legMat = this.mat(appearance.legsColor || '#4a433b', { roughness: 0.8 });

    rig.chest.material = chestMat;
    rig.leftSleeve.material = chestMat;
    rig.rightSleeve.material = chestMat;
    rig.collar.material = trimMat;
    rig.buckle.material = trimMat;
    rig.hipMesh.material = legMat;
    rig.leftHip.children[0].material = legMat;
    rig.rightHip.children[0].material = legMat;

    // Cape
    rig.capePivot.clear();
    if (appearance.capeColor) {
      const capeMesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.44, 0.72, 0.04),
        this.mat(appearance.capeColor, { roughness: 0.85 })
      );
      capeMesh.position.set(0, -0.34, -0.03);
      capeMesh.rotation.x = 0.14;
      capeMesh.castShadow = true;
      rig.capePivot.add(capeMesh);
    }

    // Headgear / Hair
    rig.headSocket.clear();
    rig.headSocket.add(this.createHeadgearMesh(appearance.headModel, appearance.headColor, appearance.trimColor));

    // Right Hand (MainHand weapon or tool)
    rig.rightHand.clear();
    if (appearance.mainHandModel) {
      const prop = this.createHandProp(appearance.mainHandModel, appearance.mainHandColor);
      rig.rightHand.add(prop);
      this._tryUpgradeWithGlb(appearance.mainHandModel, rig.rightHand);
    }

    // Left Hand (OffHand shield or spell tome)
    rig.leftHand.clear();
    if (appearance.offHandModel) {
      const prop = this.createHandProp(appearance.offHandModel, appearance.offHandColor);
      rig.leftHand.add(prop);
      this._tryUpgradeWithGlb(appearance.offHandModel, rig.leftHand);
    }

    // Mount (Sturdy Transport Ox or Swift Riding Steed)
    rig.mountSocket.clear();
    rig.mountRig = null;
    if (appearance.mountModel) {
      const mountRig = this.createMountRig(appearance.mountModel, appearance.mountColor);
      rig.mountSocket.add(mountRig.root);
      rig.mountRig = mountRig;
      rig.riderGroup.position.y = mountRig.saddleY;
      rig.leftHip.rotation.x = -0.65;
      rig.rightHip.rotation.x = -0.65;
      rig.leftHip.rotation.z = 0.32;
      rig.rightHip.rotation.z = -0.32;
    } else {
      rig.riderGroup.position.y = 0;
      rig.leftHip.rotation.set(0, 0, 0);
      rig.rightHip.rotation.set(0, 0, 0);
    }
  }

  async _tryUpgradeWithGlb(modelId, container) {
    const glb = await this.loadGlbIfPresent(modelId);
    if (glb && container) {
      container.clear();
      container.add(glb);
    }
  }

  createHeadgearMesh(modelId, color, trimColor) {
    const g = new THREE.Group();
    if (!modelId) {
      // Stylized low-poly hair cap
      const hair = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.21, 0),
        this.mat('#4a3525', { roughness: 0.9 })
      );
      hair.position.set(0, 0.05, -0.02);
      hair.scale.set(1, 0.72, 1.05);
      g.add(hair);
      return g;
    }

    if (modelId === 'helm_crown') {
      const band = new THREE.Mesh(
        new THREE.CylinderGeometry(0.21, 0.2, 0.11, 8),
        this.mat('#f0c451', { roughness: 0.3, metalness: 0.8 })
      );
      band.position.y = 0.09;
      g.add(band);
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        const spike = new THREE.Mesh(
          new THREE.ConeGeometry(0.045, 0.12, 4),
          this.mat('#ffd666', { roughness: 0.3, metalness: 0.85 })
        );
        spike.position.set(Math.sin(a) * 0.18, 0.19, Math.cos(a) * 0.18);
        g.add(spike);
      }
      return g;
    }

    if (modelId === 'helm_antler') {
      const hood = new THREE.Mesh(
        new THREE.ConeGeometry(0.24, 0.28, 6),
        this.mat(color || '#3b7550')
      );
      hood.position.set(0, 0.1, -0.02);
      g.add(hood);
      const antlerMat = this.mat('#d9c7a3', { roughness: 0.7 });
      for (const side of [-1, 1]) {
        const branch = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.28, 0.05), antlerMat);
        branch.position.set(side * 0.2, 0.22, 0.02);
        branch.rotation.z = -side * 0.45;
        const tine = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.15, 0.04), antlerMat);
        tine.position.set(side * 0.27, 0.28, 0.08);
        tine.rotation.x = 0.4;
        g.add(branch, tine);
      }
      return g;
    }

    if (modelId === 'helm_cowl') {
      const cowl = new THREE.Mesh(
        new THREE.ConeGeometry(0.25, 0.32, 6),
        this.mat(color || '#2f6b8a')
      );
      cowl.position.set(0, 0.11, -0.02);
      g.add(cowl);
      return g;
    }

    // Default Plate Helm + Crest
    const dome = new THREE.Mesh(
      new THREE.CylinderGeometry(0.2, 0.22, 0.24, 7),
      this.mat(color || '#8b9bb0', { roughness: 0.4, metalness: 0.65 })
    );
    dome.position.y = 0.06;
    const crest = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.1, 0.34),
      this.mat(trimColor || '#d9a74a', { roughness: 0.4, metalness: 0.6 })
    );
    crest.position.set(0, 0.19, 0);
    g.add(dome, crest);
    return g;
  }

  /**
   * Procedural low-poly weapons, shields, spellbooks, and gathering tools for hand sockets.
   */
  createHandProp(modelId, color) {
    const g = new THREE.Group();
    const woodMat = this.mat('#6e4b2e', { roughness: 0.85 });
    const metalMat = this.mat(color || '#cfd8e3', { roughness: 0.35, metalness: 0.72 });
    const goldMat = this.mat('#d9a74a', { roughness: 0.4, metalness: 0.65 });

    if (modelId === 'shield_buckler') {
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.07, 8), metalMat);
      disc.rotation.z = Math.PI / 2;
      disc.position.set(-0.08, 0.04, 0.05);
      const boss = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.1, 6), goldMat);
      boss.rotation.z = Math.PI / 2;
      boss.position.set(-0.13, 0.04, 0.05);
      disc.castShadow = true;
      g.add(disc, boss);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (modelId === 'tome_codex') {
      const book = new THREE.Mesh(
        new THREE.BoxGeometry(0.1, 0.28, 0.22),
        this.mat(color || '#3d8ea8', { roughness: 0.6, emissive: '#194d5e' })
      );
      book.position.set(-0.06, 0.02, 0.1);
      g.add(book);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (
      modelId === 'staff_ember' ||
      modelId === 'staff_verdant' ||
      modelId === 'staff_lifebloom' ||
      modelId === 'staff_glacial'
    ) {
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.03, 1.55, 6), woodMat);
      shaft.rotation.x = Math.PI / 2;
      shaft.position.set(0, 0, 0.35);
      shaft.castShadow = true;
      const gemColor =
        modelId === 'staff_ember'
          ? '#ff6a2b'
          : modelId === 'staff_glacial'
            ? '#5ce1e6'
            : modelId === 'staff_lifebloom'
              ? '#54f09d'
              : '#4ee089';
      const orb = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.15, 0),
        this.mat(gemColor, { roughness: 0.25, emissive: gemColor })
      );
      orb.position.set(0, 0, 1.16);
      g.add(shaft, orb);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (modelId === 'daggers_nightblade') {
      const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.18, 6), woodMat);
      grip.rotation.x = Math.PI / 2;
      const blade = new THREE.Mesh(
        new THREE.ConeGeometry(0.055, 0.56, 4),
        this.mat('#9b5de5', { roughness: 0.28, metalness: 0.65, emissive: '#6e2db8' })
      );
      blade.rotation.x = Math.PI / 2;
      blade.position.z = 0.36;
      blade.castShadow = true;
      g.add(grip, blade);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (modelId === 'bow_whisper') {
      const limbTop = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.035, 0.62, 5), woodMat);
      limbTop.position.set(0, 0.28, 0.14);
      limbTop.rotation.x = -0.32;
      const limbBot = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.025, 0.62, 5), woodMat);
      limbBot.position.set(0, -0.28, 0.14);
      limbBot.rotation.x = 0.32;
      const string = new THREE.Mesh(
        new THREE.CylinderGeometry(0.006, 0.006, 1.05, 4),
        this.mat('#e5dfd3')
      );
      string.position.set(0, 0, 0.03);
      g.add(limbTop, limbBot, string);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (modelId?.startsWith('tool_axe')) {
      const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.75, 6), woodMat);
      handle.rotation.x = Math.PI / 2;
      handle.position.z = 0.24;
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.26, 0.18), metalMat);
      head.position.set(0, -0.06, 0.54);
      g.add(handle, head);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (modelId?.startsWith('tool_pickaxe')) {
      const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.78, 6), woodMat);
      handle.rotation.x = Math.PI / 2;
      handle.position.z = 0.25;
      const pick = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.44, 0.08), metalMat);
      pick.position.set(0, 0, 0.58);
      g.add(handle, pick);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    if (modelId === 'tool_rod') {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.028, 1.55, 5), woodMat);
      pole.rotation.x = Math.PI / 2 - 0.25;
      pole.position.set(0, 0.18, 0.65);
      const bobber = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.055, 0),
        this.mat('#e6493a', { emissive: '#7a1c14' })
      );
      bobber.position.set(0, -0.25, 1.35);
      g.add(pole, bobber);
      this._tryUpgradeWithGlb(modelId, g);
      return g;
    }

    // Sword or 2H Sunsteel Greatsword
    const isGreat = modelId === 'greatsword_sunsteel';
    const bladeLen = isGreat ? 1.25 : 0.82;
    const bladeWidth = isGreat ? 0.14 : 0.09;
    const hilt = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.24, 6), woodMat);
    hilt.rotation.x = Math.PI / 2;
    const guard = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.06, 0.06), goldMat);
    guard.position.z = 0.12;
    const blade = new THREE.Mesh(
      new THREE.BoxGeometry(bladeWidth, 0.035, bladeLen),
      isGreat ? this.mat('#f5c356', { roughness: 0.28, metalness: 0.8, emissive: '#593b08' }) : metalMat
    );
    blade.position.z = 0.14 + bladeLen * 0.5;
    blade.castShadow = true;
    g.add(hilt, guard, blade);
    this._tryUpgradeWithGlb(modelId, g);
    return g;
  }

  /**
   * Anatomically distinct 4-legged Sturdy Transport Ox (with horns & side cargo packs) and Swift Riding Steed!
   */
  createMountRig(modelId, color) {
    const root = new THREE.Group();
    const isOx = modelId === 'mount_ox';
    const coatMat = this.mat(color || (isOx ? '#6e4e37' : '#a8703e'), { roughness: 0.84 });
    const saddleMat = this.mat('#3d291a', { roughness: 0.78 });
    const packMat = this.mat('#bfa57d', { roughness: 0.88 });
    const hornMat = this.mat('#e8dec8', { roughness: 0.5 });

    const bodyW = isOx ? 0.82 : 0.56;
    const bodyH = isOx ? 0.68 : 0.56;
    const bodyL = isOx ? 1.52 : 1.42;
    const bodyY = isOx ? 0.76 : 0.82;

    const body = new THREE.Mesh(new THREE.BoxGeometry(bodyW, bodyH, bodyL), coatMat);
    body.position.set(0, bodyY, 0);
    body.castShadow = true;
    root.add(body);

    const saddle = new THREE.Mesh(new THREE.BoxGeometry(bodyW + 0.08, 0.12, 0.56), saddleMat);
    saddle.position.set(0, bodyY + bodyH * 0.5 + 0.02, -0.05);
    root.add(saddle);

    if (isOx) {
      // Heavy Transport Ox side cargo packs + broad horned head!
      for (const side of [-1, 1]) {
        const pack = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.42, 0.68), packMat);
        pack.position.set(side * (bodyW * 0.5 + 0.11), bodyY + 0.06, -0.08);
        pack.castShadow = true;
        root.add(pack);
      }
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.46, 0.48), coatMat);
      head.position.set(0, bodyY + 0.14, bodyL * 0.5 + 0.2);
      head.castShadow = true;
      root.add(head);

      for (const side of [-1, 1]) {
        const horn = new THREE.Mesh(new THREE.ConeGeometry(0.065, 0.36, 5), hornMat);
        horn.position.set(side * 0.34, bodyY + 0.34, bodyL * 0.5 + 0.24);
        horn.rotation.z = -side * 0.9;
        horn.rotation.x = 0.25;
        root.add(horn);
      }
    } else {
      // Sleek Riding Steed arched neck & head
      const neck = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.55, 0.32), coatMat);
      neck.position.set(0, bodyY + 0.34, bodyL * 0.5 - 0.05);
      neck.rotation.x = 0.35;
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.26, 0.46), coatMat);
      head.position.set(0, bodyY + 0.55, bodyL * 0.5 + 0.18);
      head.rotation.x = 0.25;
      root.add(neck, head);
    }

    const legs = [];
    const legOffsets = [
      [-bodyW * 0.34, bodyL * 0.36],
      [bodyW * 0.34, bodyL * 0.36],
      [-bodyW * 0.34, -bodyL * 0.36],
      [bodyW * 0.34, -bodyL * 0.36],
    ];
    for (const [lx, lz] of legOffsets) {
      const pivot = new THREE.Group();
      pivot.position.set(lx, bodyY - bodyH * 0.4, lz);
      const legMesh = new THREE.Mesh(
        new THREE.BoxGeometry(isOx ? 0.19 : 0.14, bodyY - bodyH * 0.35, isOx ? 0.19 : 0.14),
        coatMat
      );
      legMesh.position.y = -(bodyY - bodyH * 0.35) * 0.5;
      legMesh.castShadow = true;
      pivot.add(legMesh);
      root.add(pivot);
      legs.push(pivot);
    }

    return {
      root,
      legs,
      saddleY: bodyY + bodyH * 0.5 - 0.62,
    };
  }

  /**
   * Procedural low-poly multi-charge resource nodes (trees, crystal ore veins, shimmering fish pools).
   */
  createNodeModel(nodeData) {
    const group = new THREE.Group();
    const activeGroup = new THREE.Group();
    const depletedGroup = new THREE.Group();
    group.add(activeGroup, depletedGroup);

    const id = nodeData.modelId || '';
    if (id.includes('birch') || id.includes('oak')) {
      const isOak = id.includes('oak');
      const trunkColor = isOak ? '#5c4028' : '#d8d2c5';
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(isOak ? 0.32 : 0.2, isOak ? 0.44 : 0.28, isOak ? 1.8 : 1.5, 6),
        this.mat(trunkColor)
      );
      trunk.position.y = isOak ? 0.9 : 0.75;
      trunk.castShadow = true;
      activeGroup.add(trunk);

      const leafMat = this.mat(nodeData.color || '#5ca358');
      const c1 = new THREE.Mesh(new THREE.DodecahedronGeometry(isOak ? 1.35 : 0.95, 0), leafMat);
      c1.position.y = isOak ? 2.3 : 1.9;
      c1.castShadow = true;
      const c2 = new THREE.Mesh(new THREE.DodecahedronGeometry(isOak ? 0.95 : 0.7, 0), leafMat);
      c2.position.set(0.35, isOak ? 3.0 : 2.5, -0.2);
      c2.castShadow = true;
      activeGroup.add(c1, c2);

      const stump = new THREE.Mesh(
        new THREE.CylinderGeometry(0.28, 0.36, 0.42, 6),
        this.mat(trunkColor)
      );
      stump.position.y = 0.21;
      depletedGroup.add(stump);
    } else if (id.includes('copper') || id.includes('sunsteel') || id.includes('shadow')) {
      const isSun = id.includes('sunsteel');
      const isShadow = id.includes('shadow');
      const rock = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.95, 0),
        this.mat(isShadow ? '#2f2938' : '#5d6368', { roughness: 0.92 })
      );
      rock.position.y = 0.55;
      rock.scale.set(1.2, 0.75, 1.1);
      rock.castShadow = true;
      group.add(rock);

      const oreMat = this.mat(nodeData.color || (isShadow ? '#8b5cf6' : '#c97942'), {
        roughness: isShadow ? 0.22 : 0.3,
        metalness: isShadow ? 0.45 : 0.75,
        emissive: isShadow ? '#4c1d95' : isSun ? '#8a5808' : '#3a1d08',
      });
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        const crystal = new THREE.Mesh(new THREE.OctahedronGeometry(isShadow ? 0.32 : 0.28, 0), oreMat);
        crystal.position.set(Math.sin(a) * 0.55, 0.72 + (i % 2) * 0.22, Math.cos(a) * 0.55);
        crystal.rotation.set(a, i, 0.4);
        crystal.castShadow = true;
        activeGroup.add(crystal);
      }
      if (nodeData.modelId) this._tryUpgradeWithGlb(nodeData.modelId, activeGroup);
    } else {
      // Shimmering Fishing Pool
      const ring = new THREE.Mesh(
        new THREE.CylinderGeometry(1.45, 1.45, 0.06, 12),
        this.mat(nodeData.color || '#3d94c4', { roughness: 0.2, opacity: 0.82 })
      );
      ring.position.y = 0.04;
      group.add(ring);

      const ripple = new THREE.Mesh(
        new THREE.RingGeometry(0.45, 0.62, 12),
        this.mat('#d9f3ff', { emissive: '#5db8e6', opacity: 0.85 })
      );
      ripple.rotation.x = -Math.PI / 2;
      ripple.position.y = 0.08;
      activeGroup.add(ripple);

      const fishMat = this.mat(id.includes('golden') ? '#f5b942' : '#2a5a75');
      for (let i = 0; i < 2; i++) {
        const fish = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.38, 4), fishMat);
        fish.rotation.x = Math.PI / 2;
        fish.position.set(i === 0 ? 0.45 : -0.45, 0.07, i === 0 ? 0.2 : -0.25);
        activeGroup.add(fish);
      }
    }

    return { root: group, activeGroup, depletedGroup };
  }

  /**
   * Procedural low-poly mobs & Raid Bosses (`obsidian_warden`, `dread_warlord`).
   */
  createMobRig(mobData) {
    if (mobData.modelId === 'mob_boar') {
      const root = new THREE.Group();
      const furMat = this.mat(mobData.color || '#7a5338');
      const tuskMat = this.mat('#efe6d5');
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.52, 1.05), furMat);
      body.position.y = 0.54;
      body.castShadow = true;
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.4, 0.44), furMat);
      head.position.set(0, 0.52, 0.62);
      for (const s of [-1, 1]) {
        const tusk = new THREE.Mesh(new THREE.ConeGeometry(0.045, 0.2, 4), tuskMat);
        tusk.position.set(s * 0.2, 0.46, 0.84);
        tusk.rotation.x = 0.6;
        root.add(tusk);
      }
      const legs = [];
      for (const [lx, lz] of [[-0.2, 0.34], [0.2, 0.34], [-0.2, -0.34], [0.2, -0.34]]) {
        const p = new THREE.Group();
        p.position.set(lx, 0.32, lz);
        const m = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.32, 0.14), furMat);
        m.position.y = -0.16;
        p.add(m);
        root.add(p);
        legs.push(p);
      }
      root.add(body, head);
      return { kind: 'quadruped', root, legs };
    }

    if (mobData.modelId === 'mob_dummy') {
      const root = new THREE.Group();
      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.11, 0.14, 1.5, 6),
        this.mat('#6e4b2e')
      );
      post.position.y = 0.75;
      const barrel = new THREE.Mesh(
        new THREE.CylinderGeometry(0.32, 0.3, 0.68, 7),
        this.mat('#c9a66b')
      );
      barrel.position.y = 1.05;
      barrel.castShadow = true;
      const cross = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.12, 0.12), this.mat('#6e4b2e'));
      cross.position.y = 1.24;
      const head = new THREE.Mesh(new THREE.DodecahedronGeometry(0.22, 0), this.mat('#d9bc8a'));
      head.position.y = 1.6;
      root.add(post, barrel, cross, head);
      return { kind: 'dummy', root, barrel };
    }

    if (mobData.modelId === 'mob_warden_boss') {
      const accent = mobData.color || '#39c6d6';
      const rig = this.createHumanoidRig({
        chestColor: '#232b36',
        trimColor: accent,
        legsColor: '#192028',
        headModel: 'helm_crown',
        headColor: accent,
        capeColor: accent,
        mainHandModel: 'greatsword_sunsteel',
      });
      // Add glowing core on chest
      const core = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.16, 0),
        this.mat(accent, { roughness: 0.2, emissive: accent })
      );
      core.position.set(0, 0.34, 0.2);
      rig.torsoGroup.add(core);
      rig.root.scale.setScalar(mobData.scale || 1.85);
      return { kind: 'humanoid', rig, root: rig.root };
    }

    // Humanoid bandit / gladiator / cultist / reaver
    const isCultist = mobData.modelId === 'mob_cultist';
    const isGlad = mobData.modelId === 'mob_gladiator';
    const isReaver = mobData.modelId === 'mob_reaver';
    const rig = this.createHumanoidRig({
      chestColor: mobData.color || '#9e372f',
      trimColor: isGlad ? '#f0c14b' : isReaver ? '#b084f5' : '#403833',
      legsColor: '#38302b',
      headModel: isCultist || isReaver ? 'helm_cowl' : isGlad ? 'helm_plate' : null,
      headColor: mobData.color,
      mainHandModel: isCultist
        ? 'staff_ember'
        : isReaver
        ? 'daggers_nightblade'
        : isGlad
        ? 'greatsword_sunsteel'
        : 'sword_broadiron',
      offHandModel: isReaver
        ? 'daggers_nightblade'
        : !isCultist && !isGlad
        ? 'shield_buckler'
        : null,
    });
    if (mobData.scale) rig.root.scale.setScalar(mobData.scale);
    return { kind: 'humanoid', rig, root: rig.root };
  }

  /**
   * Procedural NPC & Crafting Station props (Forge Anvil, Workbench, Campfire, Bank Chest).
   */
  createNpcRig(npcData) {
    const group = new THREE.Group();
    const roleMap = {
      banker: { headModel: 'helm_crown', mainHandModel: 'tome_codex', capeColor: '#bf8f2c' },
      crafter: {
        mainHandModel:
          npcData.stationType === 'forge'
            ? 'tool_pickaxe'
            : npcData.stationType === 'workbench'
            ? 'tool_axe'
            : null,
      },
      merchant: { headModel: 'helm_cowl', capeColor: '#8c3b2b' },
      portal_master: {
        headModel: 'helm_plate',
        mainHandModel: 'greatsword_sunsteel',
        capeColor: '#b53228',
      },
    };
    const preset = roleMap[npcData.role] || {};
    const rig = this.createHumanoidRig({
      chestColor: npcData.color || '#c9963b',
      trimColor: '#e8c468',
      legsColor: '#3f3730',
      ...preset,
    });
    group.add(rig.root);

    // Adjacent visual station prop!
    if (npcData.stationType === 'forge') {
      const anvil = new THREE.Mesh(
        new THREE.BoxGeometry(0.9, 0.62, 0.52),
        this.mat('#3d434a', { roughness: 0.4, metalness: 0.75 })
      );
      anvil.position.set(1.3, 0.31, 0.5);
      anvil.castShadow = true;
      const coals = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.35, 0),
        this.mat('#ff6224', { emissive: '#ff4800' })
      );
      coals.position.set(-1.3, 0.35, 0.4);
      group.add(anvil, coals);
    } else if (npcData.stationType === 'workbench') {
      const table = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.74, 0.7), this.mat('#8c6239'));
      table.position.set(1.35, 0.37, 0.4);
      table.castShadow = true;
      group.add(table);
    } else if (npcData.stationType === 'campfire') {
      const fire = new THREE.Mesh(
        new THREE.ConeGeometry(0.45, 0.75, 6),
        this.mat('#ff7b29', { emissive: '#ff5100' })
      );
      fire.position.set(1.2, 0.38, 0.6);
      group.add(fire);
    } else if (npcData.role === 'banker') {
      const chest = new THREE.Mesh(
        new THREE.BoxGeometry(0.95, 0.65, 0.6),
        this.mat('#704d29')
      );
      chest.position.set(1.25, 0.33, 0.4);
      const trim = new THREE.Mesh(
        new THREE.BoxGeometry(0.99, 0.14, 0.64),
        this.mat('#e6b84c', { metalness: 0.75, roughness: 0.3 })
      );
      trim.position.set(1.25, 0.52, 0.4);
      group.add(chest, trim);
    }

    return { root: group, rig };
  }

  /**
   * Procedural tied leather LootBag pouch (with optional `/assets/models/loot_bag.glb` drop-in).
   */
  createLootBagModel(bagData = {}) {
    const group = new THREE.Group();
    const sackMat = this.mat('#7d5432', { roughness: 0.88 });
    const tieMat = this.mat('#3d2817', { roughness: 0.8 });
    const gleamMat = this.mat('#f2c14e', { roughness: 0.25, metalness: 0.7, emissive: '#c48f1f' });

    const body = new THREE.Mesh(new THREE.DodecahedronGeometry(0.42, 0), sackMat);
    body.position.y = 0.34;
    body.scale.set(1.15, 0.85, 1.05);
    body.castShadow = true;

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.24, 0.22, 6), tieMat);
    neck.position.y = 0.68;
    neck.castShadow = true;

    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.14, 0.14, 6), sackMat);
    collar.position.y = 0.8;

    const gleam = new THREE.Mesh(new THREE.OctahedronGeometry(0.12, 0), gleamMat);
    gleam.position.set(0, 1.05, 0);

    group.add(body, neck, collar, gleam);
    this._tryUpgradeWithGlb(bagData.modelId || 'loot_bag', group);
    return group;
  }

  /**
   * Procedural stone/timber travel gate arch for physical zone portals & Caravan Gates.
   */
  createPortalArchModel(portalData = {}) {
    const group = new THREE.Group();
    const accentColor = portalData.color || '#8c6239';
    const stoneMat = this.mat('#5d5852', { roughness: 0.88 });
    const accentMat = this.mat(accentColor, {
      roughness: 0.35,
      metalness: 0.25,
      emissive: accentColor,
    });

    const span = portalData.allowsCargo ? 2.4 : 1.7;
    const height = portalData.allowsCargo ? 4.0 : 3.6;

    for (const side of [-1, 1]) {
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.75, height, 0.75), stoneMat);
      pillar.position.set(side * span, height * 0.5, 0);
      pillar.castShadow = true;
      pillar.receiveShadow = true;
      group.add(pillar);
    }

    const lintel = new THREE.Mesh(
      new THREE.BoxGeometry(span * 2 + 1.1, 0.65, 0.9),
      stoneMat
    );
    lintel.position.set(0, height + 0.2, 0);
    lintel.castShadow = true;
    group.add(lintel);

    const banner = new THREE.Mesh(
      new THREE.BoxGeometry(span * 1.6, 0.35, 0.2),
      accentMat
    );
    banner.position.set(0, height - 0.35, 0);
    group.add(banner);

    const rune = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.32, 0),
      accentMat
    );
    rune.position.set(0, height + 0.9, 0);
    group.add(rune);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(Math.max(1.2, span - 0.5), span, 20),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(accentColor),
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.45,
      })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.05;
    group.add(ring);

    return group;
  }
}
