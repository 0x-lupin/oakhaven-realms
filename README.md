# Oakhaven Realms

[![CI](https://github.com/0x-lupin/oakhaven-realms/actions/workflows/ci.yml/badge.svg)](https://github.com/0x-lupin/oakhaven-realms/actions/workflows/ci.yml)

**Live Realm:** [https://oakhaven-realms.cloud.run](https://oakhaven-realms.cloud.run)

A **multiplayer-first, classless, low-poly Three.js sandbox MMORPG** inspired by *Albion Online* and *RuneScape*, built with pure HTML/CSS/JS (native ES Modules, no Vite, no TypeScript, zero extra runtime dependencies), Three.js, an authoritative Node.js ECS server, Firebase Authentication (Google Sign-In), Cloud Firestore Enterprise, and Google Cloud Run.

## Highlights

- **Classless RPG ("You Are What You Wear"):** Stats, Item Power (IP) with zone soft-caps, Crafting Quality Tiers (`Normal` → `Good` → `Outstanding` → `Excellent` → `Masterpiece` up to `+130 IP` / `1.26x` stats), 6-slot active skill hotbar, tool bonuses, and 3D equipment/cosmetic appearances are computed dynamically in [`LoadoutResolver.js`](shared/rules/LoadoutResolver.js).
- **Expanded Weapon Trees & Full-Loot Endgame Zone:**
  - T4 **Nightblade Twin Daggers** (Shadow Slash bleed, Smoke Vanish stealth + mob evasion, Eviscerate execute crit below 40% HP)
  - T4 **Lifebloom Elder Staff** (Thorn Lash, Living Bloom party heal + HoT, Sanctuary Pulse AoE cleanse & armor ward)
  - T4 **Glacial Spire Staff** (Ice Shard chill skillshot, Blizzard Zone AoE slow, Frozen Prison stun)
  - **Ashen Wastes** (`ashen_wastes`): full-loot open-PvP zone connected via physical Caravan Gates with T4 Shadow Crystal Veins, Ashen Waste Reavers, Ashen Dread Warlord raid boss, War Vault, Black-Market Broker, and high-risk full-loot caravan hauling contracts
- **Regional Player-Driven Auction House ([`MarketSystem.js`](server/systems/MarketSystem.js)):** Location-keyed Buy & Sell limit order books per zone with automatic price-time matching, price-improvement refunds, claimable escrow payouts, 4% market tax, and 25% territory guild tax share.
- **Guilds, Shared Vault/Treasury & Scheduled City Sieges ([`GuildSystem.js`](server/systems/GuildSystem.js), [`SiegeScheduler.js`](server/systems/SiegeScheduler.js)):**
  - Guild creation, invite-only membership, leader/officer/member ranks, shared Guild Vault & Silver Treasury, `[TAG]` nameplates, and Siege friendly-fire protection
  - Automated scheduled Territory Sieges with live guild kill scoreboards (`ServerMsg.SIEGE_STATE`) that award persistent zone Territory Ownership and regional market tax revenue on victory
- **Shared World Persistence, Economy Audit Ledger & Shard Coordinator ([`WorldStateStore.js`](server/world/WorldStateStore.js)):** Atomic Firestore `runTransaction` commits (and atomic temp-file/rename local persistence for tests) for market orders, payouts, guilds, territories, an append-only `economyLedger` audit trail, and multi-instance shard presence heartbeats surfaced on `/api/health`.
- **3D Low-Poly `.glb` Assets + Web Audio SFX & Combat Juice:**
  - Generated glTF 2.0 `.glb` assets in [`assets/models/`](assets/models/) built by [`scripts/build-glb-assets.mjs`](scripts/build-glb-assets.mjs) (`sword_broadiron`, `greatsword_sunsteel`, `daggers_nightblade`, `staff_lifebloom`, `staff_glacial`, `shield_buckler`, `loot_bag`, `node_shadow_crystal`) served via `/api/models` with automatic procedural fallback in [`AssetManager.js`](client/core/AssetManager.js)
  - Synthesized Web Audio API SFX ([`AudioManager.js`](client/core/AudioManager.js)) with HUD mute toggle, hit-flash recoil, execute crits, stealth visibility, and trauma camera shake ([`CameraController.js`](client/systems/CameraController.js))
- **Authoritative Anti-Cheat & Security Hardening:**
  - Server-authoritative simulation (`20 Hz`) with per-session token-bucket rate limiting ([`RateLimiter.js`](server/network/RateLimiter.js)), two-phase P2P trade escrow, combat-lock travel/unflag guards, physical Caravan Gate checks, substep collision dashes (`stepDash`), and verified Firebase Auth admin allowlist (`ADMIN_UIDS` / `ADMIN_EMAILS`)
  - Independently audited **5/5** [`firestore.rules`](firestore.rules) isolating all six server-authoritative collections (`worldMarketOrders`, `worldMarketPayouts`, `guilds`, `territories`, `economyLedger`, `shards`) from direct client SDK access while protecting `/characters/{uid}` and `/adventurerNotes/{noteId}`
- **Dual-Transport Networking:** Native RFC 6455 WebSocket server ([`WebSocketServer.js`](server/network/WebSocketServer.js)) with delta snapshots, client prediction, and automatic HTTP RPC polling fallback ([`HttpPollingBridge.js`](server/network/HttpPollingBridge.js)).

## Controls

| Input | Action |
|---|---|
| `WASD` / Virtual Joystick | Move |
| Mouse Drag / Touch Drag | Orbit Camera |
| Scroll Wheel / Pinch | Zoom (`3rd-Person` ↔ `1st-Person`) |
| `1–6` or `Q E R F C V` | Cast equipped gear skills |
| `Space` / Click Target | Gather, Fish, Claim Loot Bag, Enter Gate, or Open NPC Station |
| `Z` | Mount / Dismount Transport Ox |
| `I` / `B` | Gear, Quality Badges, Cosmetics & Inventory |
| `K` | Skills & Crafting |
| `M` | Realm Travel & Raid Party |

## Local Development, Asset Generation & Tests

```bash
npm install
node scripts/build-glb-assets.mjs   # Regenerate low-poly glTF 2.0 .glb assets in assets/models/
npm test                            # Runs 25 automated multi-client WebSocket, HTTP RPC, market, guild, siege & persistence tests
npm start                           # Starts authoritative server on http://localhost:8080 (or PORT env var)
```

Optional environment variables:
- `ADMIN_UIDS` — comma-separated Firebase Auth UIDs allowed to declare/end City Sieges
- `ADMIN_EMAILS` — comma-separated verified email addresses allowed to declare/end City Sieges
- `SHARD_ID` / `SHARD_ZONES` — optional shard coordinator identifier and assigned zone list

## Project Layout

```text
├── .github/workflows/ci.yml  # Automated JSON, syntax, and 25-test CI pipeline
├── shared/                   # Single source of truth imported by both server and client
│   ├── core/                 # ECS, EventBus, Registry, Protocol
│   ├── rules/                # Formulas (IP, quality tiers, RRR, XP, movement, stepDash) & LoadoutResolver
│   └── data/                 # Data-driven JSON registries (gameplay, items, skills, nodes, recipes, mobs, npcs, zones)
├── server/                   # Authoritative 20 Hz Node.js simulation + WebSocket/HTTP server
│   ├── network/              # WebSocketServer, HttpPollingBridge, StaticServer, RateLimiter, NetworkManager
│   ├── world/                # DataLoader, ZoneManager, FirebaseAdmin, PersistenceStore, WorldStateStore
│   └── systems/              # Movement, Equipment, Gathering, Combat, Loot, Crafting, Economy, Market, Guild, SiegeScheduler, Party, AI
├── client/                   # Pure HTML/CSS/JS + Three.js ES Module client (no build step)
│   ├── core/                 # GameClient, NetworkClient, FirebaseClient, AssetManager, AudioManager
│   ├── systems/              # CameraController, InputController, EntityRenderer
│   └── ui/                   # HUDController (Market, Guild, Siege, Gear, Skills, Craft, Bank, Travel, Journal)
├── scripts/                  # Zero-dependency glTF 2.0 .glb asset generator
├── assets/                   # Vendored Three.js / Firebase ESM bundles + generated .glb models
├── firestore.rules
├── firebase-blueprint.json
└── tests/integration.test.js
```
