# T2AutoTron 2.1 - AI Coding Instructions

> **Detailed Reference & Project History**: Archived in `.github/PROJECT_REFERENCE.md` (and `.github/ARCHIVED_CAVEMAN_FIXES.md`).
> Read `.github/PROJECT_REFERENCE.md` on demand when working on **Cameras (FFmpeg/CUDA)**, **AI Vision**, **Chatterbox TTS**, **Plugin/Tooltip/Socket templates**, **Backend Engine history**, **UI Components (Dock/Favorites/Settings/Updates)**, or **HA Add-on Release/Submodule checklists**.

## ✅ Quick Pre-Edit Checklist (Ordered Most → Least Critical)
1. **State a brief plan before editing**: Before modifying any file, write a short 3–5 line plan in text covering: (a) root cause / goal, (b) exact file(s) & layer(s) to change (frontend plugin / backend engine / shared logic / test), and (c) how you'll prevent 100ms tick-loop command spam.
2. **Tick-loop safety**: Backend engine nodes tick every 100ms. Never bypass change detection (e.g., never force `shouldSend = true` without verifying the value actually changed) or you will flood Home Assistant / Zigbee every second.
3. **Check BOTH layers**: While the browser is open, **frontend plugins** (`v3_migration/backend/plugins/`) send device commands and the backend skips them. When the browser is closed, **backend engine nodes** (`v3_migration/backend/src/engine/nodes/`) take over. Trace and fix the right layer (or both when needed).
4. **Test the actual target node (reuse existing harnesses)**: Any new test must exercise the modified downstream node (e.g., `HAGenericDeviceNode`), including repeated ticks with unchanged inputs to prove no command spam. Add tests to an **existing** test file for that node and reuse its harness — do NOT build a new Rete/DOM sandbox from scratch. If a test fails 3+ times, stop and rethink the root cause instead of trial-and-error editing.
5. **Never loop on empty searches**: If a `grep` returns no matches in a file, do not repeat it on that same file — widen the search folder (e.g., `v3_migration/`) or move on.
6. **Self-review `git diff`** before finishing to verify parity, edge cases, and no unintended changes.
7. **Keep the repo clean**: Put tests in `v3_migration/backend/tests/` and do not create root-level scratch `.js` or summary `.md` files unless explicitly requested.

## 🦴 Communication Style (Caveman Explanations)
The project owner is **not a programmer**. When explaining problems, fixes, or concepts:
- Always include a short **Caveman Edition** summary in plain, jargon-free English with everyday analogies.
- State what you're about to do before diving in; use tables/bullets for scannability.
- After fixing a bug, summarize: **What broke → Why it broke → The fix → Why it works now**.

## 🏗️ Architecture & Key Paths
T2AutoTron is a visual node-based smart home automation editor (React + Vite + Rete.js v3 frontend, Node.js/Express + Socket.IO backend).
- `v3_migration/shared/logic/*.js` — Pure calculation functions shared by BOTH frontend (`window.T2SharedLogic` via `00_SharedLogicLoader.js`) and backend (`require('../../../../shared/logic')`).
- `v3_migration/backend/plugins/*.js` — **ALL** frontend node plugins live here (runtime-loaded IIFEs using `React.createElement`, NOT JSX; `00_*` infrastructure plugins load first). Never add nodes in `frontend/src/nodes/`.
- `v3_migration/backend/src/engine/nodes/*.js` — 24/7 headless backend engine node implementations (100ms tick loop).
- `v3_migration/backend/src/api/routes/` — Express REST routes.
- `v3_migration/frontend/src/` — React UI (`Editor.jsx` is protected core).
- `v3_migration/backend/tests/` — Jest test suite.

## ⚠️ CRITICAL: Frontend/Backend Priority Design (DO NOT CHANGE)
Do NOT modify without explicit user approval:
1. **Frontend controls devices** while the browser is open (sending heartbeats).
2. **Backend engine mirrors state** (`deviceStates`) but skips device commands (`shouldSkipDeviceCommands() === true`). `[HA-DEVICE-SKIP]` logs are intentional, not a bug.
3. **After 30s without heartbeat** (browser closed/asleep), backend takes over and calls `forceHsvResync()` to clear throttle state and sync colors immediately.
4. If colors/commands aren't updating while the browser is open, the bug is in **frontend plugins**, not backend skipping.

## ⚠️ Server, Logging & Git Rules
- **Server Management**: **NEVER start the server** for the user to test — they manage their own server. Only start it temporarily if *you* need to run an automated check, then stop it. Otherwise just say "restart your server and test."
- **Logging (`VERBOSE`)**: Always log errors/warnings/startup/critical mode changes. Gate ALL routine per-request, per-tick, state-sync, or command logs behind `const VERBOSE = process.env.VERBOSE_LOGGING === 'true';`.
- **Deployment Modes**: T2AutoTron runs as Desktop/Electron (`!process.env.SUPERVISOR_TOKEN`) AND as a Home Assistant Docker Add-on (`!!process.env.SUPERVISOR_TOKEN`, no `.git` folder). Never assume `.git` exists in add-on mode.
- **Git Commits**: Before every commit, run `git status` and verify **all modified code files** (plugins, engine nodes, shared logic, frontend) are staged — never commit only docs/version bumps on a `feat:`/`fix:`.
- **HA Add-on Releases**: Push the `home-assistant-addons` submodule first, update `home-assistant-addons/t2autotron/CHANGELOG.md` + `config.yaml` + `backend/package.json`, then push the parent repo (`main` and `main:stable`).

## 🔧 Key Coding Invariants
- **Device IDs**: Prefixed by source (`ha_`, `kasa_`, `hue_`, `shelly_`). Always use `normalizeDeviceId`, `stripDevicePrefix`, `isSameDevice`, `getDeviceApiInfo` from `src/devices/managers/deviceManagers.js` (backend) or `window.T2HAUtils` (frontend) — never raw `.includes()` / `===`.
- **Brightness Scale**: Backend normalizes UI state to **0–100**; HA/HSV payloads use **0–255** (Hue uses 0–254). Don't divide by 255 twice in UI components.
- **Rete.js Plugin Rules**:
  - Never call `changeCallback()` inside `data()` (triggers `engine.reset()` mid-fetch).
  - Never wrap `<RefComponent>` in extra DOM elements (breaks socket connections).
  - Access controls as direct properties (`this.controls.my_ctrl`, NOT `.get()`).
  - Update `DropdownControl` via `ctrl.values = [...]` + `ctrl.updateDropdown()` (NOT `.options`).
  - Render controls in React with `payload: control`.
  - Clean up `window.socket.on(...)` listeners in `useEffect` return (`window.socket.off(...)`).
  - Stop pointer propagation on interactive inputs (`onPointerDown: e => e.stopPropagation()`), never on socket containers.
  - Implement `serialize()` / `toJSON()` / `restore(state)` (handling both `state.properties` and `state`).
- **Node-RED Style**: Pass values through and latch outputs; do not auto-pulse unless explicitly a pulse node.
- **Do Not Start Pinned Future Features Without Approval**: Camera remaining items, AI Vision, etc. (details in `.github/PROJECT_REFERENCE.md`).

## 🧪 Development & Test Commands
```bash
# Run Jest tests
cd v3_migration/backend && npm test

# Build frontend for production (copy dist/* to backend/frontend/)
cd v3_migration/frontend && npm run build
```
