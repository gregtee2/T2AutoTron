/**
 * Tests for ForecastLogicNode and RainSuspendNode (backend engine).
 * Covers the sprinkler scenario: forecast >70% holds, rain suspends for N days,
 * suspension survives restart, and repeated ticks never spam writes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const forecastModule = require('../src/engine/nodes/ForecastNodes');
const { ForecastLogicNode, evaluateDailyPrecip, evaluateHourlyPrecip, asPercent } = forecastModule;
const rainModule = require('../src/engine/nodes/RainSuspendNode');
const { RainSuspendNode, evaluateSuspension } = rainModule;

function loadPlugin(fileName, socketMock = null) {
  let definition;
  const hooks = { states: [], refs: [], effects: [], idx: 0 };
  const ReactStub = {
    useState: (init) => {
      const i = hooks.idx++;
      if (!(i in hooks.states)) hooks.states[i] = typeof init === 'function' ? init() : init;
      return [hooks.states[i], (v) => { hooks.states[i] = typeof v === 'function' ? v(hooks.states[i]) : v; }];
    },
    useRef: (init) => {
      const i = hooks.idx++;
      if (!(i in hooks.refs)) hooks.refs[i] = { current: init };
      return hooks.refs[i];
    },
    useEffect: (fn) => { hooks.effects.push(fn); },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children })
  };
  const pluginWindow = {
    Rete: { ClassicPreset: { Node: class { constructor(label) { this.label = label; this.inputs = {}; this.outputs = {}; } addInput(k, v) { this.inputs[k] = v; } addOutput(k, v) { this.outputs[k] = v; } }, Input: class {}, Output: class {}, Socket: class {} } },
    React: ReactStub,
    RefComponent: {},
    sockets: { boolean: {}, number: {}, string: {}, any: {} },
    socket: socketMock || { on() {}, off() {}, emit() {} },
    T2Controls: {},
    nodeRegistry: { register: (name, def) => { definition = def; } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../plugins', fileName), 'utf8'), {
    window: pluginWindow,
    Intl,
    Date,
    console: { log: jest.fn(), error: jest.fn(), warn: jest.fn() }
  });
  return { definition, hooks };
}

describe('ForecastLogicNode helpers', () => {
  test('asPercent normalizes fractions and percents without turning 1% into 100%', () => {
    expect(asPercent(0.7)).toBe(70);
    expect(asPercent(70)).toBe(70);
    expect(asPercent(1)).toBe(1);
    expect(asPercent(1, true)).toBe(100);
    expect(asPercent(0)).toBe(0);
    expect(asPercent(null)).toBeNull();
  });

  test('daily evaluation keeps 1% as 1% and detects fraction-scaled arrays', () => {
    expect(evaluateDailyPrecip([{ precip: 1 }, { precip: 0 }], { forecastDays: 1, precipThreshold: 70, precipInvert: false }))
      .toEqual({ value: 1, condition: false });
    expect(evaluateDailyPrecip([{ precip: 0.4 }, { precip: 1 }], { forecastDays: 2, precipThreshold: 70, precipInvert: false }))
      .toEqual({ value: 100, condition: true });
  });

  test('daily evaluation uses max over forecastDays and threshold', () => {
    const daily = [{ precip: 20 }, { precip: 85 }, { precip: 40 }];
    expect(evaluateDailyPrecip(daily, { forecastDays: 1, precipThreshold: 70, precipInvert: false }))
      .toEqual({ value: 20, condition: false });
    expect(evaluateDailyPrecip(daily, { forecastDays: 2, precipThreshold: 70, precipInvert: false }))
      .toEqual({ value: 85, condition: true });
    expect(evaluateDailyPrecip(daily, { forecastDays: 2, precipThreshold: 70, precipInvert: true }))
      .toEqual({ value: 85, condition: false });
    expect(evaluateDailyPrecip([], { forecastDays: 1, precipThreshold: 70 }))
      .toEqual({ value: null, condition: false });
  });

  test('hourly evaluation only considers the next N hours', () => {
    const now = new Date('2026-12-28T05:00:00').getTime();
    const hourly = {
      hours: [
        { time: '2026-12-28T04:00:00', probability: 95 }, // past — ignored
        { time: '2026-12-28T06:00:00', probability: 30 },
        { time: '2026-12-29T04:00:00', probability: 90 }  // 23h later — inside 24h window
      ]
    };
    expect(evaluateHourlyPrecip(hourly, now, { hourlyWindowHours: 24, hourlyThreshold: 70 }))
      .toEqual({ value: 90, condition: true });
    expect(evaluateHourlyPrecip(hourly, now, { hourlyWindowHours: 2, hourlyThreshold: 70 }))
      .toEqual({ value: 30, condition: false });
    expect(evaluateHourlyPrecip({ hours: [] }, now, { hourlyWindowHours: 24, hourlyThreshold: 70 }))
      .toEqual({ value: null, condition: false });
  });

  test('hourly evaluation anchors window at midnight of today + hourlyDayOffset', () => {
    const now = new Date(2026, 11, 28, 10, 0, 0).getTime(); // Dec 28 10:00 local
    const day2Hour = new Date(2026, 11, 30, 8, 0, 0).toISOString(); // Dec 30 08:00 local (offset 2)
    const hourly = { dayOffset: 2, hours: [{ time: day2Hour, probability: 85 }] };
    expect(evaluateHourlyPrecip(hourly, now, { hourlyWindowHours: 24, hourlyThreshold: 70, hourlyDayOffset: 2 }))
      .toEqual({ value: 85, condition: true });
    // With a 6-hour window on offset 2 (00:00-06:00), 08:00 is outside the window.
    expect(evaluateHourlyPrecip(hourly, now, { hourlyWindowHours: 6, hourlyThreshold: 70, hourlyDayOffset: 2 }))
      .toEqual({ value: null, condition: false });
  });
});

describe('ForecastLogicNode data() with mocked services', () => {
  beforeEach(() => {
    jest.resetModules();
    forecastModule._caches.forecastCache.data = null;
    forecastModule._caches.hourlyCache.data = null;
  });

  test('daily + hourly thresholds drive all with OR logic', async () => {
    jest.doMock('../src/weather/forecastService', () => ({
      fetchForecastData: jest.fn(async () => [{ precip: 80 }, { precip: 10 }]),
      fetchHourlyRainForecast: jest.fn(async () => ({
        hours: [{ time: new Date(Date.now() + 3600_000).toISOString(), probability: 10 }]
      }))
    }));
    const fresh = require('../src/engine/nodes/ForecastNodes');
    const node = new fresh.ForecastLogicNode();
    node.id = 'test-forecast';
    const out = await node.data({});
    expect(out.daily_rain).toBe(true);
    expect(out.hourly_rain).toBe(false);
    expect(out.all).toBe(true); // OR: daily true is enough
    expect(out.daily_precip).toBe(80);
  });
});

describe('RainSuspendNode', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rain-suspend-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeNode(id = 'suspend-1', props = {}) {
    const node = new RainSuspendNode();
    node.id = id;
    node.properties = { ...node.properties, stateDir: tmpDir, ...props };
    return node;
  }

  test('rain rising edge latches suspension for N days and persists', () => {
    const node = makeNode();
    const now = new Date('2026-12-28T10:00:00').getTime();
    node.properties._nowOverride = now;
    const out = node.data({ rain: [true] });
    expect(out.suspended).toBe(true);
    expect(out.allow).toBe(false);
    expect(out.suspend_until).toBe(now + 3 * 24 * 3600_000);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, '.rain_suspend_suspend-1.json'), 'utf8'));
    expect(persisted.suspendUntil).toBe(now + 3 * 24 * 3600_000);
  });

  test('held-true rain does not re-extend the suspension on repeated ticks', () => {
    const node = makeNode();
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    node.properties._nowOverride = t0;
    const first = node.data({ rain: [true] });
    node.properties._nowOverride = t0 + 3600_000; // 1h later, still raining
    const second = node.data({ rain: [true] });
    expect(second.suspend_until).toBe(first.suspend_until);
    // falling edge then rising edge re-latches from the new time
    node.properties._nowOverride = t0 + 2 * 3600_000;
    node.data({ rain: [false] });
    node.properties._nowOverride = t0 + 3 * 3600_000;
    const third = node.data({ rain: [true] });
    expect(third.suspend_until).toBe(t0 + 3 * 3600_000 + 3 * 24 * 3600_000);
  });

  test('suspension expires after N days and clears persisted state', () => {
    const node = makeNode();
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    node.properties._nowOverride = t0;
    node.data({ rain: [true] });
    node.properties._nowOverride = t0 + 3 * 24 * 3600_000 + 1;
    const out = node.data({ rain: [false] });
    expect(out.suspended).toBe(false);
    expect(out.allow).toBe(true);
    expect(out.suspend_until).toBeNull();
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, '.rain_suspend_suspend-1.json'), 'utf8'));
    expect(persisted.suspendUntil).toBeNull();
  });

  test('suspension survives a fresh instance (restart) via persisted state', () => {
    const node1 = makeNode();
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    node1.properties._nowOverride = t0;
    node1.data({ rain: [true] });

    const node2 = makeNode(); // simulate engine restart
    node2.properties._nowOverride = t0 + 3600_000;
    const out = node2.data({ rain: [false] });
    expect(out.suspended).toBe(true);
    expect(out.suspend_until).toBe(t0 + 3 * 24 * 3600_000);
  });

  test('clear input releases suspension immediately', () => {
    const node = makeNode();
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    node.properties._nowOverride = t0;
    node.data({ rain: [true] });
    const out = node.data({ rain: [false], clear: [true] });
    expect(out.suspended).toBe(false);
    expect(out.suspend_until).toBeNull();
  });

  test('suspendHours overrides suspendDays', () => {
    const node = makeNode('suspend-2', { suspendHours: 12, suspendDays: 3 });
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    node.properties._nowOverride = t0;
    const out = node.data({ rain: [true] });
    expect(out.suspend_until).toBe(t0 + 12 * 3600_000);
  });

  test('evaluateSuspension respects triggerMode', () => {
    const state = { suspendUntil: null, lastRain: false };
    const base = { rain: false, hold: true, clear: false, nowMs: 1000 };
    expect(evaluateSuspension(state, base, { triggerMode: 'rain', suspendDays: 1 }).latched).toBe(false);
    expect(evaluateSuspension(state, base, { triggerMode: 'hold', suspendDays: 1 }).latched).toBe(true);
    expect(evaluateSuspension(state, base, { triggerMode: 'either', suspendDays: 1 }).latched).toBe(true);
  });

  test('repeated ticks with no rain write no state file', () => {
    const node = makeNode('suspend-quiet');
    node.properties._nowOverride = Date.now();
    for (let i = 0; i < 10; i++) node.data({ rain: [false] });
    expect(fs.existsSync(path.join(tmpDir, '.rain_suspend_suspend-quiet.json'))).toBe(false);
  });

  test('tracks rain and hold independently in rain-only and hold-only modes', () => {
    const rainOnly = makeNode('suspend-rain-only', { triggerMode: 'rain' });
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    rainOnly.properties._nowOverride = t0;
    // Hold is already on while rain is off — should NOT latch or mask rain.
    expect(rainOnly.data({ rain: [false], hold: [true] }).suspended).toBe(false);
    // Rain starts while hold is still on — MUST detect rain rising edge and latch.
    rainOnly.properties._nowOverride = t0 + 1000;
    const latched = rainOnly.data({ rain: [true], hold: [true] });
    expect(latched.suspended).toBe(true);
    expect(latched.suspend_until).toBe(t0 + 1000 + 3 * 24 * 3600_000);

    const holdOnly = makeNode('suspend-hold-only', { triggerMode: 'hold' });
    holdOnly.properties._nowOverride = t0;
    expect(holdOnly.data({ rain: [true], hold: [false] }).suspended).toBe(false);
    holdOnly.properties._nowOverride = t0 + 1000;
    expect(holdOnly.data({ rain: [true], hold: [true] }).suspended).toBe(true);
  });

  test('restart while still raining does not extend suspension', () => {
    const node1 = makeNode('suspend-restart');
    const t0 = new Date('2026-12-28T10:00:00').getTime();
    node1.properties._nowOverride = t0;
    const first = node1.data({ rain: [true] });
    expect(first.suspend_until).toBe(t0 + 3 * 24 * 3600_000);

    // Simulate engine restart 2 days later while it is still raining.
    const node2 = makeNode('suspend-restart');
    node2.properties._nowOverride = t0 + 2 * 24 * 3600_000;
    const afterRestart = node2.data({ rain: [true] });
    expect(afterRestart.suspended).toBe(true);
    expect(afterRestart.suspend_until).toBe(first.suspend_until);

    // Repeated ticks while raining do not rewrite the state file.
    const file = path.join(tmpDir, '.rain_suspend_suspend-restart.json');
    const mtimeBefore = fs.statSync(file).mtimeMs;
    node2.properties._nowOverride = t0 + 2 * 24 * 3600_000 + 5000;
    node2.data({ rain: [true] });
    expect(fs.statSync(file).mtimeMs).toBe(mtimeBefore);

    // Rain stops, then engine restarts, then a new storm starts — should latch fresh.
    node2.properties._nowOverride = t0 + 2 * 24 * 3600_000 + 10_000;
    node2.data({ rain: [false] });
    const node3 = makeNode('suspend-restart');
    const tNewStorm = t0 + 2 * 24 * 3600_000 + 20_000;
    node3.properties._nowOverride = tNewStorm;
    const newStorm = node3.data({ rain: [true] });
    expect(newStorm.suspend_until).toBe(tNewStorm + 3 * 24 * 3600_000);
  });

  test('default stateFileFor resolves under v3_migration/Saved_Graphs, not backend/Saved_Graphs', () => {
    const prevGraph = process.env.GRAPH_SAVE_PATH;
    const prevRain = process.env.RAIN_SUSPEND_STATE_DIR;
    delete process.env.GRAPH_SAVE_PATH;
    delete process.env.RAIN_SUSPEND_STATE_DIR;
    try {
      const file = rainModule.stateFileFor('node-1');
      expect(file).toBe(path.join(__dirname, '..', '..', 'Saved_Graphs', '.rain_suspend_node-1.json'));
      expect(file).not.toContain(path.join('backend', 'Saved_Graphs'));
    } finally {
      if (prevGraph !== undefined) process.env.GRAPH_SAVE_PATH = prevGraph;
      if (prevRain !== undefined) process.env.RAIN_SUSPEND_STATE_DIR = prevRain;
    }
  });
});

describe('Frontend plugins (ForecastLogicNode & RainSuspendNode)', () => {
  test('ForecastLogicNode reads current settings, keeps daily+hourly results, and ignores mismatched dayOffset', () => {
    const handlers = {};
    const socketMock = {
      on: jest.fn((ev, fn) => { handlers[ev] = fn; }),
      off: jest.fn(),
      emit: jest.fn()
    };
    const { definition, hooks } = loadPlugin('ForecastLogicNode.js', socketMock);
    const node = new definition.nodeClass(jest.fn());

    // Render component once and run its mount useEffect.
    definition.component({ data: node, emit: jest.fn() });
    hooks.effects.forEach(fn => fn());

    const futureHour = new Date(Date.now() + 2 * 3600_000).toISOString();
    // 1) Hourly update arrives with 85% rain for dayOffset 0 -> hourly_rain = true.
    handlers['hourly-rain-update']({ dayOffset: 0, hours: [{ time: futureHour, probability: 85 }] });
    expect(node.data()).toMatchObject({ hourly_rain: true, hourly_precip: 85, all: true });

    // 2) Daily update arrives with 20% rain -> must NOT wipe out hourly_rain = true.
    handlers['forecast-update']([{ precip: 20 }]);
    expect(node.data()).toMatchObject({ daily_rain: false, daily_precip: 20, hourly_rain: true, hourly_precip: 85, all: true });

    // 3) User lowers precipThreshold to 15% after mount -> next forecast-update must use 15%, not stale 70%.
    node.properties.precipThreshold = 15;
    handlers['forecast-update']([{ precip: 20 }]);
    expect(node.data()).toMatchObject({ daily_rain: true, daily_precip: 20, hourly_rain: true, all: true });

    // 4) Forecast panel requests day 2 (dayOffset: 2) with 0% rain -> node (offset 0) must ignore it.
    handlers['hourly-rain-update']({ dayOffset: 2, hours: [{ time: futureHour, probability: 0 }] });
    expect(node.data()).toMatchObject({ hourly_rain: true, hourly_precip: 85 });

    // 5) 1% daily rain stays 1%, not 100%; offset 2 evaluates day-2 hours.
    node.properties.precipThreshold = 70;
    handlers['forecast-update']([{ precip: 1 }]);
    expect(node.data()).toMatchObject({ daily_rain: false, daily_precip: 1 });

    node.properties.hourlyDayOffset = 2;
    const day2 = new Date();
    day2.setHours(8, 0, 0, 0);
    day2.setDate(day2.getDate() + 2);
    handlers['hourly-rain-update']({ dayOffset: 2, hours: [{ time: day2.toISOString(), probability: 90 }] });
    expect(node.data()).toMatchObject({ hourly_rain: true, hourly_precip: 90 });
  });

  test('Frontend RainSuspendNode tracks rain and hold separately and notifies UI on status change', () => {
    const { definition } = loadPlugin('RainSuspendNode.js');
    const node = new definition.nodeClass(jest.fn());
    const onStatus = jest.fn();
    node._onStatusChange = onStatus;
    node.properties.triggerMode = 'rain';

    expect(node.data({ rain: [false], hold: [true] }).suspended).toBe(false);
    expect(onStatus).toHaveBeenCalledTimes(0);

    expect(node.data({ rain: [true], hold: [true] }).suspended).toBe(true);
    expect(onStatus).toHaveBeenCalledTimes(1);

    // Steady tick with rain still true should not fire extra redraws.
    expect(node.data({ rain: [true], hold: [true] }).suspended).toBe(true);
    expect(onStatus).toHaveBeenCalledTimes(1);

    // Clearing fires redraw once.
    expect(node.data({ rain: [false], clear: [true] }).suspended).toBe(false);
    expect(onStatus).toHaveBeenCalledTimes(2);
  });

  test('Sample sprinkler clip only uses forecast to hold for the day and rain to suspend', () => {
    const clipPath = path.join(__dirname, '../../tools/clip-relay/clips/sprinkler-sample-fragment.json');
    const dupPath = path.join(__dirname, '../../tools/sprinkler-sample-fragment.json');
    expect(fs.existsSync(clipPath)).toBe(true);
    expect(fs.existsSync(dupPath)).toBe(false);

    const clip = JSON.parse(fs.readFileSync(clipPath, 'utf8'));
    const suspendNode = clip.nodes.find(n => n.label === 'Rain Suspend');
    expect(suspendNode.data.properties.triggerMode).toBe('rain');
    expect(clip.connections.some(c => c.target === suspendNode.id && c.targetInput === 'hold')).toBe(false);
    expect(clip.connections.some(c => c.target === suspendNode.id && c.targetInput === 'rain')).toBe(true);
  });
});
