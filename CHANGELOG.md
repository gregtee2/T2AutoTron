## [2.1.284] - 2026-12-29
### Added
- **Sub-Graph rename & resize:** Added an explicit ✏️ Rename button next to the Sub-Graph title (one click, Enter/blur to save, Esc to cancel) so renaming no longer fights double-click-to-enter, and a bottom-right ↘ drag handle to resize Sub-Graph nodes. Size is stored in `properties.width`/`height`, persisted through `serialize()`/`restore()`, and respects the height needed for exposed sockets. New Sub-Graphs now start at 240×160 instead of 200×120.

## [2.1.283] - 2026-12-29
### Fixed
- **Sub-Graph enter/exit navigation:** Added a transition lock (`subGraphTransitionRef`) and stopped double-click bubbling on the `▶ Enter Sub-Graph` button to prevent concurrent graph transitions; guarded `loadGraphData` with `programmaticMoveRef`/`loadingRef`/`window.graphLoading` so Backdrop (Group) nodes restore cleanly without blocking locked groups or dragging other nodes; verified empty canvas and deduplicated node/connection IDs before restoring; preserved boundary-mapped exposed ports on exit; refreshed backdrop captures and group navigation; and paused auto-save while inside a Sub-Graph so it cannot overwrite the main graph.

## [2.1.282] - 2026-12-29
### Fixed
- **Weather history on HA Add-on (Ingress):** Made `apiUrl()` idempotent and removed redundant `apiUrl()` calls inside `authFetch()` in `WeatherHistoryViewer.jsx` and `ForecastPanel.jsx` so requests under `/api/hassio_ingress/<token>` are no longer double-prefixed (fixes 404 in the Station History viewer on the HA add-on).

## [2.1.281] - 2026-12-29
### Added
- **Station weather history:** Save Ambient Weather readings as daily NDJSON files with persisted hourly/daily summaries, historical backfill, a history API, live socket updates, and a uPlot viewer in the 5-Day Forecast panel. Open-Meteo data is marked as fallback.
- **Weather history reliability:** Serialize writes and deduplicate by timestamp; correctly aggregate rain data, protect/cap backfill requests, and stop startup backfill when history is current.
- **Weather history viewer:** Full-screen chart modal with synchronized zoom, live mode, crosshair, rain forecast overlay, wind direction arrows, and responsive charts.

## [2.1.280] - 2026-12-28
### Fixed
- Forecast Logic: fixed stale socket listener closures, daily/hourly clobbering, shared `hourly-rain-update` crosstalk, `hourlyDayOffset` window start, and `1%` -> `100%` percentage scaling in both layers; removed unused imports in `ForecastNodes.js`.
- Rain Suspend: tracked `rain` and `hold` rising edges independently in both layers; persisted `lastRain`/`lastHold` in backend so restarts during rain do not extend suspensions; fixed default local state path to `v3_migration/Saved_Graphs`; refreshed on-screen status text live on state transitions.
- Clip Tray & Validation: kept tombstones for deleted clips so unchanged clips are not re-downloaded; shared `loadCatalog()` across poller and routes and shipped `node-catalog.json` in the add-on Dockerfile.
- Sample sprinkler clip: disconnected forecast from Rain Suspend `hold` (set `triggerMode: "rain"`) so only actual rain triggers the multi-day pause, and removed the duplicate copy in `v3_migration/tools/`.

## [2.1.279] - 2026-12-28
### Fixed
- Forecast Logic and Rain Suspend output sockets render on the right side (label-first, flex-end) instead of the left, matching all other nodes.

## [2.1.278] - 2026-12-28
### Fixed
- Insert Clip: paste function is now published when the editor initializes instead of on first keypress, so clicking a clip works immediately.

