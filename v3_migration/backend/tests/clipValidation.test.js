/**
 * Tests for the shared clip fragment validator used by the CLI, the Pi
 * relay poller, and the clip upload route.
 */

const { validateFragment, summarizeFragment } = require('../src/services/clipValidation');

const catalog = {
  nodes: [
    {
      label: 'Day of Week Comparison', backendSupported: true, pluginFile: 'DayOfWeekComparisonNode.js',
      inputs: [], outputs: [{ key: 'isInRange', type: 'boolean', label: 'IsInRange' }],
      properties: { mode: 'single', singleDay: 1, startDay: 1, endDay: 5, debug: false }
    },
    {
      label: 'AND Gate', backendSupported: true, pluginFile: 'AndNode.js',
      inputs: [
        { key: 'in0', type: 'boolean', label: 'Input 1', note: 'Input count is set by inputCount property' },
        { key: 'in1', type: 'boolean', label: 'Input 2', note: 'Input count is set by inputCount property' }
      ],
      outputs: [{ key: 'result', type: 'boolean', label: 'Result' }],
      properties: { inputCount: 2, pulseMode: false }
    },
    {
      label: 'HA Generic Device', backendSupported: true, pluginFile: 'HAGenericDeviceNode.js',
      inputs: [{ key: 'trigger', type: 'boolean', label: 'Trigger' }],
      outputs: [{ key: 'all_devices', type: 'lightInfo', label: 'All Devices' }],
      properties: { selectedDeviceIds: [], triggerMode: 'Follow' }
    },
    {
      label: 'Display', backendSupported: false, pluginFile: 'DisplayNode.js',
      inputs: [{ key: 'input', type: 'any', label: 'Input' }], outputs: [],
      properties: { value: 'Waiting' }
    }
  ]
};

const goodFragment = {
  fragment: { id: 'test-clip', description: 'test', gaps: [], assumptions: [] },
  nodes: [
    { id: 'dow', label: 'Day of Week Comparison', position: { x: 0, y: 0 },
      data: { id: 'dow', label: 'Day of Week Comparison', properties: { mode: 'single', singleDay: 2 } } },
    { id: 'and', label: 'AND Gate', position: { x: 200, y: 0 },
      data: { id: 'and', label: 'AND Gate', properties: { inputCount: 2, pulseMode: false } } },
    { id: 'ha', label: 'HA Generic Device', position: { x: 400, y: 0 },
      data: { id: 'ha', label: 'HA Generic Device', properties: { selectedDeviceIds: ['ha_switch.x'], triggerMode: 'Follow' } } }
  ],
  connections: [
    { id: 'c1', source: 'dow', target: 'and', sourceOutput: 'isInRange', targetInput: 'in0' },
    { id: 'c2', source: 'and', target: 'ha', sourceOutput: 'result', targetInput: 'trigger' }
  ],
  viewport: { x: 0, y: 0, k: 1 }
};

describe('validateFragment', () => {
  test('accepts a well-formed fragment', () => {
    const r = validateFragment(goodFragment, catalog);
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
  });

  test('rejects unknown labels', () => {
    const f = JSON.parse(JSON.stringify(goodFragment));
    f.nodes[0].label = 'Nope';
    const r = validateFragment(f, catalog);
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toMatch(/unknown label "Nope"/);
  });

  test('rejects frontend-only nodes (they would die headless)', () => {
    const f = JSON.parse(JSON.stringify(goodFragment));
    f.nodes.push({ id: 'disp', label: 'Display', position: { x: 0, y: 100 },
      data: { id: 'disp', label: 'Display', properties: { value: 'x' } } });
    const r = validateFragment(f, catalog);
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toMatch(/frontend-only/);
  });

  test('rejects bad socket keys and missing nodes', () => {
    const f = JSON.parse(JSON.stringify(goodFragment));
    f.connections[0].sourceOutput = 'bogus';
    f.connections.push({ id: 'c3', source: 'ghost', target: 'ha', sourceOutput: 'x', targetInput: 'trigger' });
    const r = validateFragment(f, catalog);
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toMatch(/no output socket "bogus"/);
    expect(r.errors.join(' ')).toMatch(/source node "ghost" not in fragment/);
  });

  test('rejects gate inputs beyond inputCount', () => {
    const f = JSON.parse(JSON.stringify(goodFragment));
    f.connections[0].targetInput = 'in5';
    const r = validateFragment(f, catalog);
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toMatch(/inputCount is 2/);
  });

  test('warns (does not fail) on unknown property keys', () => {
    const f = JSON.parse(JSON.stringify(goodFragment));
    f.nodes[0].data.properties.mystery = 1;
    const r = validateFragment(f, catalog);
    expect(r.valid).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/"mystery"/);
  });

  test('detects ID collisions against a target graph', () => {
    const r = validateFragment(goodFragment, catalog, {
      targetGraph: { nodes: [{ id: 'dow' }], connections: [] }
    });
    expect(r.valid).toBe(false);
    expect(r.errors.join(' ')).toMatch(/already exists in target graph/);
  });

  test('structural checks run without a catalog', () => {
    const r = validateFragment({ nodes: [{ id: 'x', label: 'Anything' }], connections: [] }, null);
    expect(r.valid).toBe(true);
    const bad = validateFragment({ nodes: 'nope' }, null);
    expect(bad.valid).toBe(false);
  });
});

describe('summarizeFragment', () => {
  test('extracts envelope metadata and counts', () => {
    const s = summarizeFragment(goodFragment);
    expect(s.id).toBe('test-clip');
    expect(s.nodeCount).toBe(3);
    expect(s.connectionCount).toBe(2);
    expect(s.gaps).toEqual([]);
  });

  test('tolerates a missing envelope', () => {
    const s = summarizeFragment({ nodes: [], connections: [] });
    expect(s.id).toBe('unnamed');
    expect(s.nodeCount).toBe(0);
  });
});
