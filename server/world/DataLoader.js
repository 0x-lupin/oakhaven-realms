import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RegistryHub } from '../../shared/core/Registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../shared/data');

async function readJson(filename) {
  const fullPath = path.join(DATA_DIR, filename);
  const raw = await readFile(fullPath, 'utf8');
  return JSON.parse(raw);
}

/**
 * Load all shared/data/*.json files into a validated immutable RegistryHub.
 */
export async function loadRegistryHub() {
  const [items, skills, nodes, recipes, mobs, npcs, zones, gameplay] = await Promise.all([
    readJson('items.json'),
    readJson('skills.json'),
    readJson('nodes.json'),
    readJson('recipes.json'),
    readJson('mobs.json'),
    readJson('npcs.json'),
    readJson('zones.json'),
    readJson('gameplay.json'),
  ]);

  const hub = new RegistryHub();
  hub.hydrate({ items, skills, nodes, recipes, mobs, npcs, zones, gameplay });
  return hub;
}