## [2.1.277] - 2026-12-28
### Added
- Forecast Logic node (browser + backend engine): precipitation-probability thresholds from the 5-Day Forecast panel's data sources (daily max over N days, hourly max over the next N hours).
- Rain Suspend node (browser + backend engine): latches a suspension for N days/hours on rain or forecast-hold rising edges; backend persists the suspension to disk across restarts.
- Insert Clip: Dock tray for agent-authored graph fragments, pasted as disconnected islands. Desktop clip relay (tools/clip-relay) + Pi-side poller with shared validation; add-on options clip_relay_url / clip_relay_token.
- Node catalog generator and fragment validator (tools/) as the authoring-time source of truth for agent-built clips.

## [2.1.267] - 2026-09-23
### Added
- Station Schedule rows: days, start and end time, speakers, station, volume, and announcement volume, sent to Audio Output through a single Program wire.
- Audio Output Program input: speakers start when their row begins and stop when it ends; lower rows win on overlaps; manual changes are kept until the next row; each row's announcement volume is used for TTS.

### Changed
- New Audio Output nodes hide per-speaker inputs (a Per-speaker inputs checkbox restores them); existing graphs keep theirs.
- Existing start-time schedules convert automatically and keep driving the Station #/Volume outputs.

### Fixed
- Backend Audio Output now receives its wired inputs, so announcements and station inputs work while the browser is closed.
- Backend Audio Output error handling no longer crashes on its own warning messages.

## [2.1.266] - 2026-09-23
### Fixed
- All-in-One Color: changing Kelvin no longer resets brightness to 255.
- All-in-One Color: Temperature, Tint, and Saturation now round-trip exactly with RGB at every brightness, not only at full brightness.
- Audio mixer no longer retries every 5 seconds forever when FFmpeg is missing; it warns once and stops, and other failures back off up to 5 minutes.
- Home Assistant power binary sensors are hidden from the Event Log.

### Changed
- README updated to match the current app (node list, features, launch steps, links).

## [2.1.265] - 2026-09-23
### Fixed
- Time of Day nodes now compute their ON/OFF state from the clock when a graph loads, instead of briefly reporting OFF and causing downstream devices to turn off and back on.
- Sunrise/Sunset nodes now recompute their state on load instead of restoring a stale ON/OFF value saved with the graph.
- Automation Trace confirms commands immediately when the device is already in the requested state, instead of waiting indefinitely.
- Home Assistant light groups and rooms are no longer recorded in the Automation Trace.

## [2.1.264] - 2026-09-23
### Fixed
- Event Log no longer shows the immediate command acknowledgement, which could report a light's pre-command state (for example a false "ON" before an OFF).
- Direct Kasa and Hue reports of a device a node just commanded through Home Assistant are no longer logged as separate external changes.
- Startup state snapshots from Kasa and Hue are no longer logged as device changes.
- Home Assistant light groups and rooms are omitted from the Event Log because their member lights are already listed.

## [2.1.263] - 2026-09-23
### Fixed
- Automation Trace now attributes browser-issued HA Generic commands to their actual source node instead of labeling them as manual UI control.
- Follow-up Home Assistant state echoes are correlated with their originating T2AutoTron command instead of appearing as separate external events.
- Opposite state changes during the correlation window remain visible as external device or integration changes.

## [2.1.262] - 2026-09-22
### Fixed
- Deleted HA Generic nodes now clean up timers and Home Assistant listeners instead of continuing to run in the background.
- Preserved zero-millisecond transitions in saved graphs and backend commands.
- Syncing a newly selected device no longer temporarily replaces the node's full device list.

## [2.1.261] - 2026-09-22
### Fixed
- HSV Control now passes through its connected HSV input, while preserving Scene HSV priority and slider fallback.
- Corrected All-in-One Color temperature/tint controls so RGB colors round-trip consistently.
- Forecast temperatures now show Celsius alongside Fahrenheit, including Home Assistant sensors configured in Celsius.

### Changed
- Refined the All-in-One Color controls and output preview without changing the HSV device-output contract.
- Improved Automation Trace readability for command targets and device confirmations.

