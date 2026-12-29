/**
 * weatherHistory.js — On-disk weather history store (no native modules).
 *
 * Layout under <GRAPH_SAVE_PATH>/weather-history/ (falls back to the same
 * Saved_Graphs default the rest of the app uses):
 *   raw/YYYY-MM-DD.ndjson        one JSON object per line, one file per UTC day
 *   hourly/YYYY-MM-DD.ndjson     one aggregated bucket per hour
 *   daily/YYYY-MM-DD.ndjson      one aggregated bucket per day
 *
 * Raw 5-minute readings are kept forever. Hourly/daily rollups are rebuilt
 * from raw data whenever a bucket is queried, so they can never drift from
 * the raw files. Writes are deduplicated by timestamp (dateutc).
 */

const fs = require('fs').promises;
const path = require('path');

const VERBOSE = process.env.VERBOSE_LOGGING === 'true';

// Fields worth keeping from an Ambient Weather reading. Anything else the
// API returns is dropped so files stay small and stable.
const HISTORY_FIELDS = [
  'tempf', 'tempin', 'humidity', 'humidityin',
  'windspeedmph', 'windgustmph', 'winddir', 'windspeedmph_avg', 'windgustmph_avg',
  'hourlyrainin', 'eventrainin', 'dailyrainin', 'rainin', 'rainratein',
  'baromrelin', 'baromabsin', 'solarradiation', 'uv', 'dewptf',
  'feelslike', 'heatindex', 'windchill', 'battery', 'txid'
];

// Numeric fields aggregated into hourly/daily rollups.
const NUMERIC_FIELDS = HISTORY_FIELDS.filter((f) => f !== 'txid');

// Rain rate fields are instantaneous/rolling rates (in/hr), aggregated with min/max/avg.
// Cumulative rain counters (eventrainin, dailyrainin, rainin) can reset to 0 between storms or at midnight.
const CUMULATIVE_RAIN_FIELDS = new Set(['eventrainin', 'dailyrainin', 'rainin']);

// Per-file write queue so concurrent saveReadings calls (e.g. startup backfill + polls)
// never race on loadExistingTimestamps -> appendNdjson.
const dayWriteQueues = new Map();

function enqueueDayWrite(key, fn) {
  const prev = dayWriteQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = () => {
    if (dayWriteQueues.get(key) === next) dayWriteQueues.delete(key);
  };
  next.then(cleanup, cleanup);
  dayWriteQueues.set(key, next);
  return next;
}

function getHistoryBaseDir() {
  if (process.env.GRAPH_SAVE_PATH) {
    return path.join(process.env.GRAPH_SAVE_PATH, 'weather-history');
  }
  return path.join(__dirname, '..', '..', '..', '..', 'Saved_Graphs', 'weather-history');
}

function dayKeyFor(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function hourKeyFor(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

function filePathFor(baseDir, kind, dayKey) {
  return path.join(baseDir, kind, `${dayKey}.ndjson`);
}

function readingTimestamp(reading) {
  if (!reading || typeof reading !== 'object') return null;
  const ts = Number(reading.dateutc);
  if (Number.isFinite(ts) && ts > 0) return ts;
  const parsed = Date.parse(reading.date);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeReading(reading, source) {
  const ts = readingTimestamp(reading);
  if (ts === null) return null;
  const out = { dateutc: ts, date: new Date(ts).toISOString(), source: source || 'ambient' };
  for (const field of HISTORY_FIELDS) {
    const value = reading[field];
    if (value === undefined || value === null || value === '') continue;
    const num = Number(value);
    out[field] = Number.isFinite(num) ? num : value;
  }
  return out;
}

async function readNdjson(filePath) {
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Skip a corrupt line rather than losing the whole day.
    }
  }
  return rows;
}

async function appendNdjson(filePath, rows) {
  if (!rows.length) return;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

async function writeNdjson(filePath, rows) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, content, 'utf8');
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    // Fallback on Windows/filesystems where rename over existing file can fail
    await fs.writeFile(filePath, content, 'utf8');
    await fs.unlink(tmpPath).catch(() => {});
  }
}

function computeCumulativeRainTotal(values) {
  if (!values.length) return 0;
  if (values.length === 1) return Math.max(0, values[0]);
  let total = 0;
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1];
    const curr = values[i];
    if (curr >= prev) {
      total += curr - prev;
    } else if (curr > 0) {
      // Counter reset (e.g. midnight daily reset or new storm event)
      total += curr;
    }
  }
  return total;
}

