/**
 * WeatherHistory.test.js — On-disk weather history store.
 *
 * Covers: NDJSON per-day storage, dedupe by timestamp, resolution choice,
 * hourly/daily rollups (min/max/avg + rain totals), field projection,
 * fallback marking, and the history API route.
 */

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const express = require('express');
const supertest = require('supertest');

jest.mock('../src/logging/logger', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

const weatherHistory = require('../src/weather/weatherHistory');
const weatherHistoryRoutes = require('../src/api/routes/weatherHistoryRoutes');

const BASE = Date.UTC(2026, 0, 15, 12, 0, 0); // 2026-01-15T12:00:00Z

function makeReading(offsetMin, overrides = {}) {
  const ts = BASE + offsetMin * 60 * 1000;
  return {
    dateutc: ts,
    date: new Date(ts).toISOString(),
    tempf: 50 + offsetMin,
    humidity: 40,
    windspeedmph: 5,
    windgustmph: 8,
    winddir: 180,
    hourlyrainin: 0.01 * offsetMin,
    eventrainin: 0.02 * offsetMin,
    baromrelin: 29.9,
    solarradiation: 100,
    uv: 2,
    ...overrides
  };
}

describe('weatherHistory store', () => {
  let baseDir;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 't2-weather-history-'));
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  test('saves every reading to a per-day NDJSON file', async () => {
    const readings = [makeReading(0), makeReading(5), makeReading(10)];
    const result = await weatherHistory.saveReadings(readings, { baseDir });
    expect(result).toEqual({ saved: 3, skipped: 0 });

    const file = path.join(baseDir, 'raw', '2026-01-15.ndjson');
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]).tempf).toBe(50);
  });

  test('splits readings across day files and skips duplicate timestamps', async () => {
    const first = await weatherHistory.saveReadings([makeReading(0), makeReading(5)], { baseDir });
    expect(first).toEqual({ saved: 2, skipped: 0 });

    const second = await weatherHistory.saveReadings(
      [makeReading(5), makeReading(10), makeReading(24 * 60)], // 5 is a dup, last is next day
      { baseDir }
    );
    expect(second).toEqual({ saved: 2, skipped: 1 });

    const day1 = (await fs.readFile(path.join(baseDir, 'raw', '2026-01-15.ndjson'), 'utf8')).trim().split('\n');
    const day2 = (await fs.readFile(path.join(baseDir, 'raw', '2026-01-16.ndjson'), 'utf8')).trim().split('\n');
    expect(day1).toHaveLength(3);
    expect(day2).toHaveLength(1);
  });

  test('drops unknown fields and ignores readings without a timestamp', async () => {
    const result = await weatherHistory.saveReadings(
      [{ dateutc: BASE, tempf: 55, mysteryField: 'x' }, { tempf: 60 }],
      { baseDir }
    );
    expect(result.saved).toBe(1);
    const row = JSON.parse((await fs.readFile(path.join(baseDir, 'raw', '2026-01-15.ndjson'), 'utf8')).trim());
    expect(row.tempf).toBe(55);
    expect(row).not.toHaveProperty('mysteryField');
  });

  test('marks fallback readings with source fallback', async () => {
    await weatherHistory.saveReadings([makeReading(0)], { baseDir, source: 'fallback' });
    const row = JSON.parse((await fs.readFile(path.join(baseDir, 'raw', '2026-01-15.ndjson'), 'utf8')).trim());
    expect(row.source).toBe('fallback');
  });

  test('chooseResolution picks raw for short ranges, hourly/daily for long ones', () => {
    expect(weatherHistory.chooseResolution(BASE, BASE + 24 * 60 * 60 * 1000, 1000)).toBe('raw');
    expect(weatherHistory.chooseResolution(BASE, BASE + 10 * 24 * 60 * 60 * 1000, 1000)).toBe('hourly');
    expect(weatherHistory.chooseResolution(BASE, BASE + 400 * 24 * 60 * 60 * 1000, 1000)).toBe('daily');
    expect(weatherHistory.chooseResolution(BASE, BASE + 24 * 60 * 60 * 1000, 30)).toBe('hourly');
    expect(weatherHistory.chooseResolution(BASE, BASE + 24 * 60 * 60 * 1000, 10)).toBe('daily');
  });

  test('queryHistory returns raw points with field projection', async () => {
    await weatherHistory.saveReadings([makeReading(0), makeReading(5)], { baseDir });
    const result = await weatherHistory.queryHistory({
      baseDir, start: BASE - 1000, end: BASE + 10 * 60 * 1000, fields: ['tempf'], maxPoints: 1000
    });
    expect(result.resolution).toBe('raw');
    expect(result.count).toBe(2);
    expect(result.points[0]).toEqual({ dateutc: BASE, date: new Date(BASE).toISOString(), source: 'ambient', tempf: 50 });
    expect(result.points[0]).not.toHaveProperty('humidity');
  });

  test('queryHistory hourly rollup computes min/max/avg, rain rates, and cumulative rain totals with resets', async () => {
    await weatherHistory.saveReadings(
      [
        makeReading(0, { tempf: 40, hourlyrainin: 0, eventrainin: 0.1 }),
        makeReading(5, { tempf: 50, hourlyrainin: 0.3, eventrainin: 0.4 }),
        makeReading(10, { tempf: 60, hourlyrainin: 0, eventrainin: 0.0 }),
        makeReading(15, { tempf: 50, hourlyrainin: 0.1, eventrainin: 0.2 })
      ],
      { baseDir }
    );

    // Persisted hourly & daily summary files exist on disk
    const hourlyFile = path.join(baseDir, 'hourly', '2026-01-15.ndjson');
    const dailyFile = path.join(baseDir, 'daily', '2026-01-15.ndjson');
    expect((await fs.readFile(hourlyFile, 'utf8')).trim().split('\n')).toHaveLength(1);
    expect((await fs.readFile(dailyFile, 'utf8')).trim().split('\n')).toHaveLength(1);

    const result = await weatherHistory.queryHistory({
      baseDir, start: BASE, end: BASE + 60 * 60 * 1000, resolution: 'hourly'
    });
    expect(result.resolution).toBe('hourly');
    expect(result.count).toBe(1);
    const bucket = result.points[0];
    expect(bucket.tempf).toEqual({ min: 40, max: 60, avg: 50, last: 50 });
    // hourlyrainin is a rate (in/hr), so mid-hour storm is preserved in max/avg
    expect(bucket.hourlyrainin.max).toBeCloseTo(0.3);
    expect(bucket.hourlyrainin.avg).toBeCloseTo(0.1);
    // eventrainin is cumulative with a reset: (0.4 - 0.1) + 0.2 = 0.5
    expect(bucket.eventrainin.total).toBeCloseTo(0.5);
    expect(bucket.eventrainin.max).toBeCloseTo(0.4);
    expect(bucket.eventrainin.last).toBeCloseTo(0.2);
  });

  test('concurrent saveReadings calls on the same day do not create duplicates', async () => {
    const batch = [makeReading(0), makeReading(5), makeReading(10)];
    await Promise.all([
      weatherHistory.saveReadings(batch, { baseDir }),
      weatherHistory.saveReadings(batch, { baseDir }),
      weatherHistory.saveReadings(batch, { baseDir })
    ]);
    const file = path.join(baseDir, 'raw', '2026-01-15.ndjson');
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(3);
  });

  test('queryHistory daily rollup aggregates across the day', async () => {
    await weatherHistory.saveReadings(
      [makeReading(0, { tempf: 30 }), makeReading(60, { tempf: 70 })],
      { baseDir }
    );
    const result = await weatherHistory.queryHistory({
      baseDir, start: BASE, end: BASE + 24 * 60 * 60 * 1000, resolution: 'daily'
    });
    expect(result.count).toBe(1);
    expect(result.points[0].tempf).toEqual({ min: 30, max: 70, avg: 50, last: 70 });
  });

  test('queryHistory rejects an invalid range', async () => {
    await expect(weatherHistory.queryHistory({ baseDir, start: BASE, end: BASE })).rejects.toThrow(/end after start/);
  });

  test('getAvailableFields and getHistoryRange report stored data', async () => {
    await weatherHistory.saveReadings([makeReading(0), makeReading(5)], { baseDir });
    const fields = await weatherHistory.getAvailableFields({ baseDir });
    expect(fields).toContain('tempf');
    expect(fields).toContain('baromrelin');
    expect(fields).not.toContain('dateutc');
    await expect(weatherHistory.getHistoryRange({ baseDir })).resolves.toEqual({ first: BASE, last: BASE + 5 * 60 * 1000 });
  });

  test('empty store reports no fields and no range', async () => {
    await expect(weatherHistory.getAvailableFields({ baseDir })).resolves.toEqual([]);
    await expect(weatherHistory.getHistoryRange({ baseDir })).resolves.toEqual({ first: null, last: null });
  });
});

