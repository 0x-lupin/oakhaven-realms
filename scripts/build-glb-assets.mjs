#!/usr/bin/env node
/**
 * Pure Node.js glTF 2.0 Binary (.glb) Low-Poly Asset Generator (zero external dependencies).
 * Generates spec-compliant flat-shaded PBR .glb models into `assets/models/` so
 * Three.js GLTFLoader + `/api/models` load real 3D models with procedural fallback intact.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODELS_DIR = path.resolve(__dirname, '../assets/models');

function hexToRgba(hex, alpha = 1) {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  const r = Math.pow(((n >> 16) & 255) / 255, 2.2);
  const g = Math.pow(((n >> 8) & 255) / 255, 2.2);
  const b = Math.pow((n & 255) / 255, 2.2);
  return [Number(r.toFixed(4)), Number(g.toFixed(4)), Number(b.toFixed(4)), alpha];
}

function addTriangle(positions, normals, a, b, c) {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  positions.push(...a, ...b, ...c);
  normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
}

function createBoxGeometry(w, h, d, ox = 0, oy = 0, oz = 0) {
  const x0 = ox - w / 2;
  const x1 = ox + w / 2;
  const y0 = oy - h / 2;
  const y1 = oy + h / 2;
  const z0 = oz - d / 2;
  const z1 = oz + d / 2;
  const p = [
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], // front
    [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], // back
  ];
  const positions = [];
  const normals = [];
  const quads = [
    [0, 1, 2, 3], // +Z
    [4, 5, 6, 7], // -Z
    [1, 4, 7, 2], // +X
    [5, 0, 3, 6], // -X
    [3, 2, 7, 6], // +Y
    [5, 4, 1, 0], // -Y
  ];
  for (const [i0, i1, i2, i3] of quads) {
    addTriangle(positions, normals, p[i0], p[i1], p[i2]);
    addTriangle(positions, normals, p[i0], p[i2], p[i3]);
  }
  return { positions, normals };
}

function createPrismGeometry(rBot, rTop, h, sides = 6, ox = 0, oy = 0, oz = 0) {
  const y0 = oy - h / 2;
  const y1 = oy + h / 2;
  const positions = [];
  const normals = [];
  const botRing = [];
  const topRing = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    botRing.push([ox + ca * rBot, y0, oz + sa * rBot]);
    topRing.push([ox + ca * rTop, y1, oz + sa * rTop]);
  }
  const botCenter = [ox, y0, oz];
  const topCenter = [ox, y1, oz];

  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    if (rBot > 0.001 && rTop > 0.001) {
      addTriangle(positions, normals, botRing[i], botRing[j], topRing[j]);
      addTriangle(positions, normals, botRing[i], topRing[j], topRing[i]);
    } else if (rTop <= 0.001) {
      addTriangle(positions, normals, botRing[i], botRing[j], topCenter);
    } else {
      addTriangle(positions, normals, botCenter, topRing[j], topRing[i]);
    }
    if (rBot > 0.001) addTriangle(positions, normals, botCenter, botRing[j], botRing[i]);
    if (rTop > 0.001) addTriangle(positions, normals, topCenter, topRing[i], topRing[j]);
  }
  return { positions, normals };
}

function buildGlb(parts) {
  const binChunks = [];
  let byteOffset = 0;
  const bufferViews = [];
  const accessors = [];
  const materials = [];
  const primitives = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const posArr = new Float32Array(part.geo.positions);
    const normArr = new Float32Array(part.geo.normals);
    const vertCount = posArr.length / 3;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let v = 0; v < posArr.length; v += 3) {
      minX = Math.min(minX, posArr[v]);
      minY = Math.min(minY, posArr[v + 1]);
      minZ = Math.min(minZ, posArr[v + 2]);
      maxX = Math.max(maxX, posArr[v]);
      maxY = Math.max(maxY, posArr[v + 1]);
      maxZ = Math.max(maxZ, posArr[v + 2]);
    }

    const posBuf = Buffer.from(posArr.buffer);
    const posViewIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: posBuf.length,
      target: 34962,
    });
    binChunks.push(posBuf);
    byteOffset += posBuf.length;

    const normBuf = Buffer.from(normArr.buffer);
    const normViewIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: normBuf.length,
      target: 34962,
    });
    binChunks.push(normBuf);
    byteOffset += normBuf.length;

    const posAccIdx = accessors.length;
    accessors.push({
      bufferView: posViewIdx,
      componentType: 5126,
      count: vertCount,
      type: 'VEC3',
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });

    const normAccIdx = accessors.length;
    accessors.push({
      bufferView: normViewIdx,
      componentType: 5126,
      count: vertCount,
      type: 'VEC3',
    });

    const matIdx = materials.length;
    const mat = {
      name: part.name || `mat_${i}`,
      pbrMetallicRoughness: {
        baseColorFactor: hexToRgba(part.color || '#cccccc'),
        metallicFactor: part.metalness ?? 0.2,
        roughnessFactor: part.roughness ?? 0.72,
      },
    };
    if (part.emissive) {
      mat.emissiveFactor = hexToRgba(part.emissive).slice(0, 3).map((v) => Number((v * 0.65).toFixed(4)));
    }
    materials.push(mat);

    primitives.push({
      attributes: {
        POSITION: posAccIdx,
        NORMAL: normAccIdx,
      },
      material: matIdx,
    });
  }

  // Pad BIN chunk to 4-byte boundary
  const rawBin = Buffer.concat(binChunks);
  const binPad = (4 - (rawBin.length % 4)) % 4;
  const binBuffer = binPad ? Buffer.concat([rawBin, Buffer.alloc(binPad, 0)]) : rawBin;

  const gltf = {
    asset: { version: '2.0', generator: 'Oakhaven Realms Low-Poly GLB Builder' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Root', mesh: 0 }],
    meshes: [{ name: 'LowPolyAsset', primitives }],
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binBuffer.length }],
  };

  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const totalLength = 12 + 8 + jsonBuf.length + 8 + binBuffer.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);          // version 2
  header.writeUInt32LE(totalLength, 8);

  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonBuf.length, 0);
  jsonChunkHeader.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binChunkHeader = Buffer.alloc(8);
  binChunkHeader.writeUInt32LE(binBuffer.length, 0);
  binChunkHeader.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonChunkHeader, jsonBuf, binChunkHeader, binBuffer]);
}

const ASSET_SPECS = {
  sword_broadiron: [
    { name: 'grip', color: '#4a3525', roughness: 0.85, geo: createBoxGeometry(0.06, 0.24, 0.06, 0, -0.02, 0) },
    { name: 'pommel', color: '#d4a648', metalness: 0.7, roughness: 0.35, geo: createPrismGeometry(0.055, 0.04, 0.07, 6, 0, -0.15, 0) },
    { name: 'guard', color: '#c49841', metalness: 0.65, roughness: 0.4, geo: createBoxGeometry(0.32, 0.055, 0.08, 0, 0.11, 0) },
    { name: 'blade', color: '#cfd8e3', metalness: 0.68, roughness: 0.32, geo: createBoxGeometry(0.09, 0.72, 0.032, 0, 0.5, 0) },
    { name: 'tip', color: '#e2eaf2', metalness: 0.72, roughness: 0.28, geo: createPrismGeometry(0.05, 0, 0.18, 4, 0, 0.94, 0) },
  ],
  greatsword_sunsteel: [
    { name: 'grip', color: '#4f3322', roughness: 0.82, geo: createBoxGeometry(0.07, 0.34, 0.07, 0, -0.06, 0) },
    { name: 'pommel', color: '#f2b84b', metalness: 0.78, roughness: 0.3, geo: createPrismGeometry(0.07, 0.05, 0.09, 6, 0, -0.25, 0) },
    { name: 'guard', color: '#e8a838', metalness: 0.75, roughness: 0.32, geo: createBoxGeometry(0.46, 0.075, 0.1, 0, 0.13, 0) },
    { name: 'blade', color: '#f5cc6c', metalness: 0.75, roughness: 0.28, emissive: '#a86b1a', geo: createBoxGeometry(0.14, 1.05, 0.042, 0, 0.68, 0) },
    { name: 'tip', color: '#ffe08a', metalness: 0.8, roughness: 0.24, emissive: '#b5741d', geo: createPrismGeometry(0.08, 0, 0.26, 4, 0, 1.33, 0) },
  ],
  daggers_nightblade: [
    { name: 'grip', color: '#2b2038', roughness: 0.8, geo: createBoxGeometry(0.05, 0.18, 0.05, 0, -0.02, 0) },
    { name: 'guard', color: '#6b3fa0', metalness: 0.55, roughness: 0.4, geo: createBoxGeometry(0.2, 0.04, 0.06, 0, 0.08, 0) },
    { name: 'blade', color: '#9b5de5', metalness: 0.65, roughness: 0.28, emissive: '#6e2db8', geo: createPrismGeometry(0.055, 0, 0.52, 4, 0, 0.36, 0) },
  ],
  staff_lifebloom: [
    { name: 'shaft', color: '#5e4028', roughness: 0.86, geo: createPrismGeometry(0.036, 0.042, 1.55, 6, 0, 0.55, 0) },
    { name: 'crown', color: '#3b8c52', roughness: 0.65, geo: createPrismGeometry(0.14, 0.08, 0.16, 6, 0, 1.34, 0) },
    { name: 'blossom', color: '#54f09d', roughness: 0.3, emissive: '#29b36b', geo: createPrismGeometry(0.11, 0, 0.24, 6, 0, 1.5, 0) },
  ],
  staff_glacial: [
    { name: 'shaft', color: '#45596e', metalness: 0.45, roughness: 0.5, geo: createPrismGeometry(0.036, 0.042, 1.58, 6, 0, 0.56, 0) },
    { name: 'collar', color: '#90c2e7', metalness: 0.6, roughness: 0.3, geo: createPrismGeometry(0.12, 0.12, 0.1, 6, 0, 1.36, 0) },
    { name: 'spire_top', color: '#64f0f5', metalness: 0.2, roughness: 0.2, emissive: '#2eb8d6', geo: createPrismGeometry(0.12, 0, 0.32, 6, 0, 1.56, 0) },
    { name: 'spire_bot', color: '#48bfe3', metalness: 0.2, roughness: 0.25, emissive: '#1e8bb0', geo: createPrismGeometry(0, 0.12, 0.14, 6, 0, 1.33, 0) },
  ],
  shield_buckler: [
    { name: 'rim', color: '#5f738a', metalness: 0.65, roughness: 0.4, geo: createPrismGeometry(0.32, 0.32, 0.06, 8, 0, 0, 0) },
    { name: 'boss', color: '#d4a648', metalness: 0.75, roughness: 0.3, geo: createPrismGeometry(0.11, 0.04, 0.1, 6, 0, 0.04, 0) },
  ],
  loot_bag: [
    { name: 'sack', color: '#7a5434', roughness: 0.88, geo: createPrismGeometry(0.34, 0.22, 0.44, 7, 0, 0.24, 0) },
    { name: 'cinch', color: '#d9a74a', metalness: 0.55, roughness: 0.4, geo: createPrismGeometry(0.19, 0.2, 0.07, 7, 0, 0.46, 0) },
    { name: 'flare', color: '#946842', roughness: 0.85, geo: createPrismGeometry(0.16, 0.25, 0.14, 7, 0, 0.54, 0) },
  ],
  node_shadow_crystal: [
    { name: 'rock', color: '#3b3342', roughness: 0.92, geo: createPrismGeometry(0.92, 0.64, 0.52, 7, 0, 0.26, 0) },
    { name: 'shard_main', color: '#9b5de5', metalness: 0.35, roughness: 0.24, emissive: '#7636c9', geo: createPrismGeometry(0.28, 0, 1.35, 6, 0, 0.95, 0) },
    { name: 'shard_left', color: '#c77dff', metalness: 0.35, roughness: 0.26, emissive: '#8d4be0', geo: createPrismGeometry(0.19, 0, 0.88, 5, -0.36, 0.72, 0.18) },
    { name: 'shard_right', color: '#7b2cbf', metalness: 0.4, roughness: 0.28, emissive: '#5a189a', geo: createPrismGeometry(0.2, 0, 0.94, 5, 0.34, 0.74, -0.15) },
  ],
};

async function main() {
  await mkdir(MODELS_DIR, { recursive: true });
  const names = Object.keys(ASSET_SPECS);
  for (const id of names) {
    const glb = buildGlb(ASSET_SPECS[id]);
    const outPath = path.join(MODELS_DIR, `${id}.glb`);
    await writeFile(outPath, glb);
    console.log(`Generated ${id}.glb (${glb.length} bytes)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
