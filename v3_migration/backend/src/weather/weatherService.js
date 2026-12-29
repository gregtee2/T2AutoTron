const logger = require('../logging/logger');
const fetch = require('node-fetch');
const weatherHistory = require('./weatherHistory');

let cachedWeather = null;
let lastFetchTime = null;
let weatherSource = null; // Track which source provided the data
let ambientFailed = false; // Track if we've already logged Ambient failure
let staleWarned = false; // Track if we've warned about stale data
const CACHE_TIMEOUT = 15 * 60 * 1000;

let historyTimer = null;
let historyPolling = false;
let backfillRunning = false;
let onHistoryPoint = null; // Optional callback: (reading) => void, wired to socket.io by server.js

const HISTORY_POLL_INTERVAL_MS = 5 * 60 * 1000;
const AMBIENT_MIN_REQUEST_INTERVAL_MS = 1000; // Ambient rate limit: 1 request/second
const AMBIENT_PAGE_SIZE = 288; // Readings per /v1/devices/<MAC> response (~24h at 5 min)

/**
 * Weather codes from Open-Meteo to condition strings
 * https://open-meteo.com/en/docs#weathervariables
 */
function getOpenMeteoCondition(code) {
  const conditions = {
    0: 'clear', 1: 'partly-cloudy', 2: 'partly-cloudy', 3: 'cloudy',
    45: 'fog', 48: 'fog',
    51: 'drizzle', 53: 'drizzle', 55: 'drizzle',
    61: 'rain', 63: 'rain', 65: 'heavy-rain',
    71: 'snow', 73: 'snow', 75: 'heavy-snow',
    77: 'snow', 80: 'rain', 81: 'rain', 82: 'heavy-rain',
    85: 'snow', 86: 'heavy-snow',
    95: 'thunderstorm', 96: 'thunderstorm', 99: 'thunderstorm'
  };
  return conditions[code] || 'unknown';
}

function getAmbientCredentials() {
  const mac = process.env.AMBIENT_MAC_ADDRESS;
  const apiKey = process.env.AMBIENT_API_KEY;
  const appKey = process.env.AMBIENT_APPLICATION_KEY;
  if (!mac || !apiKey || !appKey) return null;
  return { mac, apiKey, appKey };
}

function buildAmbientUrl(credentials, endDateMs) {
  let url = `https://rt.ambientweather.net/v1/devices/${credentials.mac}?apiKey=${credentials.apiKey}&applicationKey=${credentials.appKey}`;
  if (Number.isFinite(endDateMs)) url += `&endDate=${endDateMs}`;
  return url;
}

