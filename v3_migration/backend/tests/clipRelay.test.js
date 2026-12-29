/**
 * Tests for the Pi-side clip relay poller: fetch -> validate -> store,
 * dedupe by content hash, reject invalid clips, local tray operations.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pollOnce, listLocalClips, readLocalClip, deleteLocalClip, loadCatalog, safeClipFileName } = require('../src/services/clipRelay');

const catalog = {
  nodes: [
    {
      label: 'Day of Week Comparison', backendSupported: true, pluginFile: 'DayOfWeekComparisonNode.js',
      inputs: [], outputs: [{ key: 'isInRange', type: 'boolean', label: 'IsInRange' }],
      properties: { mode: 'single', singleDay: 1, startDay: 1, endDay: 5, debug: false }
    },
    {
      label: 'Display', backendSupported: false, pluginFile: 'DisplayNode.js',
      inputs: [{ key: 'input', type: 'any', label: 'Input' }], outputs: [],
      properties: { value: 'Waiting' }
    }
  ]
};

const goodClip = JSON.stringify({
  fragment: { id: 'good-clip', description: 'ok', gaps: [], assumptions: [] },
  nodes: [{ id: 'dow', label: 'Day of Week Comparison', position: { x: 0, y: 0 },
    data: { id: 'dow', label: 'Day of Week Comparison', properties: { mode: 'single', singleDay: 2 } } }],
  connections: [],
  viewport: { x: 0, y: 0, k: 1 }
}, null, 2);

const badClip = JSON.stringify({
  fragment: { id: 'bad-clip' },
  nodes: [{ id: 'd', label: 'Display', position: { x: 0, y: 0 },
    data: { id: 'd', label: 'Display', properties: { value: 'x' } } }],
  connections: []
});

function fakeFetch(files) {
  return async (url) => {
    if (url.endsWith('/clips')) {
      return { ok: true, status: 200, json: async () => ({ clips: Object.keys(files).map(name => ({ name })) }) };
    }
    const name = decodeURIComponent(url.split('/clips/')[1]);
    if (files[name] === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    return { ok: true, status: 200, json: async () => JSON.parse(files[name]), text: async () => files[name] };
  };
}

describe('clipRelay.pollOnce', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-relay-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('stores a valid clip and skips it on the next poll', async () => {
    const fetchImpl = fakeFetch({ 'good.json': goodClip });
    const first = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl, catalog });
    expect(first).toMatchObject({ checked: 1, added: ['good.json'], skipped: 0, rejected: [] });
    expect(fs.existsSync(path.join(dir, 'good.json'))).toBe(true);

    const second = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl, catalog });
    expect(second).toMatchObject({ added: [], skipped: 1 });
  });

  test('rejects frontend-only clips and does not store them', async () => {
    const fetchImpl = fakeFetch({ 'bad.json': badClip });
    const result = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl, catalog });
    expect(result.added).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].errors.join(' ')).toMatch(/frontend-only/);
    expect(fs.existsSync(path.join(dir, 'bad.json'))).toBe(false);
  });

  test('reports errors when the relay is unreachable or disabled', async () => {
    const down = await pollOnce({
      baseUrl: 'http://relay.test', token: 't', dir, catalog,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    expect(down.error).toMatch(/ECONNREFUSED/);

    const disabled = await pollOnce({ baseUrl: '', dir, catalog });
    expect(disabled.error).toMatch(/not configured/);
  });

  test('re-downloads when content changes (new hash)', async () => {
    const fetchImpl = fakeFetch({ 'good.json': goodClip });
    await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl, catalog });
    const changed = JSON.parse(goodClip);
    changed.nodes[0].data.properties.singleDay = 3;
    const fetchImpl2 = fakeFetch({ 'good.json': JSON.stringify(changed) });
    const result = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl: fetchImpl2, catalog });
    expect(result.added).toEqual(['good.json']);
    expect(readLocalClip('good.json', dir).nodes[0].data.properties.singleDay).toBe(3);
  });
});

describe('clipRelay local tray', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-tray-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('list/read/delete round-trip', async () => {
    await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl: fakeFetch({ 'good.json': goodClip }), catalog });
    const listed = listLocalClips(dir);
    expect(listed).toHaveLength(1);
    expect(listed[0].name).toBe('good.json');
    expect(listed[0].summary.id).toBe('good-clip');
    expect(readLocalClip('good.json', dir).fragment.id).toBe('good-clip');

    expect(deleteLocalClip('good.json', dir)).toBe(true);
    expect(listLocalClips(dir)).toHaveLength(0);
    expect(deleteLocalClip('good.json', dir)).toBe(false);
  });

  test('path traversal names are refused', () => {
    expect(readLocalClip('../secret.json', dir)).toBeNull();
    expect(deleteLocalClip('../secret.json', dir)).toBe(false);
    expect(safeClipFileName('../../etc/passwd')).toBe('passwd');
  });

  test('deleted clip stays deleted across subsequent polls until its content changes', async () => {
    const fetchImpl = fakeFetch({ 'good.json': goodClip });
    await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl, catalog });
    expect(deleteLocalClip('good.json', dir)).toBe(true);
    expect(listLocalClips(dir)).toHaveLength(0);

    // Re-poll with identical content -> must stay deleted (skipped).
    const repoll = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl, catalog });
    expect(repoll).toMatchObject({ added: [], skipped: 1 });
    expect(listLocalClips(dir)).toHaveLength(0);

    // If the clip is updated with new content (different hash) -> downloads again.
    const updated = JSON.parse(goodClip);
    updated.nodes[0].data.properties.singleDay = 4;
    const repoll2 = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl: fakeFetch({ 'good.json': JSON.stringify(updated) }), catalog });
    expect(repoll2.added).toEqual(['good.json']);
    expect(listLocalClips(dir)).toHaveLength(1);
  });

  test('pollOnce loads node-catalog.json automatically when catalog option is omitted', async () => {
    const loaded = loadCatalog();
    expect(loaded).not.toBeNull();
    expect(loaded.nodes.some(n => n.label === 'Forecast Logic')).toBe(true);
    expect(loaded.nodes.some(n => n.label === 'Rain Suspend')).toBe(true);

    const res = await pollOnce({ baseUrl: 'http://relay.test', token: 't', dir, fetchImpl: fakeFetch({ 'bad.json': badClip }) });
    expect(res.added).toEqual([]);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0].errors.join(' ')).toMatch(/frontend-only/);
  });
});
