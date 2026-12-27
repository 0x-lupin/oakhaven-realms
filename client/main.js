import { RegistryHub } from 'shared/core/Registry.js';
import { GameClient } from './core/GameClient.js';

async function fetchJson(relPath) {
  const url = new URL(relPath, import.meta.url).href;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed loading ${relPath}: HTTP ${res.status}`);
  return res.json();
}

async function boot() {
  const bootStatus = document.getElementById('boot-status');
  try {
    const [items, skills, nodes, recipes, mobs, npcs, zones, gameplay] = await Promise.all([
      fetchJson('./shared/data/items.json'),
      fetchJson('./shared/data/skills.json'),
      fetchJson('./shared/data/nodes.json'),
      fetchJson('./shared/data/recipes.json'),
      fetchJson('./shared/data/mobs.json'),
      fetchJson('./shared/data/npcs.json'),
      fetchJson('./shared/data/zones.json'),
      fetchJson('./shared/data/gameplay.json'),
    ]);

    const registry = new RegistryHub().hydrate({
      items,
      skills,
      nodes,
      recipes,
      mobs,
      npcs,
      zones,
      gameplay,
    });

    const client = new GameClient({ registry });
    window.__OAKHAVEN_CLIENT__ = client;
    await client.start();

    const splash = document.getElementById('boot-overlay');
    if (splash) splash.hidden = true;
  } catch (err) {
    console.error('[Boot Error]', err);
    if (bootStatus) {
      bootStatus.textContent = `Failed to load realm data: ${err.message}`;
    }
  }
}

boot();
