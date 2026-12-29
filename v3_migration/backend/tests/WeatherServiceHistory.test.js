/**
 * WeatherServiceHistory.test.js — weatherService history integration.
 *
 * Covers: saving every Ambient reading (not just data[0]), backfill paging
 * with endDate and 1 req/s pacing, live-point push, and fallback marking.
 */

const fs = require('fs').promises;
const os = require('os');
const path = require('path');

jest.mock('node-fetch', () => jest.fn());
jest.mock('../src/logging/logger', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

const fetch = require('node-fetch');
const weatherService = require('../src/weather/weatherService');
const weatherHistory = require('../src/weather/weatherHistory');

const BASE = Date.UTC(2026, 0, 15, 12, 0, 0);

function ambientPage(startOffsetMin, count) {
  return Array.from({ length: count }, (_, i) => {
    const ts = BASE + (startOffsetMin - i * 5) * 60 * 1000;
    return { dateutc: ts, date: new Date(ts).toISOString(), tempf: 50 + i, humidity: 40 };
  });
}

function mockFetchJson(payload) {
  fetch.mockResolvedValueOnce({ ok: true, json: async () => payload });
}

describe('weatherService history', () => {
  let baseDir;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 't2-weather-svc-'));
    process.env.GRAPH_SAVE_PATH = baseDir;
    process.env.AMBIENT_MAC_ADDRESS = 'AA:BB:CC:DD:EE:FF';
    process.env.AMBIENT_API_KEY = 'key';
    process.env.AMBIENT_APPLICATION_KEY = 'appkey';
    fetch.mockReset();
    weatherService.stopHistoryPolling();
  });

  afterEach(async () => {
    weatherService.stopHistoryPolling();
    weatherService.setHistoryPointHandler(null);
    delete process.env.GRAPH_SAVE_PATH;
    delete process.env.AMBIENT_MAC_ADDRESS;
    delete process.env.AMBIENT_API_KEY;
    delete process.env.AMBIENT_APPLICATION_KEY;
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  test('fetchFromAmbientWeather saves every reading, emits live point, and returns the newest', async () => {
    const handler = jest.fn();
    weatherService.setHistoryPointHandler(handler);
    mockFetchJson(ambientPage(0, 3));
    const newest = await weatherService.fetchFromAmbientWeather();
    expect(newest.dateutc).toBe(BASE);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain('/v1/devices/AA:BB:CC:DD:EE:FF');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toMatchObject({ dateutc: BASE, source: 'ambient' });

    const rows = await weatherHistory.loadRawRange(
      path.join(baseDir, 'weather-history'), BASE - 15 * 60 * 1000, BASE + 1000
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.dateutc)).toEqual([BASE - 10 * 60 * 1000, BASE - 5 * 60 * 1000, BASE]);
  });

  test('backfillHistory stops early once a page has no new readings', async () => {
    const page = ambientPage(0, 288);
    await weatherHistory.saveReadings(page, { baseDir: path.join(baseDir, 'weather-history') });
    const fetchPage = jest.fn().mockResolvedValue(page);
    const result = await weatherService.backfillHistory({ fetchPage, sleep: jest.fn(), minIntervalMs: 0, maxPages: 10 });
    expect(result.pages).toBe(1);
    expect(result.saved).toBe(0);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  test('initWeatherHistory only fetches 1 page on startup', async () => {
    const fetchPage = jest.fn().mockResolvedValue(ambientPage(0, 288));
    await weatherService.initWeatherHistory({ fetchPage, sleep: jest.fn(), minIntervalMs: 0, intervalMs: 60000 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  test('backfillHistory pages with endDate and paces requests at 1/sec', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    const fetchPage = jest.fn()
      .mockResolvedValueOnce(ambientPage(0, 288)) // full page -> keep walking
      .mockResolvedValueOnce(ambientPage(-288 * 5, 2)); // short page -> stop
    const result = await weatherService.backfillHistory({ fetchPage, sleep, minIntervalMs: 1000, maxPages: 5 });
    expect(result.pages).toBe(2);
    expect(result.saved).toBe(290);
    expect(fetchPage).toHaveBeenNthCalledWith(1, undefined);
    expect(fetchPage).toHaveBeenNthCalledWith(2, BASE - 287 * 5 * 60 * 1000 - 1);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  test('backfillHistory respects maxPages and reports not-configured', async () => {
    const fetchPage = jest.fn().mockResolvedValue(ambientPage(0, 288));
    const result = await weatherService.backfillHistory({ fetchPage, sleep: jest.fn(), minIntervalMs: 0, maxPages: 2 });
    expect(result.pages).toBe(2);
    expect(fetchPage).toHaveBeenCalledTimes(2);

    delete process.env.AMBIENT_MAC_ADDRESS;
    await expect(weatherService.backfillHistory({})).resolves.toMatchObject({ notConfigured: true });
  });

  test('pollHistoryOnce saves and pushes the newest reading live', async () => {
    const handler = jest.fn();
    weatherService.setHistoryPointHandler(handler);
    const result = await weatherService.pollHistoryOnce({ fetchPage: async () => ambientPage(0, 2) });
    expect(result.dateutc).toBe(BASE);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toMatchObject({ dateutc: BASE, source: 'ambient' });
  });

  test('pollHistoryOnce does not push when nothing new was saved', async () => {
    const handler = jest.fn();
    weatherService.setHistoryPointHandler(handler);
    const page = ambientPage(0, 2);
    await weatherService.pollHistoryOnce({ fetchPage: async () => page });
    await weatherService.pollHistoryOnce({ fetchPage: async () => page });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('fetchFromOpenMeteo marks readings as fallback in history', async () => {
    delete process.env.AMBIENT_MAC_ADDRESS;
    mockFetchJson({
      current: { temperature_2m: 10, relative_humidity_2m: 50, wind_speed_10m: 10, wind_direction_10m: 90 },
      hourly: { precipitation: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }
    });
    const data = await weatherService.fetchFromOpenMeteo();
    expect(data._source).toBe('open-meteo');
    const rows = await weatherHistory.loadRawRange(
      path.join(baseDir, 'weather-history'), Date.now() - 60 * 1000, Date.now() + 60 * 1000
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('fallback');
  });
});
