/**
 * Clip Routes - REST API for the agent clip tray.
 *
 * Endpoints:
 * - GET    /api/engine/clips            - List locally stored clips
 * - GET    /api/engine/clips/:name      - Download one clip fragment
 * - DELETE /api/engine/clips/:name      - Remove a clip from the tray
 * - POST   /api/engine/clips            - Submit a clip directly (validated)
 * - POST   /api/engine/clips/refresh    - Poll the desktop relay now
 * - GET    /api/engine/clips/status     - Relay configuration + last poll
 *
 * Clips are validated with the shared clip validator before they are
 * stored. Storing a clip never modifies any graph — pasting is a manual,
 * editor-side action.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const requireLocalOrPin = require('../middleware/requireLocalOrPin');
const clipRelay = require('../../services/clipRelay');
const { validateFragment, summarizeFragment } = require('../../services/clipValidation');

const VERBOSE = process.env.VERBOSE_LOGGING === 'true';

let lastPoll = null;

function getCatalog() {
  return clipRelay.loadCatalog();
}

router.get('/clips/status', requireLocalOrPin, (req, res) => {
  res.json({
    success: true,
    relayConfigured: !!process.env.CLIP_RELAY_URL,
    relayUrl: process.env.CLIP_RELAY_URL || null,
    pollMs: Number(process.env.CLIP_POLL_MS) || 45000,
    lastPoll,
    clipCount: clipRelay.listLocalClips().length
  });
});

router.get('/clips', requireLocalOrPin, (req, res) => {
  res.json({ success: true, clips: clipRelay.listLocalClips() });
});

router.get('/clips/:name', requireLocalOrPin, (req, res) => {
  const fragment = clipRelay.readLocalClip(req.params.name);
  if (!fragment) return res.status(404).json({ success: false, error: 'Clip not found' });
  res.json({ success: true, fragment });
});

router.delete('/clips/:name', requireLocalOrPin, (req, res) => {
  if (!clipRelay.deleteLocalClip(req.params.name)) {
    return res.status(404).json({ success: false, error: 'Clip not found' });
  }
  res.json({ success: true });
});

router.post('/clips/refresh', requireLocalOrPin, async (req, res) => {
  if (!process.env.CLIP_RELAY_URL) {
    return res.status(400).json({ success: false, error: 'CLIP_RELAY_URL is not configured' });
  }
  const result = await clipRelay.pollOnce({ catalog: getCatalog() });
  lastPoll = { at: new Date().toISOString(), ...result };
  if (VERBOSE) console.log('[Clip API] Manual refresh:', JSON.stringify(lastPoll));
  res.json({ success: !result.error, ...result });
});

router.post('/clips', requireLocalOrPin, express.json({ limit: '2mb' }), (req, res) => {
  const fragment = req.body?.fragment || req.body;
  if (!fragment || typeof fragment !== 'object') {
    return res.status(400).json({ success: false, error: 'Request body must be a fragment object' });
  }
  const validation = validateFragment(fragment, getCatalog());
  if (!validation.valid) {
    return res.status(422).json({ success: false, error: 'Clip failed validation', errors: validation.errors, warnings: validation.warnings });
  }
  const name = clipRelay.safeClipFileName(req.body?.name || `${(fragment.fragment?.id || 'clip').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  const dir = clipRelay.clipsDir();
  fs.mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(fragment, null, 2);
  fs.writeFileSync(path.join(dir, name), text, 'utf8');
  res.json({ success: true, name, summary: summarizeFragment(fragment), warnings: validation.warnings });
});

module.exports = router;
module.exports._setLastPoll = (value) => { lastPoll = value; };