describe('weather history API', () => {
  let baseDir;
  let request;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 't2-weather-api-'));
    process.env.GRAPH_SAVE_PATH = baseDir;
    await weatherHistory.saveReadings([makeReading(0), makeReading(5)], { baseDir: path.join(baseDir, 'weather-history') });
    const app = express();
    app.use(express.json());
    app.use('/api/weather-history', weatherHistoryRoutes);
    request = supertest(app);
  });

  afterEach(async () => {
    delete process.env.GRAPH_SAVE_PATH;
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  test('GET /api/weather-history returns points for a range', async () => {
    const res = await request.get(`/api/weather-history?start=${BASE - 1000}&end=${BASE + 10 * 60 * 1000}&fields=tempf&maxPoints=1000`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.resolution).toBe('raw');
    expect(res.body.count).toBe(2);
    expect(res.body.points[0].tempf).toBe(50);
  });

  test('GET /api/weather-history rejects a bad range with 400', async () => {
    const res = await request.get('/api/weather-history?start=100&end=50');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  test('GET /api/weather-history/fields and /range report stored data', async () => {
    const fieldsRes = await request.get('/api/weather-history/fields');
    expect(fieldsRes.status).toBe(200);
    expect(fieldsRes.body.fields).toContain('tempf');

    const rangeRes = await request.get('/api/weather-history/range');
    expect(rangeRes.status).toBe(200);
    expect(rangeRes.body.first).toBe(BASE);
    expect(rangeRes.body.last).toBe(BASE + 5 * 60 * 1000);
  });
});