## [2.1.196] - 2026-01-04
### Fixed
- **TTS Triple-Play Bug**: Fixed TTS playing 2-3 times per button click. Chatterbox WAV files now auto-cleanup after 30 seconds. Added `enqueue: 'replace'` to HA play_media calls.
- **TTS Stream Double-Pause**: Fixed redundant engine triggers from EventAnnouncer interval. Removed unnecessary forceStop on resume. Added 1.5s settling delay for Denon/AVR devices.
- **Frontend Editor-Active on Refresh**: Fixed backend engine taking over when frontend was open after page refresh. Now sends `editor-active` even if socket already connected.

### Changed
- Improved Denon AVR compatibility with stream resume timing

## [2.1.162] - 2026-01-01
### Fixed
- **Backend Device Control**: Devices now properly turn off in add-on mode. Fixed 4 critical discrepancies between frontend and backend:
  - Added `coerceBoolean()` to backend - now properly interprets `"false"` (string), `0`, and `null` as `false`
  - Fixed edge detection logic - now uses explicit rising/falling edge detection matching frontend behavior
  - Fixed reconcile pre-setting `lastTrigger` from device state - now lets actual input establish baseline
  - Fixed warmup period dropping commands - now queues commands during warmup and executes after

### Added
- **Inject Node Value Input**: New optional `value_in` socket allows overriding the configured payload with a dynamic value from another node's output

## [2.1.150] - 2025-12-31
### Added
- TTS Announcement node for Home Assistant media players (frontend + backend)
- Backend TTS logic tries multiple services (cloud, google, speak)

### Fixed
- deviceManagers normalization now passes through speakTTS/getMediaPlayers
- Media player dropdown bug in TTS node

### Investigated
- HomePod TTS not supported natively by HA; Apple TV can be used as a bridge
- Google Translate TTS integration present but not available as a service for HomePod

# Changelog

## [2.1.135] - 2025-12-29
### Fixed
- Lock notifications from Home Assistant now send Telegram messages for all lock state changes (locked/unlocked)
- Lock notification bug: notificationEmitter was null after HA re-init; now fixed
- Kasa bulbs now show 💡 instead of 🔌 (device.lighting detection)
### Added
- Improved device type emoji detection for Kasa devices
- Caveman summary and handoff instructions in SESSION_HANDOFF.md
### Changed
- Backend engine runs automations 24/7, browser not required

All notable changes to T2AutoTron will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.97] - 2025-12-19

### Fixed
- **HAGenericDeviceNode Auto-Refresh Removed**: Removed 30-second polling interval that was making 2,400 API calls per hour with 20 nodes. Device updates now come via Socket.IO push notifications for better performance.
- **Brightness Bar 39% Bug**: Fixed ColorBarControl and DeviceStateControl displaying 39% instead of 100% at full brightness. Issue was double normalization - backend already converts 0-255 to 0-100, but UI was dividing by 255 again.

### Changed
- **HAGenericDeviceNode HA-Only Refactor**: Simplified node to only communicate with Home Assistant. Removed ~120 lines of Kasa/Hue direct API code from `setDevicesState`, `onTrigger`, `applyHSVInput`, `fetchDeviceState`, and `handleDeviceStateUpdate`. Dedicated `KasaLightNode` and `HueLightNode` exist for direct device control.

## [2.1.95] - 2025-12-18

### Fixed
- **Engine Process Race Condition**: Fixed 5-second lag on node updates. The `processScheduled` flag was being reset before async work completed, allowing overlapping engine runs with incomplete/stale data. Now the flag stays true until all nodes are processed, preventing re-entry during async work.
- **processImmediate Re-entry**: Added `processRunning` guard to prevent overlapping immediate process calls.

## [2.1.94] - 2025-12-18

### Fixed
- **KasaLightNode Memory Leak**: Added `destroy()` method to clean up socket listener and debounce timer on node removal. Socket handler now stored as named reference for proper removal.
- **HueLightNode Memory Leak**: Added `destroy()` method to clean up debounce timer on node removal.
- **LogicGateBasePlugin Memory Leak**: Added `destroy()` method to clean up pulse mode timeout on node removal (affects AND, OR, XOR, NOT, NAND, NOR gates).

## [2.1.77] - 2025-12-18

