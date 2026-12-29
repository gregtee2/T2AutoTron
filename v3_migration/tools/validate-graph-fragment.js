#!/usr/bin/env node
/**
 * validate-graph-fragment.js - CLI wrapper over the shared clip validator.
 *
 * The checks live in backend/src/services/clipValidation.js so the Pi
 * validates downloads with exactly the same rules the author used.
 *
 * Usage:
 *   node v3_migration/tools/validate-graph-fragment.js <fragment.json> [--catalog <path>] [--target <graph.json>]
 * Exit 0 = valid. Exit 1 = errors printed. Exit 2 = usage error.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { validateFragment } = require('../backend/src/services/clipValidation');

const TOOLS_DIR = __dirname;
const args = process.argv.slice(2);
const fragmentPath = args.find(a => !a.startsWith('--'));
const catalogArg = args.indexOf('--catalog');
const targetArg = args.indexOf('--target');
const CATALOG_PATH = catalogArg !== -1 ? path.resolve(args[catalogArg + 1]) : path.join(TOOLS_DIR, 'node-catalog.json');
const TARGET_PATH = targetArg !== -1 ? path.resolve(args[targetArg + 1]) : null;

if (!fragmentPath) {
  console.error('Usage: node validate-graph-fragment.js <fragment.json> [--catalog <path>] [--target <graph.json>]');
  process.exit(2);
}

let fragment;
try { fragment = JSON.parse(fs.readFileSync(path.resolve(fragmentPath), 'utf8')); }
catch (e) { console.error(`Cannot read/parse fragment: ${e.message}`); process.exit(1); }

let catalog = null;
try { catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')); }
catch (e) { console.error(`Cannot read catalog ${CATALOG_PATH}: ${e.message}`); process.exit(1); }

let targetGraph = null;
if (TARGET_PATH) {
  try { targetGraph = JSON.parse(fs.readFileSync(TARGET_PATH, 'utf8')); }
  catch (e) { console.error(`Cannot read target graph: ${e.message}`); process.exit(1); }
  console.log(`Checked against target ${TARGET_PATH} (${targetGraph.nodes?.length || 0} nodes, ${targetGraph.connections?.length || 0} connections)`);
}

const result = validateFragment(fragment, catalog, { targetGraph });

if (result.warnings.length) {
  console.log('Warnings:');
  for (const w of result.warnings) console.log(`  - ${w}`);
}
if (!result.valid) {
  console.error(`\nINVALID (${result.errors.length} error${result.errors.length === 1 ? '' : 's'}):`);
  for (const e of result.errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`VALID: ${fragment.nodes.length} nodes, ${fragment.connections.length} connections — all labels backend-supported, all sockets resolve.`);
