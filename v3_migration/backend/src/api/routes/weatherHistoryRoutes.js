/**
 * weatherHistoryRoutes.js — Weather history API for the station history viewer.
 *
 * GET /api/weather-history?start=<ms>&end=<ms>&fields=a,b,c&maxPoints=1000
 *   Returns raw 5-minute points for short ranges, hourly or daily rollups
 *   for long ones (see weatherHistory.chooseResolution).
 * GET /api/weather-history/fields  — fields present in stored history
 * GET /api/weather-history/range   — first/last stored timestamps
 * POST /api/weather-history/backfill — walk back through Ambient history
 */

const express = require('express');
const router = express.Router();
const logger = require('../../logging/logger');
const requireLocalOrPin = require('../middleware/requireLocalOrPin');
const weatherHistory = require('../../weather/weatherHistory');
const weatherService = require('../../weather/weatherService');

const MAX_BACKFILL_PAGES = 365;

function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return NaN;
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return num;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

router.get('/', async (req, res) => {
  const start = parseTimestamp(req.query.start);
  const end = parseTimestamp(req.query.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return res.status(400).json({ success: false, error: 'start and end must be valid timestamps with end after start' });
  }
  const fields = typeof req.query.fields === 'string'
    ? req.query.fields.split(',').map((f) => f.trim()).filter(Boolean)
    : undefined;
  const maxPoints = Number(req.query.maxPoints);
  try {
    const result = await weatherHistory.queryHistory({
      start,
      end,
      fields,
      maxPoints: Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : undefined,
      resolution: req.query.resolution
    });
    res.json({ success: true, ...result });
  } catch (err) {
    logger.log(`Weather history query failed: ${err.message}`, 'error');
    res.status(500).json({ success: false, error: 'Failed to read weather history' });
  }
});

router.get('/fields', async (req, res) => {
  try {
    const fields = await weatherHistory.getAvailableFields();
    res.json({ success: true, fields });
  } catch (err) {
    logger.log(`Weather history fields failed: ${err.message}`, 'error');
    res.status(500).json({ success: false, error: 'Failed to read weather history fields' });
  }
});

router.get('/range', async (req, res) => {
  try {
    const range = await weatherHistory.getHistoryRange();
    res.json({ success: true, ...range });
  } catch (err) {
    logger.log(`Weather history range failed: ${err.message}`, 'error');
    res.status(500).json({ success: false, error: 'Failed to read weather history range' });
  }
});

router.post('/backfill', requireLocalOrPin, async (req, res) => {
  const rawPages = Number(req.body?.maxPages);
  const maxPages = Number.isFinite(rawPages) && rawPages > 0
    ? Math.min(Math.floor(rawPages), MAX_BACKFILL_PAGES)
    : undefined;
  const result = await weatherService.backfillHistory({
    maxPages,
    force: Boolean(req.body?.force)
  });
  if (result.error) {
    return res.status(502).json({ success: false, ...result });
  }
  res.json({ success: true, ...result });
});

module.exports = router;