### Fixed
- **Device Timeline Empty**: Fixed `/api/engine/logs/device-history` endpoint not finding events. The endpoint was looking for old category names (`DEVICE-CMD`, `TRIGGER`) that don't exist in current logs. Now searches for actual log categories: `HA-HSV-CHANGE`, `HA-DEVICE-SKIP`, `HA-DEVICE-SUCCESS`, `HA-DEVICE-ERROR`, etc.

## [2.1.76] - 2025-12-18

### Fixed
- **Update Button False Positive in Add-on**: The "Check for Updates" button in the HA add-on always showed "Updates available" even when on the latest version. Now correctly checks `data.hasUpdate` flag and displays appropriate message.

## [2.1.75] - 2025-12-18

### Fixed
- **HSV-Only Nodes Report as ON**: Dashboard now correctly shows HSV-only device nodes (no trigger connected) as ON when they're sending color commands. This is a display-only fix for the Debug Dashboard comparison feature.

## [2.1.74] - 2025-12-18

### Fixed
- **Device States Endpoint**: `/api/engine/device-states` now uses tracked `deviceStates` object instead of just checking trigger input, providing more accurate state reporting.

## [2.1.73] - 2025-12-18

### Added
- **Device States API Endpoint**: New `GET /api/engine/device-states` endpoint returns what the backend engine thinks each device should be (on/off, expected state). Enables comparison between engine expectations and actual HA state.
- **Debug Dashboard Enhancements**:
  - Split "Anomalies" (real problems) from "Activity Notes" (expected behavior like color cycling)
  - New "Engine vs HA Comparison" panel shows mismatches between automation intent and reality
  - Removed Node Map panel (not useful in current form)
  - Fixed variable name bug (`noEvents` → `unknown`)

## [2.1.68] - 2025-12-17

### Fixed
- **Kasa Device Discovery in Add-on**: Added `host_network: true` to add-on config so Kasa UDP broadcasts can reach devices on the local network (Docker containers are network-isolated by default)

## [2.1.67] - 2025-12-17

### Fixed
- **Null Outputs After Graph Load**: Added delayed engine processing (500ms + 1500ms) after graph load to ensure async device fetches complete before outputs are calculated

## [2.1.66] - 2025-12-17

### Fixed
- **HA Device Dropdown Timing**: Improved retry logic with RAF timing instead of fixed setTimeout, increased retries from 5 to 10, added 1-second fallback retry for slow operations

## [2.1.65] - 2025-12-17

### Fixed
- **HA Device Dropdown Race Condition**: Added `requestAnimationFrame` double-wait before updating dropdowns to ensure React components are mounted

## [2.1.64] - 2025-12-17

### Fixed
- **HA Device Dropdown Empty on Graph Load (Add-on)**: Fixed race condition where device dropdowns in HAGenericDeviceNode showed no devices after loading a saved graph
  - Added retry mechanism in `updateDeviceSelectorOptions()` - retries up to 5 times if React components haven't mounted yet
  - Added HTTP fallback in `_onGraphLoadComplete` if socket cache is empty
  - Removed duplicate random stagger delay that could delay device list by up to 2 seconds

---

## [2.1.0-beta.20] - 2025-06-13

### Added
- **Backend Engine**: Server-side automation engine for 24/7 execution
  - Automations run on the server, not in the browser - no need to keep UI open
  - 27 registered node types: Time, Logic, Color, Delay, HA devices, Hue, Kasa
  - 100ms tick loop (10Hz) with stable, tested performance
  - REST API: `/api/engine/status`, `/start`, `/stop`, `/load`, `/nodes`, `/outputs`, `/tick`
  - Socket.IO `engine-status` event for real-time UI updates
  - Loads same graph format as frontend - no conversion needed
  - 40+ label-to-name mappings for frontend graph compatibility
  - UI-only nodes (Debug, Display, Backdrop) automatically skipped
  - Critical for Home Assistant Add-on use case (container runs 24/7)

### Fixed
- **Backend Engine Routes**: Fixed require paths for engine module (3 locations)
- **Saved Graphs Path**: Fixed path resolution for loading graphs by name
- **Kasa TCP Errors**: Added error handlers to prevent offline device crashes

