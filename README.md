# Oakhaven Realms

A **multiplayer-first, classless, low-poly Three.js sandbox MMORPG** inspired by *Albion Online* and *RuneScape*, built with pure HTML/CSS/JS (native ES Modules, no Vite, no TypeScript), Three.js, an authoritative Node.js ECS server, Firebase Authentication (Google Sign-In), Cloud Firestore Enterprise, and Google Cloud Run.

## Highlights

- **Classless RPG ("You Are What You Wear"):** Stats, Item Power (IP) with zone soft-caps, 6-slot active skill hotbar, tool bonuses, and 3D equipment/cosmetic appearances are computed dynamically from equipped gear in [`LoadoutResolver.js`](shared/rules/LoadoutResolver.js).
- **Strictly Data-Driven Architecture:** Lightweight ECS ([`ECS.js`](shared/core/ECS.js)), decoupled [`EventBus.js`](shared/core/EventBus.js), and validated immutable JSON registries in [`shared/data/`](shared/data/) (`gameplay.json`, `items.json`, `skills.json`, `nodes.json`, `recipes.json`, `mobs.json`, `npcs.json`, `zones.json`).
- **3D Low-Poly Engine + `.glb` Drop-In Support:** [`AssetManager.js`](client/core/AssetManager.js) automatically loads `/assets/models/<modelId>.glb` files when present and falls back to hierarchical flat-shaded low-poly rigs (pelvis → hip-pivoted legs → waist-pivoted torso → shoulder-pivoted arms with `leftHand`/`rightHand` sockets, animated 4-legged Ox & Steed mounts, physical zone portals/gates, and ground `LootBag` meshes).
- **Seamless 3rd-Person ↔ 1st-Person Camera & Unified Controls:** Smooth orbit camera that transitions into first-person when zoomed all the way in (scroll wheel or pinch), with unified Desktop (`WASD` + Mouse) and Mobile/Tablet (virtual joystick + touch look + pinch zoom) controls.
- **Cozy Life Skills, Economy & PvPvE Combat:**
  - Multi-charge gathering & fishing nodes with animations, XP curves, and leveling (`1–99`)
  - Station-proximity crafting with Albion-style City Resource Return Rate (RRR)
  - Location-keyed city banks, weightless Bank Notes, two-tier active/passive hauling weight (Transport Ox vs. bags), physical Caravan Gate hauling contracts, and two-phase atomic P2P trading (`request` → `accept` → `offer` → `confirm`)
  - Composable live zone rules (`safe`, `flagged`, `arena`, `siege`), collision-stepped homing dashes (`stepDash`), skillshot projectiles, ground AoE telegraphs, DoT/HoT/CC status effects (`isPurgeable`/`isCleanseable`), data-driven death `LootBag` drops (`safe` / `knockdown` / `partial_loot` / `full_loot`) with killer/party priority windows, invite-verified co-op raid parties with mid-encounter difficulty lockout, and admin-verified City Siege events
- **Authoritative Anti-Cheat & Security Hardening:**
  - Server-authoritative simulation (`20 Hz`) with per-session multi-bucket token-bucket rate limiting ([`RateLimiter.js`](server/network/RateLimiter.js)) across WebSocket and HTTP RPC sessions
  - Two-phase P2P trade escrow with item aggregation (anti-dupe), tradeability/cargo enforcement, and proximity/zone/death auto-cancellation
  - Combat-lock travel and PvP-unflag enforcement, physical portal/gate proximity enforcement for cargo haulers, and obstacle/bounds substep collision for homing dashes
  - Server-verified Firebase Auth (`verifyIdToken`) admin allowlist via `ADMIN_UIDS` / `ADMIN_EMAILS` (requiring verified email) for City Siege control
- **Cloud Persistence & Accounts:** Google Sign-In via Firebase Auth (verified server-side via Firebase Admin SDK `verifyIdToken`), server-authoritative character saves in Cloud Firestore (`characters/{uid}`), and an in-game Adventurer Journal & public Oakhaven Tavern Board (`adventurerNotes`) protected by hardened `firestore.rules`.
- **Dual-Transport Networking:** Native RFC 6455 WebSocket server ([`WebSocketServer.js`](server/network/WebSocketServer.js)) with delta-compressed snapshots, client-side movement prediction, and automatic HTTP RPC polling fallback ([`HttpPollingBridge.js`](server/network/HttpPollingBridge.js)) with batch-size enforcement for HTTP-only proxies.

## Controls

| Input | Action |
|---|---|
| `WASD` / Virtual Joystick | Move |
| Mouse Drag / Touch Drag | Orbit Camera |
| Scroll Wheel / Pinch | Zoom (`3rd-Person` ↔ `1st-Person`) |
| `1–6` or `Q E R F C V` | Cast equipped gear skills |
| `Space` / Click Target | Gather, Fish, Claim Loot Bag, Enter Gate, or Open NPC Station |
| `Z` | Mount / Dismount Transport Ox |
| `I` / `B` | Gear, Cosmetics & Inventory |
| `K` | Skills & Crafting |
| `M` | Realm Travel & Raid Party |

## Local Development, Admin Config & Tests

```bash
npm install
npm test     # Runs 17 automated multi-client WebSocket, HTTP RPC, and anti-cheat integration tests
npm start    # Starts authoritative server on http://localhost:8080 (or PORT env var)
```

Optional environment variables for server-verified Realm Warden (admin) privileges:
- `ADMIN_UIDS` — comma-separated Firebase Auth UIDs allowed to declare/end City Sieges
- `ADMIN_EMAILS` — comma-separated verified email addresses allowed to declare/end City Sieges

## Project Layout

```text
├── shared/        # Single source of truth imported by both server and client
│   ├── core/      # ECS, EventBus, Registry, Protocol
│   ├── rules/     # Formulas (IP, RRR, XP, movement, stepDash) & LoadoutResolver
│   └── data/      # Data-driven JSON registries (gameplay, items, skills, nodes, recipes, mobs, npcs, zones)
├── server/        # Authoritative 20 Hz Node.js simulation + WebSocket/HTTP server
│   ├── network/   # WebSocketServer, HttpPollingBridge, StaticServer, RateLimiter, NetworkManager
│   ├── world/     # DataLoader, ZoneManager, FirebaseAdmin, PersistenceStore
│   └── systems/   # Movement, Equipment, Gathering, Combat, Loot, Crafting, Economy, Party, AI
├── client/        # Pure HTML/CSS/JS + Three.js ES Module client (no build step)
│   ├── core/      # GameClient, NetworkClient, FirebaseClient, AssetManager
│   ├── systems/   # CameraController, InputController, EntityRenderer
│   └── ui/        # HUDController
├── assets/        # Vendored Three.js / Firebase ESM bundles + drop-in .glb models directory
├── firestore.rules
├── firebase-blueprint.json
└── tests/integration.test.js
```
