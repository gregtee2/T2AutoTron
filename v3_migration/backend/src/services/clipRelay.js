/**
 * clipRelay.js - Pi-side poller for the desktop clip relay.
 *
 * Polls a desktop relay (see tools/clip-relay/) for agent-authored graph
 * fragments, validates each one with the shared clip validator, and stores
 * accepted clips under <graphsDir>/clips/. Clips are never applied to a
 * graph automatically — the user pastes them manually from the editor.
 *
 * Dedupe is by SHA-256 of the file content, so re-polling is cheap and
 * re-sending the same clip never duplicates it. Invalid clips are kept out
 * of the tray and recorded in the poll log instead.
 *
 * Config (env):
 *   CLIP_RELAY_URL    e.g. http://192.168.1.50:5051  (empty = disabled)
 *   CLIP_RELAY_TOKEN  shared secret sent as X-Clip-Token
 *   CLIP_POLL_MS      poll interval (default 45000)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fetch = require('node-fetch');
const { validateFragment, summarizeFragment } = require('./clipValidation');

const VERBOSE = process.env.VERBOSE_LOGGING === 'true';

function getGraphsDir() {
  if (process.env.GRAPH_SAVE_PATH) return process.env.GRAPH_SAVE_PATH;
  return path.join(__dirname, '..', '..', '..', 'Saved_Graphs');
}

function clipsDir(graphsDir) {
  return path.join(graphsDir || getGraphsDir(), 'clips');
}

function indexPath(dir) {
  return path.join(dir, '.clip-index.json');
}

function hashContent(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function loadIndex(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath(dir), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* missing or corrupt — rebuild */ }
  return {};
}

function saveIndex(dir, index) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${indexPath(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8');
  fs.renameSync(tmp, indexPath(dir));
}

function safeClipFileName(name) {
  const base = path.basename(String(name || 'clip.json'));
  return base.replace(/[^a-zA-Z0-9._-]/g, '_') || 'clip.json';
}

function loadCatalog() {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'tools', 'node-catalog.json'),
    path.join(__dirname, '..', '..', '..', '..', 'tools', 'node-catalog.json')
  ];
  for (const p of candidates) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* try next */ }
  }
  return null;
}

/**
 * Poll the relay once. Pure-ish: fetch and catalog are injectable for tests.
 * @returns {Promise<{ checked: number, added: string[], skipped: number, rejected: Array<{name, errors}>, error?: string }>}
 */
async function pollOnce(options = {}) {
  const baseUrl = (options.baseUrl ?? process.env.CLIP_RELAY_URL ?? '').replace(/\/$/, '');
  const token = options.token ?? process.env.CLIP_RELAY_TOKEN ?? '';
  const dir = options.dir || clipsDir();
  const fetchImpl = options.fetchImpl || fetch;
  const catalog = options.catalog !== undefined ? options.catalog : loadCatalog();
  const timeoutMs = options.timeoutMs ?? 8000;

  if (!baseUrl) return { checked: 0, added: [], skipped: 0, rejected: [], error: 'CLIP_RELAY_URL not configured' };

  let list;
  try {
    const res = await fetchImpl(`${baseUrl}/clips`, {
      headers: token ? { 'X-Clip-Token': token } : {},
      timeout: timeoutMs
    });
    if (!res.ok) return { checked: 0, added: [], skipped: 0, rejected: [], error: `relay list HTTP ${res.status}` };
    list = await res.json();
  } catch (err) {
    return { checked: 0, added: [], skipped: 0, rejected: [], error: `relay list failed: ${err.message}` };
  }

  const entries = Array.isArray(list?.clips) ? list.clips : [];
  const index = loadIndex(dir);
  const result = { checked: entries.length, added: [], skipped: 0, rejected: [] };

  for (const entry of entries) {
    const name = safeClipFileName(entry.name);
    try {
      const res = await fetchImpl(`${baseUrl}/clips/${encodeURIComponent(name)}`, {
        headers: token ? { 'X-Clip-Token': token } : {},
        timeout: timeoutMs
      });
      if (!res.ok) { result.rejected.push({ name, errors: [`relay download HTTP ${res.status}`] }); continue; }
      const text = await res.text();
      const hash = hashContent(text);

      if (index[name]?.hash === hash) { result.skipped++; continue; }

      let fragment;
      try { fragment = JSON.parse(text); }
      catch { result.rejected.push({ name, errors: ['not valid JSON'] }); continue; }

      const validation = validateFragment(fragment, catalog);
      if (!validation.valid) {
        result.rejected.push({ name, errors: validation.errors });
        if (VERBOSE) console.log(`[ClipRelay] Rejected ${name}: ${validation.errors.join('; ')}`);
        continue;
      }

      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), text, 'utf8');
      index[name] = { hash, addedAt: new Date().toISOString(), summary: summarizeFragment(fragment) };
      result.added.push(name);
      if (VERBOSE) console.log(`[ClipRelay] Added clip ${name}`);
    } catch (err) {
      result.rejected.push({ name, errors: [`download failed: ${err.message}`] });
    }
  }

  saveIndex(dir, index);
  return result;
}