---

## [2.1.0-beta.19] - 2025-12-12

### Added
- **F Key Zoom Extents**: Press F to zoom and center the view to fit all nodes on the canvas
- **Timeline Color Node - Timer Loop Modes**: New "On Complete" dropdown in Timer mode
  - **Stop**: Timer stops at position 1 when complete (default, legacy behavior)
  - **Loop**: Restarts from position 0, cycles indefinitely while trigger is true
  - **Ping-Pong**: Reverses direction on complete (0→1→0→1...), great for breathing/pulsing effects
- **Timeline Color Node - Reset Button**: Click to reset playhead to starting position
- **Timeline Color Node - Output Step Interval**: Throttle HSV output updates to prevent overwhelming Home Assistant API (100ms - 5s)

### Fixed
- **Timeline Color Node**: Timer now stops when trigger becomes false or disconnected (previously kept running)
- **Timeline Color Node**: Timer continues running when node is collapsed
- **Timeline Color Node**: Cleaned up Colors section UI layout

### In Progress
- **Space+Drag Pan Mode**: Hold Space while dragging a node to pan the canvas (partially working, node position sync needs refinement)

---

## [2.1.0-beta.18] - 2025-01-14

### Fixed
- **HA Device Automation Node**: Now updates in real-time when upstream device state changes
  - Added Socket.IO listener for `device-state-update` events
  - Added 200ms UI polling for responsive updates (data() must remain pure)
  - Cache now clears properly when upstream device selection changes
  - Improved output value display styling (cyan text, monospace, highlighted)
  
- **HADeviceStateOutputNode**: Emits `ha-device-selection-changed` custom event when device selection changes, enabling downstream nodes to clear stale cached data

- **Debug Node**: Scroll wheel now works properly within the node
  - Added `onWheel` with `stopPropagation()` to current value and history sections
  - Prevents canvas zoom when scrolling inside the Debug node

