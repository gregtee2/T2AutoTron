#!/usr/bin/env node
/**
 * generate-node-catalog.js
 *
 * Scans the real node definitions and emits node-catalog.json — the single
 * source of truth an agent (or MCP tool) uses to author graph fragments.
 *
 * Sources of truth (no hand-maintained list):
 *   - Frontend plugins:  backend/plugins/*.js        (label + sockets + property defaults)
 *   - Backend registry:  backend/src/engine/nodes/*.js (registry.register('Name', Class))
 *   - Label map:         backend/src/engine/BackendNodeRegistry.js (label -> backend class)
 *
 * Output: v3_migration/tools/node-catalog.json
 *
 * Run:  node v3_migration/tools/generate-node-catalog.js [--out <path>]
 * Exit code 0 on success; 1 if any label resolves to a missing backend class.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const TOOLS_DIR = __dirname;
const ROOT = path.resolve(TOOLS_DIR, '..');
const PLUGINS_DIR = path.join(ROOT, 'backend', 'plugins');
const ENGINE_NODES_DIR = path.join(ROOT, 'backend', 'src', 'engine', 'nodes');
const REGISTRY_FILE = path.join(ROOT, 'backend', 'src', 'engine', 'BackendNodeRegistry.js');

const outArg = process.argv.indexOf('--out');
const OUT_PATH = outArg !== -1 ? path.resolve(process.argv[outArg + 1]) : path.join(TOOLS_DIR, 'node-catalog.json');

const SKIP_FILES = new Set(['00_BaseNodePlugin.js', '00_ColorUtilsPlugin.js', '00_HABasePlugin.js',
  '00_LogicGateBasePlugin.js', '00_NodeComponentsPlugin.js', '00_SharedControlsPlugin.js',
  '00_SharedLogicLoader.js', '00_SplineBasePlugin.js']);

/** Match a top-level (first `this.properties = { ... }`) assignment and return its entries. */
function extractPropertyDefaults(source) {
  const start = source.indexOf('this.properties = {');
  if (start === -1) return {};
  const open = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end === -1) return {};
  let body = source.slice(open + 1, end);

  // Strip // comments (inline ones contain commas that would split entries).
  // Quote-aware so "//" inside strings is preserved.
  {
    let out = '';
    let quote = null;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        out += ch;
        if (ch === quote && body[i - 1] !== '\\') quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue; }
      if (ch === '/' && body[i + 1] === '/') {
        while (i < body.length && body[i] !== '\n') i++;
        out += '\n';
        continue;
      }
      out += ch;
    }
    body = out;
  }

  // Split top-level entries, honouring nested braces/brackets and quoted strings.
  const entries = [];
  let current = '';
  depth = 0;
  let quote = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (ch === quote && body[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    if (ch === '}' || ch === ']' || ch === ')') depth--;
    if (ch === ',' && depth === 0) { entries.push(current); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) entries.push(current);

  const defaults = {};
  for (const entry of entries) {
    const m = entry.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*(.+?)\s*$/s);
    if (!m) continue;
    const [, key, rawValue] = m;
    // Skip runtime/computed values an agent should never author.
    if (key.startsWith('_') || rawValue.includes('=>') || rawValue.includes('sessionStorage') ||
        rawValue.includes('localStorage') || rawValue.includes('Intl.') || rawValue.includes('new Date')) {
      continue;
    }
    let value;
    try { value = Function(`"use strict"; return (${rawValue});`)(); }
    catch { value = rawValue; } // keep literal text for un-evaluable expressions
    if (typeof value === 'function') continue;
    defaults[key] = value;
  }
  return defaults;
}