/**
 * List clips currently stored locally for the editor tray.
 * @returns {Array<{ name, summary, addedAt, modified }>}
 */
function listLocalClips(dir) {
  const d = dir || clipsDir();
  const index = loadIndex(d);
  const clips = [];
  try {
    for (const file of fs.readdirSync(d).filter(f => f.endsWith('.json') && !f.startsWith('.'))) {
      const stat = fs.statSync(path.join(d, file));
      clips.push({
        name: file,
        summary: index[file]?.summary || { id: file, title: file, description: '', nodeCount: 0, connectionCount: 0, gaps: [], assumptions: [] },
        addedAt: index[file]?.addedAt || null,
        modified: stat.mtime.toISOString()
      });
    }
  } catch { /* no clips dir yet */ }
  return clips.sort((a, b) => (b.modified || '').localeCompare(a.modified || ''));
}

function readLocalClip(name, dir) {
  const safe = safeClipFileName(name);
  if (safe !== name) return null; // path traversal attempt
  try {
    return JSON.parse(fs.readFileSync(path.join(dir || clipsDir(), safe), 'utf8'));
  } catch { return null; }
}

function deleteLocalClip(name, dir) {
  const safe = safeClipFileName(name);
  if (safe !== name) return false;
  const d = dir || clipsDir();
  const filePath = path.join(d, safe);
  try {
    const index = loadIndex(d);
    let hash = index[safe]?.hash;
    if (!hash) {
      try { hash = hashContent(fs.readFileSync(filePath, 'utf8')); } catch { /* ignore */ }
    }
    fs.unlinkSync(filePath);
    // Keep a tombstone with the content hash so pollOnce does not re-download
    // the same clip; a modified clip with a new hash will still be accepted.
    if (hash) {
      index[safe] = { hash, deleted: true, deletedAt: new Date().toISOString() };
    } else {
      delete index[safe];
    }
    saveIndex(d, index);
    return true;
  } catch { return false; }
}

let pollTimer = null;

/** Start the background poller (no-op when CLIP_RELAY_URL is unset). */
function startPoller(options = {}) {
  if (pollTimer) return pollTimer;
  const baseUrl = options.baseUrl ?? process.env.CLIP_RELAY_URL;
  if (!baseUrl) {
    if (VERBOSE) console.log('[ClipRelay] CLIP_RELAY_URL not set — clip relay polling disabled');
    return null;
  }
  const intervalMs = options.intervalMs ?? (Number(process.env.CLIP_POLL_MS) || 45000);
  const run = async () => {
    const result = await pollOnce(options);
    if (result.error) console.warn(`[ClipRelay] Poll failed: ${result.error}`);
    else if (result.added.length || result.rejected.length) {
      console.log(`[ClipRelay] Poll: ${result.checked} checked, ${result.added.length} added, ${result.skipped} unchanged, ${result.rejected.length} rejected`);
    }
  };
  run();
  pollTimer = setInterval(run, intervalMs);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
  return pollTimer;
}

function stopPoller() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

module.exports = {
  pollOnce, listLocalClips, readLocalClip, deleteLocalClip,
  startPoller, stopPoller, loadCatalog, clipsDir, hashContent, safeClipFileName
};
