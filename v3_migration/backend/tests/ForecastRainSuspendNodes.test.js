/**
 * Tests for ForecastLogicNode and RainSuspendNode (backend engine).
 * Covers the sprinkler scenario: forecast >70% holds, rain suspends for N days,
 * suspension survives restart, and repeated ticks never spam writes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const forecastModule = require('../src/engine/nodes/ForecastNodes');
const { ForecastLogicNode, evaluateDailyPrecip, evaluateHourlyPrecip, asPercent } = forecastModule;
const rainModule = require('../src/engine/nodes/RainSuspendNode');
const { RainSuspendNode, evaluateSuspension } = rainModule;

describe('ForecastLogicNode helpers', () => {
  test('asPercent normalizes fractions and percents', () => {
    expect(asPercent(0.7)).toBe(70);
    expect(asPercent(70)).toBe(70);
    expect(asPercent(1)).toBe(100);
    expect(asPercent(null)).toBeNull();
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
});