async function fetchAmbientPage(endDateMs) {
  const credentials = getAmbientCredentials();
  if (!credentials) return null;
  const response = await fetch(buildAmbientUrl(credentials, endDateMs), {
    timeout: 10000,
    headers: { 'User-Agent': 'T2AutoTron/1.0' }
  });
  if (!response.ok) throw new Error(`Ambient Weather HTTP error! Status: ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data) || !data.length) throw new Error('No weather data returned from Ambient Weather');
  return data;
}

function emitNewestIfSaved(newest, source, saveResult) {
  if (!saveResult || saveResult.saved <= 0 || typeof onHistoryPoint !== 'function') return;
  try {
    const normalized = weatherHistory.normalizeReading(newest, source);
    if (normalized) onHistoryPoint(normalized);
  } catch (err) {
    logger.log(`Weather history live push failed: ${err.message}`, 'warn');
  }
}

/**
 * Fetch the newest Ambient readings and save every one of them to history.
 * Returns the newest reading (data[0]) for the live weather cache.
 */
async function fetchFromAmbientWeather() {
  const data = await fetchAmbientPage();
  if (!data) return null;
  weatherSource = 'ambient';
  try {
    const result = await weatherHistory.saveReadings(data, { source: 'ambient' });
    emitNewestIfSaved(data[0], 'ambient', result);
  } catch (err) {
    logger.log(`Weather history save failed: ${err.message}`, 'warn');
  }
  return data[0]; // Ambient Weather already returns data in the expected format
}

/**
 * Walk back in time with Ambient's endDate parameter, saving each page,
 * until already-stored data is reached (unless force=true) or `maxPages` is hit.
 * Stays within Ambient's 1 request/second limit.
 */
async function backfillHistory(options = {}) {
  if (backfillRunning) return { pages: 0, saved: 0, skipped: 0, alreadyRunning: true };
  const credentials = getAmbientCredentials();
  if (!credentials) return { pages: 0, saved: 0, skipped: 0, notConfigured: true };
  const maxPages = Number.isFinite(options.maxPages) && options.maxPages > 0 ? options.maxPages : 24;
  const minIntervalMs = Number.isFinite(options.minIntervalMs) ? options.minIntervalMs : AMBIENT_MIN_REQUEST_INTERVAL_MS;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const fetchPage = options.fetchPage || fetchAmbientPage;
  const force = Boolean(options.force);

  backfillRunning = true;
  let pages = 0;
  let saved = 0;
  let skipped = 0;
  let endDateMs = Number.isFinite(options.endDateMs) ? options.endDateMs : undefined;
  try {
    while (pages < maxPages) {
      if (pages > 0 && minIntervalMs > 0) await sleep(minIntervalMs);
      const page = await fetchPage(endDateMs);
      if (!page || !page.length) break;
      const result = await weatherHistory.saveReadings(page, { source: 'ambient' });
      saved += result.saved;
      skipped += result.skipped;
      pages++;
      // Stop once we've caught up to already-stored readings (unless forced to keep walking).
      if (!force && result.saved === 0) break;
      const oldest = page.reduce((min, r) => {
        const ts = weatherHistory.readingTimestamp(r);
        return ts !== null && (min === null || ts < min) ? ts : min;
      }, null);
      if (oldest === null) break;
      // A short page means we reached the start of available data.
      if (page.length < AMBIENT_PAGE_SIZE) break;
      endDateMs = oldest - 1;
    }
    if (pages > 0) logger.log(`Weather history backfill: ${pages} page(s), ${saved} new reading(s)`, 'info');
    return { pages, saved, skipped };
  } catch (err) {
    logger.log(`Weather history backfill failed: ${err.message}`, 'warn');
    return { pages, saved, skipped, error: err.message };
  } finally {
    backfillRunning = false;
  }
}

/**
 * Save the newest reading to history and push it live. Used by the 5-minute
 * history poll so the viewer updates even between cache refreshes.
 */
async function pollHistoryOnce(options = {}) {
  const fetchPage = options.fetchPage || fetchAmbientPage;
  const data = await fetchPage();
  if (!data || !data.length) return null;
  const newest = data[0];
  const result = await weatherHistory.saveReadings(data, { source: 'ambient' });
  emitNewestIfSaved(newest, 'ambient', result);
  return newest;
}

function startHistoryPolling(options = {}) {
  if (historyTimer) return historyTimer;
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
    ? options.intervalMs
    : HISTORY_POLL_INTERVAL_MS;
  historyTimer = setInterval(async () => {
    if (historyPolling) return;
    historyPolling = true;
    try {
      await pollHistoryOnce(options);
    } catch (err) {
      logger.log(`Weather history poll failed: ${err.message}`, 'warn');
    } finally {
      historyPolling = false;
    }
  }, intervalMs);
  if (typeof historyTimer.unref === 'function') historyTimer.unref();
  return historyTimer;
}

function stopHistoryPolling() {
  if (historyTimer) {
    clearInterval(historyTimer);
    historyTimer = null;
  }
}

function setHistoryPointHandler(handler) {
  onHistoryPoint = typeof handler === 'function' ? handler : null;
}

/**
 * Startup: backfill any gap from the readings Ambient returns (1 page = ~24h),
 * then start the 5-minute poll. Safe to call when Ambient is not configured.
 */
async function initWeatherHistory(options = {}) {
  try {
    await backfillHistory({ maxPages: 1, ...options });
  } catch (err) {
    logger.log(`Weather history startup backfill failed: ${err.message}`, 'warn');
  }
  startHistoryPolling(options);
}

/**
 * Fallback: Fetch from Open-Meteo (free, no API key required)
 * Transforms data to match Ambient Weather format for compatibility.
 * Readings are marked source 'fallback' so history never mixes them in
 * silently with real station data.
 */
async function fetchFromOpenMeteo() {
  // Get location from settings (global location configured in Settings panel)
  const lat = process.env.LOCATION_LATITUDE || '32.7767';  // Default: Dallas, TX
  const lon = process.env.LOCATION_LONGITUDE || '-96.7970';

  // Fetch current weather + hourly precipitation
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m&hourly=precipitation&timezone=auto&forecast_days=1`;

  const response = await fetch(url, { timeout: 10000, headers: { 'User-Agent': 'T2AutoTron/1.0' } });
  if (!response.ok) throw new Error(`Open-Meteo HTTP error! Status: ${response.status}`);
  const data = await response.json();

  if (!data?.current) throw new Error('No weather data returned from Open-Meteo');

  // Calculate hourly rain from the hourly precipitation array
  const now = new Date();
  const currentHour = now.getHours();
  const hourlyPrecip = data.hourly?.precipitation || [];
  const hourlyRain = hourlyPrecip[currentHour] || 0;

  // Transform Open-Meteo format to Ambient Weather format for compatibility
  const transformed = {
    // Temperature: Open-Meteo returns Celsius, convert to Fahrenheit
    tempf: data.current.temperature_2m * 9/5 + 32,

    // Humidity percentage (same format)
    humidity: data.current.relative_humidity_2m,

    // Wind speed: Open-Meteo returns km/h, convert to mph
    windspeedmph: data.current.wind_speed_10m * 0.621371,

    // Wind direction in degrees (same format)
    winddir: data.current.wind_direction_10m,

    // Rain data: Open-Meteo provides mm, convert to inches
    hourlyrainin: hourlyRain * 0.0393701,
    eventrainin: 0, // Open-Meteo doesn't track events
    dailyrainin: hourlyPrecip.reduce((sum, val) => sum + (val || 0), 0) * 0.0393701,

    // Solar radiation not available from Open-Meteo basic endpoint
    // (Would need separate solar API call)
    solarradiation: null,

    // Metadata
    date: new Date().toISOString(),
    dateutc: Date.now(),
    _source: 'open-meteo',
    _location: { latitude: lat, longitude: lon }
  };

  weatherSource = 'open-meteo';
  try {
    const result = await weatherHistory.saveReadings([transformed], { source: 'fallback' });
    emitNewestIfSaved(transformed, 'fallback', result);
  } catch (err) {
    logger.log(`Weather history fallback save failed: ${err.message}`, 'warn');
  }
  // Removed spammy success log - Open-Meteo just works

  return transformed;
}

async function fetchWeatherData(forceRefresh = false) {
  if (lastFetchTime && (Date.now() - lastFetchTime) > CACHE_TIMEOUT) {
    // Cache expired - just clear it, no need to log
    cachedWeather = null;
  }

  if (cachedWeather && !forceRefresh) {
    // Returning cached data - no need to log every time
    return cachedWeather;
  }

  // Try sources in order: Ambient Weather (most detailed) -> Open-Meteo (free fallback)
  try {
    // Try Ambient Weather first (personal weather station - most accurate)
    cachedWeather = await fetchFromAmbientWeather();
    if (cachedWeather) {
      lastFetchTime = Date.now();
      // Success - no need to log every 3 minutes
      return cachedWeather;
    }
  } catch (error) {
    // Only log on first failure, not repeatedly
    if (!ambientFailed) {
      logger.log(`Ambient Weather failed: ${error.message}`, 'warn');
      ambientFailed = true;
    }
  }

  // Fallback to Open-Meteo (free, no API key needed)
  try {
    cachedWeather = await fetchFromOpenMeteo();
    lastFetchTime = Date.now();
    // Success - no need to log
    return cachedWeather;
  } catch (error) {
    logger.log(`Open-Meteo fallback failed: ${error.message}`, 'error');
  }

  // Return cached data if available, even if stale
  if (cachedWeather) {
    // Stale data - only warn once
    if (!staleWarned) {
      logger.log('Returning stale cached weather data', 'warn');
      staleWarned = true;
    }
    return cachedWeather;
  }

  return null;
}

function getWeatherSource() {
  return weatherSource;
}

module.exports = {
  fetchWeatherData,
  getWeatherSource,
  fetchFromAmbientWeather,
  fetchFromOpenMeteo,
  fetchAmbientPage,
  backfillHistory,
  pollHistoryOnce,
  startHistoryPolling,
  stopHistoryPolling,
  setHistoryPointHandler,
  initWeatherHistory,
  getAmbientCredentials,
  HISTORY_POLL_INTERVAL_MS,
  AMBIENT_MIN_REQUEST_INTERVAL_MS,
  AMBIENT_PAGE_SIZE
};