/** Extract addInput/addOutput calls. Handles multiline calls and template keys. */
function extractSockets(source) {
  let inputs = [];
  const outputs = [];
  const re = /this\.add(Input|Output)\(\s*([`'"\w$.]+)\s*,\s*new ClassicPreset\.(?:Input|Output)\(\s*((?:(?:sockets\?\.\w+|sockets\.\w+|window\.sockets\.\w+|\w+Socket)(?:\s*\|\|\s*(?:sockets\.\w+|new ClassicPreset\.Socket\('([^']+)'\)))*))\s*,\s*(?:`([^`]*)`|'([^']*)'|"([^"]*)")/gs;
  let m;
  while ((m = re.exec(source)) !== null) {
    const [, kind, rawKey, , socketType, tplLabel, sqLabel, dqLabel] = m;
    if (rawKey === 'key') continue; // loop variable; handled by the inputCount synthesis below
    const label = tplLabel ?? sqLabel ?? dqLabel ?? '';
    if (rawKey.startsWith('`') || rawKey.includes('${')) {
      // Dynamic key (e.g. device_out_${index}) — record as a pattern.
      const pattern = rawKey.replace(/\$\{[^}]*\}/g, '{n}');
      (kind === 'Input' ? inputs : outputs).push({ key: pattern, dynamic: true, type: socketType || 'any', label });
    } else {
      (kind === 'Input' ? inputs : outputs).push({ key: rawKey.replace(/^['"]|['"]$/g, ''), type: socketType || 'any', label });
    }
  }
  // Loop-built inputs (Logic Operations): this.addInput(key, ...) inside a
  // for-loop over desiredCount (= inputCount). The main regex captures that
  // call as a bogus socket named "key", so replace inputs wholesale.
  if (/addInput\(key,/.test(source) && /const key = `in\$\{i\}`/.test(source) && /desiredCount = this\.properties\.inputCount/.test(source)) {
    const defaults = extractPropertyDefaults(source);
    const count = Number.isInteger(defaults.inputCount) ? defaults.inputCount : 2;
    inputs = [];
    for (let i = 0; i < count; i++) {
      inputs.push({ key: `in${i}`, type: 'any', label: `Input ${i + 1}`, note: 'Input count is set by inputCount property; fragment must set inputCount and use in0..inN-1.' });
    }
  }
  return { inputs, outputs };
}

/** Find `super("Label")` / `super('Label')` — the first one in the file. */
function extractLabel(source) {
  const m = source.match(/super\(\s*['"]([^'"]+)['"]/);
  return m ? m[1] : null;
}

/**
 * Logic gates (AND/OR/XOR/NAND/NOR) inherit sockets + properties from
 * BaseLogicGateNode in 00_LogicGateBasePlugin.js and only pass options to
 * super(). Detect that shape and synthesize the gate contract.
 */
function extractGateContract(source, file) {
  const m = source.match(/super\(\s*['"]([^'"]+)['"]\s*,\s*\w+\s*,\s*\{([\s\S]*?)\}\)/);
  if (!m || !/gateType/.test(m[2])) return null;
  const opts = {};
  for (const pm of m[2].matchAll(/(\w+)\s*:\s*([^,\n]+)/g)) {
    try { opts[pm[1]] = Function(`"use strict"; return (${pm[2].trim()});`)(); } catch { /* skip */ }
  }
  const count = opts.inputCount || 2;
  const inputs = Array.from({ length: count }, (_, i) => ({
    key: `in${i}`, type: 'boolean', label: `Input ${i + 1}`, note: 'Input count is set by inputCount property (2-8); fragment must set inputCount and use in0..inN-1.'
  }));
  return {
    inputs,
    outputs: [{ key: 'result', type: 'boolean', label: 'Result' }],
    properties: { inputCount: count, pulseMode: opts.pulseMode || false }
  };
}

/** Backend engine node file -> set of registered class names. */
function collectBackendRegistrations() {
  const registrations = new Map(); // className -> file
  for (const file of fs.readdirSync(ENGINE_NODES_DIR).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ENGINE_NODES_DIR, file), 'utf8');
    for (const m of src.matchAll(/registry\.register\(\s*['"]([^'"]+)['"]/g)) {
      registrations.set(m[1], file);
    }
  }
  return registrations;
}

/** Parse the labelMappings block in BackendNodeRegistry.js. */
function collectLabelMappings() {
  const src = fs.readFileSync(REGISTRY_FILE, 'utf8');
  const block = src.match(/const labelMappings = \{([\s\S]*?)\n    \};/);
  const map = new Map();
  if (!block) return map;
  for (const m of block[1].matchAll(/['"]([^'"]+)['"]\s*:\s*(?:'([^']+)'|(null))/g)) {
    map.set(m[1], m[2] || null); // null = UI-only, skipped by backend
  }
  return map;
}

function main() {
  const backendRegistrations = collectBackendRegistrations();
  const labelMappings = collectLabelMappings();

  const entries = [];
  const warnings = [];

  for (const file of fs.readdirSync(PLUGINS_DIR).filter(f => f.endsWith('.js')).sort()) {
    if (SKIP_FILES.has(file) || file.startsWith('back')) continue;
    const src = fs.readFileSync(path.join(PLUGINS_DIR, file), 'utf8');
    const label = extractLabel(src);
    if (!label) {
      warnings.push(`${file}: no super("Label") found — skipped`);
      continue;
    }
    const gate = extractGateContract(src, file);
    const { inputs, outputs } = gate ? { inputs: gate.inputs, outputs: gate.outputs } : extractSockets(src);
    const properties = gate ? gate.properties : extractPropertyDefaults(src);

    let backendClass = labelMappings.has(label) ? labelMappings.get(label) : undefined;
    if (backendClass === undefined) {
      // No mapping: try the file-name-derived class name.
      const guessed = file.replace(/\.js$/, '');
      backendClass = backendRegistrations.has(guessed) ? guessed : null;
      if (backendClass === null) warnings.push(`"${label}" (${file}): no label mapping and no backend class named ${guessed}`);
    }
    const backendSupported = backendClass !== null && backendClass !== undefined && backendRegistrations.has(backendClass);

    entries.push({
      label,
      pluginFile: file,
      backendClass: backendClass || null,
      backendSupported,
      backendFile: backendSupported ? backendRegistrations.get(backendClass) : null,
      inputs,
      outputs,
      properties
    });
  }

  entries.sort((a, b) => a.label.localeCompare(b.label));

  const catalog = {
    generatedAt: new Date().toISOString(),
    generatedBy: 'v3_migration/tools/generate-node-catalog.js',
    graphFormat: {
      description: 'A graph is { nodes, connections, viewport }. Each node is { id, label, position, data: { id, label, properties } }. Identity is by label string; connections reference source/target node ids and socket keys.',
      nodeShape: { id: '<unique string>', label: '<catalog label, exact>', position: { x: 0, y: 0 }, data: { id: '<same as node id>', label: '<same as node label>', properties: { '<property>': '<value>' } } },
      connectionShape: { id: '<unique string>', source: '<source node id>', target: '<target node id>', sourceOutput: '<output socket key>', targetInput: '<input socket key>' }
    },
    counts: {
      total: entries.length,
      backendSupported: entries.filter(e => e.backendSupported).length,
      frontendOnly: entries.filter(e => !e.backendSupported).length
    },
    nodes: entries
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${entries.length} nodes (${catalog.counts.backendSupported} backend-supported) to ${OUT_PATH}`);
  if (warnings.length) {
    console.log('\nWarnings:');
    for (const w of warnings) console.log(`  - ${w}`);
  }
  // Fail loudly if any mapped backend class is missing — a fragment using it would silently die headless.
  const missing = entries.filter(e => e.backendClass && !backendRegistrations.has(e.backendClass));
  if (missing.length) {
    console.error(`\nERROR: ${missing.length} label(s) map to unregistered backend classes:`);
    for (const e of missing) console.error(`  - "${e.label}" -> ${e.backendClass}`);
    process.exit(1);
  }
}

main();
