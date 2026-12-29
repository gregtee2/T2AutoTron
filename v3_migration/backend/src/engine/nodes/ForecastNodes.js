/**
 * ForecastNodes.js - Backend implementation of forecast-based logic nodes
 *
 * Pure Node.js implementation - no React/browser dependencies.
 * Pulls precipitation probability from the same services the 5-Day Forecast
 * panel uses (forecastService.fetchForecastData / fetchHourlyRainForecast),
 * so node behavior matches what the user sees in the panel.
 *
 * Tick safety: data() is called every 100ms. Forecasts are cached in-memory
 * and only re-fetched when the cache is stale (15 min) or when a day rolls
 * over. `now` is injectable for tests via properties._nowOverride.
 */

const registry = require('../BackendNodeRegistry');

const VERBOSE = process.env.VERBOSE_LOGGING === 'true';

const FORECAST_CACHE_MS = 15 * 60 * 1000;

// Module-level caches shared across all forecast node instances.
const forecastCache = { data: null, fetchedAt: 0, dayKey: null };
const hourlyCache = { data: null, fetchedAt: 0, dayKey: null, dayOffset: null };

function todayKey(now) {
  return `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
}

function isFractionScale(daily) {
  if (!Array.isArray(daily) || daily.length === 0) return false;
  if (daily.some(d => d && (d.precipUnit === 'fraction' || (d.precip === undefined && typeof d.pop === 'number')))) {
    return true;
  }
  const nums = daily.map(d => d?.precip).filter(v => typeof v === 'number' && !Number.isNaN(v));
  // Both Open-Meteo and formatted OpenWeatherMap return 0-100 integers; treat the
  // series as fractions only if values stay <= 1 and at least one is a decimal in (0, 1).
  return nums.length > 0 && nums.every(v => v >= 0 && v <= 1) && nums.some(v => v > 0 && v < 1);
}

function asPercent(value, isFraction = false) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  if (isFraction || (value > 0 && value < 1)) return Math.round(value * 100);
  return Math.round(value);
}

async function loadForecastData(now, haToken) {
  const key = todayKey(now);
  if (forecastCache.data && forecastCache.dayKey === key &&
      (now.getTime() - forecastCache.fetchedAt) < FORECAST_CACHE_MS) {
    return forecastCache.data;
  }
  try {
    const { fetchForecastData } = require('../../weather/forecastService');
    const data = await fetchForecastData(false, haToken || null);
    if (Array.isArray(data) && data.length > 0) {
      forecastCache.data = data;
      forecastCache.fetchedAt = now.getTime();
      forecastCache.dayKey = key;
      return data;
    }
  } catch (err) {
    console.error('[ForecastLogicNode] Failed to fetch forecast:', err.message);
  }
  return forecastCache.data; // stale cache beats nothing
}

async function loadHourlyRainData(now, dayOffset, haToken) {
  const key = todayKey(now);
  if (hourlyCache.data && hourlyCache.dayKey === key && hourlyCache.dayOffset === dayOffset &&
      (now.getTime() - hourlyCache.fetchedAt) < FORECAST_CACHE_MS) {
    return hourlyCache.data;
  }
  try {
    const { fetchHourlyRainForecast } = require('../../weather/forecastService');
    const data = await fetchHourlyRainForecast(dayOffset, haToken || null);
    if (data && Array.isArray(data.hours)) {
      hourlyCache.data = data;
      hourlyCache.fetchedAt = now.getTime();
      hourlyCache.dayKey = key;
      hourlyCache.dayOffset = dayOffset;
      return data;
    }
  } catch (err) {
    console.error('[ForecastLogicNode] Failed to fetch hourly rain forecast:', err.message);
  }
  return hourlyCache.data;
}

/**
 * Evaluate a forecast-rain condition from the daily forecast array.
 * Pure function — exported for tests.
 *
 * @param {Array} daily - entries from fetchForecastData, each with `precip`
 * @param {object} props - { forecastDays: number, precipThreshold: number, precipInvert: boolean }
 * @returns {{ value: number|null, condition: boolean }}
 */
function evaluateDailyPrecip(daily, props) {
  if (!Array.isArray(daily) || daily.length === 0) return { value: null, condition: false };
  const days = Math.max(1, Math.min(5, props.forecastDays || 1));
  const window = daily.slice(0, days);
  const fractionScale = isFractionScale(daily);
  const values = window
    .map(d => asPercent(d?.precip !== undefined ? d.precip : d?.pop, fractionScale))
    .filter(v => v !== null);
  if (values.length === 0) return { value: null, condition: false };
  const value = Math.max(...values);
  let condition = value >= props.precipThreshold;
  if (props.precipInvert) condition = !condition;
  return { value, condition };
}

/**
 * Evaluate a forecast-rain condition from hourly rain data.
 * Pure function — exported for tests.
 *
 * @param {object} hourly - result of fetchHourlyRainForecast ({ hours: [...], dayOffset? })
 * @param {number} nowMs - current time in ms
 * @param {object} props - { hourlyWindowHours: number, hourlyThreshold: number, hourlyInvert: boolean, hourlyDayOffset?: number }
 * @returns {{ value: number|null, condition: boolean }}
 */
function evaluateHourlyPrecip(hourly, nowMs, props) {
  if (!hourly || !Array.isArray(hourly.hours) || hourly.hours.length === 0) {
    return { value: null, condition: false };
  }
  const windowHours = Math.max(1, Math.min(48, props.hourlyWindowHours || 24));
  const dayOffset = Math.max(0, Number(props.hourlyDayOffset ?? hourly.dayOffset) || 0);
  let windowStartMs = nowMs;
  if (dayOffset > 0) {
    const startDate = new Date(nowMs);
    startDate.setHours(0, 0, 0, 0);
    startDate.setDate(startDate.getDate() + dayOffset);
    windowStartMs = startDate.getTime();
  }
  const cutoff = windowStartMs + windowHours * 60 * 60 * 1000;
  const values = hourly.hours
    .filter(h => {
      const t = Date.parse(h.time);
      return !Number.isNaN(t) && t >= windowStartMs && t < cutoff;
    })
    .map(h => (typeof h.probability === 'number' ? h.probability : null))
    .filter(v => v !== null);
  if (values.length === 0) return { value: null, condition: false };
  const value = Math.max(...values);
  let condition = value >= props.hourlyThreshold;
  if (props.hourlyInvert) condition = !condition;
  return { value, condition };
}

class ForecastLogicNode {
  constructor() {
    this.id = null;
    this.label = 'Forecast Logic';
    this.properties = {
      // Daily forecast (5-Day panel data)
      dailyEnabled: true,
      forecastDays: 1,
      precipThreshold: 70,
      precipInvert: false,
      // Hourly rain forecast (next N hours)
      hourlyEnabled: true,
      hourlyWindowHours: 24,
      hourlyThreshold: 70,
      hourlyInvert: false,
      hourlyDayOffset: 0,
      // Combined output mode
      logicType: 'OR',
      // Runtime-only
      _lastEval: {},
      _lastForecast: null,
      debug: false
    };
  }

  restore(data) {
    if (data.properties) {
      Object.assign(this.properties, data.properties);
      // Runtime state is recomputed on first tick.
      delete this.properties._lastForecast;
    }
  }

  async data(inputs) {
    const now = this.properties._nowOverride ? new Date(this.properties._nowOverride) : new Date();
    const p = this.properties;
    const results = { daily: false, hourly: false };

    if (p.dailyEnabled) {
      const daily = await loadForecastData(now, p.haToken);
      const { value, condition } = evaluateDailyPrecip(daily, p);
      results.daily = condition;
      results.dailyPrecip = value;
    } else {
      results.dailyPrecip = null;
    }

    if (p.hourlyEnabled) {
      const hourly = await loadHourlyRainData(now, p.hourlyDayOffset || 0, p.haToken);
      const { value, condition } = evaluateHourlyPrecip(hourly, now.getTime(), p);
      results.hourly = condition;
      results.hourlyPrecip = value;
    } else {
      results.hourlyPrecip = null;
    }

    const enabled = [];
    if (p.dailyEnabled) enabled.push(results.daily);
    if (p.hourlyEnabled) enabled.push(results.hourly);
    results.all = p.logicType === 'AND'
      ? (enabled.length > 0 && enabled.every(r => r))
      : enabled.some(r => r);

    p._lastEval = { daily: results.daily, hourly: results.hourly, all: results.all };

    if (VERBOSE || p.debug) {
      console.log(`[ForecastLogicNode] daily=${results.daily} (${results.dailyPrecip}%) hourly=${results.hourly} (${results.hourlyPrecip}%) all=${results.all}`);
    }

    return {
      all: results.all,
      daily_rain: results.daily,
      hourly_rain: results.hourly,
      daily_precip: results.dailyPrecip,
      hourly_precip: results.hourlyPrecip
    };
  }
}

registry.register('ForecastLogicNode', ForecastLogicNode);

module.exports = {
  ForecastLogicNode,
  evaluateDailyPrecip,
  evaluateHourlyPrecip,
  asPercent,
  _caches: { forecastCache, hourlyCache }
};