### Changed
- **Forecast Panel**: Updated layout to match v2.0 design
  - Two-row card format (date + temps on top, icon + description on bottom)
  - Amber date text (#ffaa00) matching v2.0 aesthetic
  - Horizontal temperature display (low / high)
  - Compact icons for better space efficiency

---

## [2.1.0-beta.17] - 2025-12-12

### Added
- **Merged Control Panel**: Control Panel can be merged into the right-side Forecast panel (and popped back out); state persists across reloads.
- **Editable node titles**: Sunrise/Sunset and Time of Day nodes support double-click title editing.
- **PIN auth (LAN-friendly)**: Settings UI supports saving/remembering an App PIN; Socket.IO auto-auth with success/failure toasts; `authFetch()` helper adds `X-APP-PIN` automatically.

### Changed
- Default Socket.IO client URL now uses `window.location.origin` when `VITE_API_URL` is not set (better LAN defaults).
- Sensitive REST endpoints now require "local or PIN" (settings, updates, device control); secrets returned by `/api/settings` are masked as `********`.
- Electron hardened defaults: production uses `webSecurity: true` and IPC channels are allowlisted.
- CSP no longer enables `unsafe-eval` in production.
- Docs updated with the editable-title node header pattern.

### Fixed
- Editor pan/zoom stability: viewport restore now uses AreaPlugin APIs (avoids transform desync); additional pointer-capture tracking/release to prevent stuck interactions.
- Backdrop resize reliability: redundant pointer-capture cleanup paths reduce stuck-drag scenarios.

## [2.1.0-beta.16] - 2025-12-11

### Added
- **🎨 Timeline Color Node** (`SplineTimelineColorNode`): New time-based color gradient node with spline curve control
  - **Visual Spline Editor**: Drag control points to shape brightness and saturation curves over time
  - **Dual Curve Mode**: Toggle between editing brightness curve (white) and saturation curve (pink)
  - **Multiple Range Modes**:
    - **Numerical**: Map a 0-100 input value to the gradient
    - **Time**: Automatically output colors based on time of day (e.g., 6 AM to 10 PM)
    - **Timer**: Triggered countdown that sweeps through the gradient
  - **Custom Color Stops**: Define your own gradient colors or use rainbow mode
  - **Preview Playhead**: Drag the playhead to preview colors at any position
  - **HSV Output**: Outputs `{ hue, saturation, brightness, rgb }` for connecting to lights
  - Perfect for sunrise/sunset lighting automation, mood transitions, and timed color effects

- **📈 Spline Curve Node** (`SplineCurveNode`): General-purpose spline curve for value mapping
  - Input any value, output a curve-shaped transformation
  - Catmull-Rom interpolation for smooth curves

- **🌈 Spline Hue Curve Node** (`SplineHueCurveNode`): Hue-specific spline for color transitions
  - Maps input values through a hue curve
  - Great for rainbow effects and color cycling

- **🔧 Spline Base Plugin** (`00_SplineBasePlugin.js`): Shared spline utilities
  - Provides `window.T2Spline` with `evaluate()`, `createDefaultCurve()`, `clamp()` functions
  - Used by all spline-based nodes for consistent curve behavior

### Fixed
- **Timeline Color Node**: Fixed critical bug where copy/pasted or loaded nodes would not output HSV values
  - Root cause: `data()` method was calling `changeCallback()` which triggered `engine.reset()` mid-fetch
  - This cancelled remaining node fetches, causing only the first Timeline Color node to work
  - Fix: Removed `changeCallback()` from inside `data()` - the method should be pure (calculate and return only)

---

## [2.1.0-beta.15] - 2025-12-11

### Added
- **🔄 Check for Updates Button**: New button in Control Panel Settings section to manually check for updates on-demand
  - Shows spinner while checking
  - Displays toast notification with result
  - Opens Update modal if update is available

---

## [2.1.0-beta.14] - 2025-12-11

### Added
- **⚡ Performance Mode**: New toggle in Settings to reduce GPU usage with many nodes
  - Disables backdrop-filter blur on nodes (biggest performance impact)
  - Simplifies glow shadows to basic drop shadows
  - Stops infinite pulse/glow animations
  - Removes transition effects on nodes
  - Look for ⚡ indicator in bottom-left when active
  - Recommended for 40+ nodes or lower-end GPUs
- **Graph Auto-Restore After Update**: Your graph is now automatically saved before applying updates and restored after reload
- **Sleep Prevention (Electron)**: Electron app now prevents Windows from suspending the app during sleep mode

### Fixed
- DeviceStateControl no longer injects CSS on every render (major performance fix)
- Moved keyframe animations to CSS file instead of dynamic injection

### Changed
- Update modal now shows "Saving current graph..." before applying update

---

## [2.1.0-beta.2] - 2024-12-10

### Added
- **Click-to-Focus on Upcoming Events**: Click any scheduled event to pan/zoom to that node in the editor
- **Zoom Extents**: Click the "Upcoming Events" header to fit all nodes in the viewport
- **Auto-Update System**: App now checks for updates on startup and notifies you when a new version is available
- **Hue Bridge Status**: Control Panel now shows Philips Hue connection status and device count

### Fixed
- Plugin count now accurately reflects loaded plugins
- Improved Control Panel status indicators

### Changed
- Updated hint text in Upcoming Events panel to explain click functionality

---

## [2.1.0-beta.1] - 2024-12-08

### Added
- Visual node-based automation editor using Rete.js v3
- Home Assistant integration with real-time device updates
- Philips Hue bridge support
- TP-Link Kasa device support
- Shelly device support
- Plugin system for runtime-loaded nodes
- Time-based triggers (TimeOfDay, Sunrise/Sunset)
- Logic gates (AND, OR, NOT, etc.)
- Color control nodes with HSV support
- Auto-save functionality (every 2 minutes)
- Toast notification system
- Error boundary for crash prevention
- Loading overlay with progress indication

### Infrastructure
- React + Vite frontend
- Node.js/Express backend
- Socket.IO for real-time communication
- Electron app wrapper

---

## [2.0.0] - Previous Version

Legacy LiteGraph-based editor. See `v2.0` branch for details.
