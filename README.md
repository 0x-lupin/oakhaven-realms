# Oakhaven Realms

A **multiplayer-first, classless, low-poly Three.js sandbox MMORPG** inspired by *Albion Online* and *RuneScape*, built with pure HTML/CSS/JS (native ES Modules, no Vite, no TypeScript), Three.js, an authoritative Node.js ECS server, Firebase Authentication (Google Sign-In), Cloud Firestore Enterprise, and Google Cloud Run.

## Highlights

- **Classless RPG ("You Are What You Wear"):** Stats, Item Power (IP) with zone soft-caps, 6-slot active skill hotbar, tool bonuses, and 3D equipment/cosmetic appearances are computed dynamically from equipped gear in [`LoadoutResolver.js`](shared/rules/LoadoutResolver.js).
- **Strictly Data-Driven Architecture:** Lightweight ECS ([`ECS.js`](shared/core/ECS.js)), decoupled [`EventBus.js`](shared/core/EventBus.js), and validated immutable JSON registries in [`shared/data/`](shared/data/) (`items.json`, `skills.json`, `nodes.json`, `recipes.json`, `mobs.json`, `npcs.json`, `zones.json`).
- **3D Low-Poly Engine + `.glb` Drop-In Support:** [`AssetManager.js`](client/core/AssetManager.js) automatically loads `/assets/models/<modelId>.glb` files when present and falls back to hierarchical flat-shaded low-poly rigs (pelvis → hip-pivoted legs → waist-pivoted torso → shoulder-pivoted arms with `leftHand`/`rightHand` sockets, plus animated 4-legged Ox & Steed mounts).
- **Seamless 3rd-Person ↔ 1st-Person Camera & Unified Controls:** Smooth orbit camera that transitions into first-person when zoomed all the way in (scroll wheel or pinch), with unified Desktop (`WASD` + Mouse) and Mobile/Tablet (virtual joystick + touch look + pinch zoom) controls.
- **Cozy Life Skills, Economy & PvPvE Combat:**
  - Multi-charge gathering & fishing nodes with animations, XP curves, and leveling (`1–99`)
  - Station-proximity crafting with Albion-style City Resource Return Rate (RRR)
  - Location-keyed city banks, weightless Bank Notes, two-tier active/passive hauling weight (Transport Ox vs. bags), Caravan delivery contracts, and atomic P2P trading
  - Composable live zone rules (`safe`, `flagged`, `arena`, `siege`), skillshot projectiles, ground AoE telegraphs, DoT/HoT/CC status effects (`isPurgeable`/`isCleanseable`), co-op party raid difficulty modifiers, and a live City Siege toggle
- **Cloud Persistence & Accounts:** Google Sign-In via Firebase Auth (verified server-side via Firebase Admin SDK `verifyIdToken`), server-authoritative character saves in Cloud Firestore (`characters/{uid}`), and an in-game Adventurer Journal & public Oakhaven Tavern Board (`adventurerNotes`).
- **Dual-Transport Networking:** Native RFC 6455 WebSocket server ([`WebSocketServer.js`](server/network/WebSocketServer.js)) with delta-compressed snapshots, client-side movement prediction, and automatic HTTP RPC polling fallback ([`HttpPollingBridge.js`](server/network/HttpPollingBridge.js)) for HTTP-only proxies.

## Controls

| Input | Action |
|---|---|
| `WASD` / Virtual Joystick | Move |
| Mouse Drag / Touch Drag | Orbit Camera |
| Scroll Wheel / Pinch | Zoom (`3rd-Person` ↔ `1st-Person`) |
| `1–6` or `Q E R F C V` | Cast equipped gear skills |
| `Space` / Click Node or NPC | Gather, Fish, or Open NPC Station |
| `Z` | Mount / Dismount Transport Ox |
| `I` / `B` | Gear, Cosmetics & Inventory |
| `K` | Skills & Crafting |
| `M` | Realm Travel & Raid Party |

## Local Development & Tests

```bash
npm install
npm test     # Runs 10 automated multi-client WebSocket + HTTP integration tests
npm start    # Starts authoritative server on http://localhost:8080 (or PORT env var)
```

## Project Layout

```text
├── shared/        # Single source of truth imported by both server and client
│   ├── core/      # ECS, EventBus, Registry, Protocol
│   ├── rules/     # Formulas (IP, RRR, XP, movement) & LoadoutResolver
│   └── data/      # Data-driven JSON registries (items, skills, nodes, recipes, mobs, npcs, zones)
├── server/        # Authoritative 20 Hz Node.js simulation + WebSocket/HTTP server
│   ├── network/   # WebSocketServer, HttpPollingBridge, StaticServer, NetworkManager
│   ├── world/     # DataLoader, ZoneManager, FirebaseAdmin, PersistenceStore
│   └── systems/   # Movement, Equipment, Gathering, Combat, Crafting, Economy, Party, AI
├── client/        # Pure HTML/CSS/JS + Three.js ES Module client (no build step)
│   ├── core/      # GameClient, NetworkClient, FirebaseClient, AssetManager
│   ├── systems/   # CameraController, InputController, EntityRenderer
│   └── ui/        # HUDController
├── assets/        # Vendored Three.js / Firebase ESM bundles + drop-in .glb models directory
├── firestore.rules
├── firebase-blueprint.json
└── tests/integration.test.js
```