function aggregateBucket(readings, bucketStartMs, bucketSizeMs, kind) {
  const sorted = [...readings].sort((a, b) => a.dateutc - b.dateutc);
  const sources = new Set(sorted.map((r) => r.source || 'ambient'));
  const source = sources.size > 1 ? 'mixed' : (sorted[0]?.source || 'ambient');
  const bucket = {
    dateutc: bucketStartMs,
    date: new Date(bucketStartMs).toISOString(),
    resolution: kind,
    count: sorted.length,
    source
  };
  for (const field of NUMERIC_FIELDS) {
    const values = sorted.map((r) => r[field]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (!values.length) continue;
    if (CUMULATIVE_RAIN_FIELDS.has(field)) {
      bucket[field] = {
        total: computeCumulativeRainTotal(values),
        max: Math.max(...values),
        last: values[values.length - 1]
      };
    } else {
      bucket[field] = {
        min: Math.min(...values),
        max: Math.max(...values),
        avg: values.reduce((sum, v) => sum + v, 0) / values.length,
        last: values[values.length - 1]
      };
    }
  }
  return bucket;
}

function groupAndAggregate(rows, bucketMs, kind) {
  if (!rows.length) return [];
  const buckets = new Map();
  for (const row of rows) {
    const bucketStart = Math.floor(row.dateutc / bucketMs) * bucketMs;
    let list = buckets.get(bucketStart);
    if (!list) {
      list = [];
      buckets.set(bucketStart, list);
    }
    list.push(row);
  }
  const starts = [...buckets.keys()].sort((a, b) => a - b);
  return starts.map((start) => aggregateBucket(buckets.get(start), start, bucketMs, kind));
}

async function rebuildDayRollups(baseDir, dayKey, dayRows) {
  const hourlyRows = groupAndAggregate(dayRows, 60 * 60 * 1000, 'hourly');
  const dailyRows = groupAndAggregate(dayRows, 24 * 60 * 60 * 1000, 'daily');
  await writeNdjson(filePathFor(baseDir, 'hourly', dayKey), hourlyRows);
  await writeNdjson(filePathFor(baseDir, 'daily', dayKey), dailyRows);
  return { hourlyRows, dailyRows };
}

async function saveReadings(readings, options = {}) {
  const baseDir = options.baseDir || getHistoryBaseDir();
  const source = options.source || 'ambient';
  const byDay = new Map();
  for (const reading of readings || []) {
    const normalized = normalizeReading(reading, source);
    if (!normalized) continue;
    const key = dayKeyFor(normalized.dateutc);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(normalized);
  }

  let saved = 0;
  let skipped = 0;
  for (const [dayKey, dayReadings] of byDay) {
    const dayResult = await enqueueDayWrite(`${baseDir}:${dayKey}`, async () => {
      const existingRows = await readNdjson(filePathFor(baseDir, 'raw', dayKey));
      const existing = new Set(existingRows.map((r) => r.dateutc).filter((t) => Number.isFinite(t)));
      const fresh = [];
      let daySkipped = 0;
      for (const reading of dayReadings) {
        if (existing.has(reading.dateutc)) {
          daySkipped++;
        } else {
          existing.add(reading.dateutc);
          fresh.push(reading);
        }
      }
      if (fresh.length) {
        fresh.sort((a, b) => a.dateutc - b.dateutc);
        await appendNdjson(filePathFor(baseDir, 'raw', dayKey), fresh);
        await rebuildDayRollups(baseDir, dayKey, existingRows.concat(fresh));
      }
      return { saved: fresh.length, skipped: daySkipped };
    });
    saved += dayResult.saved;
    skipped += dayResult.skipped;
  }
  if (VERBOSE && (saved || skipped)) {
    console.log(`[WeatherHistory] saved ${saved} reading(s), skipped ${skipped} duplicate(s)`);
  }
  return { saved, skipped };
}

async function loadRawRange(baseDir, startMs, endMs) {
  const rows = [];
  const firstDay = dayKeyFor(startMs);
  const lastDay = dayKeyFor(endMs);
  const cursor = new Date(`${firstDay}T00:00:00.000Z`);
  const last = new Date(`${lastDay}T00:00:00.000Z`);
  while (cursor <= last) {
    const dayRows = await readNdjson(filePathFor(baseDir, 'raw', dayKeyFor(cursor.getTime())));
    for (const row of dayRows) {
      if (row.dateutc >= startMs && row.dateutc <= endMs) rows.push(row);
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  rows.sort((a, b) => a.dateutc - b.dateutc);
  return rows;
}

async function loadRollupRange(baseDir, kind, startMs, endMs) {
  const bucketMs = kind === 'hourly' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const rows = [];
  const firstDay = dayKeyFor(startMs);
  const lastDay = dayKeyFor(endMs);
  const cursor = new Date(`${firstDay}T00:00:00.000Z`);
  const last = new Date(`${lastDay}T00:00:00.000Z`);
  while (cursor <= last) {
    const dayKey = dayKeyFor(cursor.getTime());
    const rollupPath = filePathFor(baseDir, kind, dayKey);
    let dayRows = null;
    try {
      await fs.access(rollupPath);
      dayRows = await readNdjson(rollupPath);
    } catch {
      // Backfill rollup on demand if raw data exists without a persisted summary file
      const rawDay = await readNdjson(filePathFor(baseDir, 'raw', dayKey));
      if (rawDay.length) {
        const built = await enqueueDayWrite(`${baseDir}:${dayKey}`, () =>
          rebuildDayRollups(baseDir, dayKey, rawDay)
        );
        dayRows = kind === 'hourly' ? built.hourlyRows : built.dailyRows;
      } else {
        dayRows = [];
      }
    }
    for (const row of dayRows) {
      if (row.dateutc + bucketMs > startMs && row.dateutc <= endMs) rows.push(row);
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  rows.sort((a, b) => a.dateutc - b.dateutc);
  return rows;
}

function chooseResolution(startMs, endMs, maxPoints) {
  const spanMs = Math.max(0, endMs - startMs);
  const limit = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 1000;
  if (spanMs <= 48 * 60 * 60 * 1000 && spanMs / (5 * 60 * 1000) <= limit) return 'raw';
  if (spanMs / (60 * 60 * 1000) <= limit) return 'hourly';
  return 'daily';
}

function projectFields(rows, fields) {
  if (!Array.isArray(fields) || !fields.length) return rows;
  const wanted = new Set(fields);
  return rows.map((row) => {
    const out = { dateutc: row.dateutc, date: row.date };
    if (row.resolution) out.resolution = row.resolution;
    if (row.count !== undefined) out.count = row.count;
    if (row.source) out.source = row.source;
    for (const key of Object.keys(row)) {
      if (wanted.has(key)) out[key] = row[key];
    }
    return out;
  });
}

async function queryHistory(options = {}) {
  const baseDir = options.baseDir || getHistoryBaseDir();
  const startMs = Number(options.start);
  const endMs = Number(options.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error('start and end must be valid timestamps with end after start');
  }
  const resolution = options.resolution || chooseResolution(startMs, endMs, options.maxPoints);
  let rows;
  if (resolution === 'raw') {
    rows = await loadRawRange(baseDir, startMs, endMs);
  } else if (resolution === 'hourly') {
    rows = await loadRollupRange(baseDir, 'hourly', startMs, endMs);
  } else {
    rows = await loadRollupRange(baseDir, 'daily', startMs, endMs);
  }
  return {
    start: startMs,
    end: endMs,
    resolution,
    count: rows.length,
    points: projectFields(rows, options.fields)
  };
}

async function getAvailableFields(options = {}) {
  const baseDir = options.baseDir || getHistoryBaseDir();
  const fields = new Set();
  let entries = [];
  try {
    entries = await fs.readdir(path.join(baseDir, 'raw'));
  } catch {
    return [];
  }
  entries.sort().reverse();
  for (const entry of entries.slice(0, 7)) {
    const rows = await readNdjson(path.join(baseDir, 'raw', entry));
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!['dateutc', 'date', 'source'].includes(key)) fields.add(key);
      }
    }
    if (fields.size) break;
  }
  return [...fields].sort();
}

async function getHistoryRange(options = {}) {
  const baseDir = options.baseDir || getHistoryBaseDir();
  let entries = [];
  try {
    entries = await fs.readdir(path.join(baseDir, 'raw'));
  } catch {
    return { first: null, last: null };
  }
  entries = entries.filter((e) => e.endsWith('.ndjson')).sort();
  if (!entries.length) return { first: null, last: null };
  const firstRows = await readNdjson(path.join(baseDir, 'raw', entries[0]));
  const lastRows = await readNdjson(path.join(baseDir, 'raw', entries[entries.length - 1]));
  const first = firstRows.length ? Math.min(...firstRows.map((r) => r.dateutc)) : null;
  const last = lastRows.length ? Math.max(...lastRows.map((r) => r.dateutc)) : null;
  return { first, last };
}

module.exports = {
  HISTORY_FIELDS,
  NUMERIC_FIELDS,
  getHistoryBaseDir,
  dayKeyFor,
  hourKeyFor,
  readingTimestamp,
  normalizeReading,
  saveReadings,
  aggregateBucket,
  loadRawRange,
  chooseResolution,
  queryHistory,
  getAvailableFields,
  getHistoryRange
};
