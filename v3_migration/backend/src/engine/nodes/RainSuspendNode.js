/**
 * RainSuspendNode.js - Backend implementation of rain-based schedule suspension
 *
 * Latches a suspension when rain is detected (rising edge of `rain` input, or
 * the configured forecast hold) and outputs `suspended` until `suspendUntil`
 * passes. The suspension timestamp is persisted to disk so it survives
 * restarts and frontend/backend handoffs.
 *
 * Tick safety: data() runs every 100ms. State is only written when it
 * actually changes (latch on, expiry, or manual clear), never per-tick.
 * Persistence failures never throw into the tick loop.
 */

const fs = require('fs');
const path = require('path');
const registry = require('../BackendNodeRegistry');

const VERBOSE = process.env.VERBOSE_LOGGING === 'true';

const DAY_MS = 24 * 60 * 60 * 1000;

function defaultStateDir() {
  return process.env.RAIN_SUSPEND_STATE_DIR ||
    process.env.GRAPH_SAVE_PATH ||
    path.join(__dirname, '..', '..', '..', '..', 'Saved_Graphs');
}

function stateFileFor(nodeId, stateDir) {
  const safeId = String(nodeId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(stateDir || defaultStateDir(), `.rain_suspend_${safeId}.json`);
}

function readPersistedState(nodeId, stateDir) {
  try {
    const raw = fs.readFileSync(stateFileFor(nodeId, stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.suspendUntil === null || typeof parsed.suspendUntil === 'number')) {
      return {
        suspendUntil: parsed.suspendUntil,
        lastRain: !!parsed.lastRain,
        lastHold: !!parsed.lastHold,
        updatedAt: parsed.updatedAt ?? null
      };
    }
  } catch { /* missing or corrupt — start fresh */ }
  return null;
}

function writePersistedState(nodeId, stateDir, state) {
  try {
    const file = stateFileFor(nodeId, stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, file); // atomic replace — a crash mid-write can't corrupt it
    return true;
  } catch (err) {
    console.error(`[RainSuspendNode] Failed to persist state for ${nodeId}:`, err.message);
    return false;
  }
}

/**
 * Pure suspension evaluation — exported for tests.
 *
 * @param {object} state - { suspendUntil: number|null, lastRain: boolean, lastHold?: boolean }
 * @param {object} input - { rain: boolean, hold: boolean, clear: boolean, nowMs: number }
 * @param {object} props - { suspendDays: number, suspendHours: number, triggerMode: 'rain'|'hold'|'either' }
 * @returns {{ suspended: boolean, suspendUntil: number|null, latched: boolean, expired: boolean, cleared: boolean }}
 */
function evaluateSuspension(state, input, props) {
  const nowMs = input.nowMs;
  let suspendUntil = state.suspendUntil ?? null;
  let latched = false;
  let expired = false;
  let cleared = false;

  if (input.clear) {
    if (suspendUntil !== null) cleared = true;
    suspendUntil = null;
  }

  // Track rain and hold rising edges independently so one input being high
  // never masks a rising edge on the other.
  const rainRising = !!input.rain && !state.lastRain;
  const holdRising = !!input.hold && !state.lastHold;
  const triggerRising = props.triggerMode === 'hold' ? holdRising
    : props.triggerMode === 'rain' ? rainRising
    : (rainRising || holdRising);

  if (triggerRising && !input.clear) {
    const durationMs = props.suspendHours ? props.suspendHours * 60 * 60 * 1000
      : Math.max(1, props.suspendDays || 1) * DAY_MS;
    suspendUntil = nowMs + durationMs;
    latched = true;
  }

  if (suspendUntil !== null && nowMs >= suspendUntil) {
    suspendUntil = null;
    expired = true;
  }

  return { suspended: suspendUntil !== null, suspendUntil, latched, expired, cleared };
}

class RainSuspendNode {
  constructor() {
    this.id = null;
    this.label = 'Rain Suspend';
    this.properties = {
      suspendDays: 3,
      suspendHours: 0, // 0 = use suspendDays
      triggerMode: 'either', // 'rain' | 'hold' | 'either'
      stateDir: null,
      suspendUntil: null,
      debug: false
    };
    this._state = { lastRain: false, lastHold: false };
    this._restored = false;
  }

  restore(data) {
    if (data.properties) {
      Object.assign(this.properties, data.properties);
      this._state.lastRain = false;
      this._state.lastHold = false;
      this._restored = false; // load from disk on first tick
    }
  }

  _loadPersisted() {
    const persisted = readPersistedState(this.id, this.properties.stateDir);
    if (persisted) {
      if (persisted.suspendUntil !== null) {
        this.properties.suspendUntil = persisted.suspendUntil;
        if (VERBOSE) console.log(`[RainSuspendNode] Restored suspension for ${this.id} until ${new Date(persisted.suspendUntil).toISOString()}`);
      }
      this._state.lastRain = persisted.lastRain;
      this._state.lastHold = persisted.lastHold;
    }
    this._restored = true;
  }

  data(inputs) {
    if (!this._restored) this._loadPersisted();

    const nowMs = this.properties._nowOverride || Date.now();
    const rain = !!inputs.rain?.[0];
    const hold = !!inputs.hold?.[0];
    const clear = !!inputs.clear?.[0];

    const prevRain = this._state.lastRain;
    const prevHold = this._state.lastHold;

    const result = evaluateSuspension(
      { suspendUntil: this.properties.suspendUntil, lastRain: prevRain, lastHold: prevHold },
      { rain, hold, clear, nowMs },
      this.properties
    );

    const inputChanged = rain !== prevRain || hold !== prevHold;
    this._state.lastRain = rain;
    this._state.lastHold = hold;

    // Persist only on state transitions (latch, expiry, clear, or rain/hold edge), never per-tick.
    if (result.latched || result.expired || result.cleared || inputChanged) {
      this.properties.suspendUntil = result.suspendUntil;
      writePersistedState(this.id, this.properties.stateDir, {
        suspendUntil: result.suspendUntil,
        lastRain: rain,
        lastHold: hold,
        updatedAt: nowMs
      });
    }

    if (VERBOSE || this.properties.debug) {
      console.log(`[RainSuspendNode] suspended=${result.suspended} until=${result.suspendUntil ? new Date(result.suspendUntil).toISOString() : 'none'}`);
    }

    return {
      suspended: result.suspended,
      allow: !result.suspended,
      suspend_until: result.suspendUntil
    };
  }
}

registry.register('RainSuspendNode', RainSuspendNode);

module.exports = { RainSuspendNode, evaluateSuspension, readPersistedState, writePersistedState, stateFileFor };
