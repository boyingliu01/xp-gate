#!/usr/bin/env node
'use strict';

/**
 * Regenerate the legacy gate-registry data blocks from gate-manifest.json.
 *
 * The shell registry remains the runtime lookup table for the hook layer, but
 * it is generated now: rows, scopes and report-key overrides come from the
 * manifest. Comments inside the blocks are preserved so the history that
 * explains a row is not lost. Pass `--check` to fail when the file is stale.
 */

const fs = require('node:fs');
const path = require('node:path');
const { GATE_MANIFEST } = require('../src/npm-package/lib/gate-manifest.js');
const { computeManifestHash } = require('../src/npm-package/lib/gate-manifest-integrity.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const REGISTRY_PATH = path.join(REPO_ROOT, 'githooks', 'gate-registry.sh');
const ANCHOR_PATH = path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-manifest-hash.json');

function findBlock(lines, header) {
  const start = lines.findIndex((line) => line.trim() === header);
  if (start === -1) throw new Error(`gate-registry: block not found: ${header}`);
  let end = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === ')') {
      end = i;
      break;
    }
  }
  if (end === -1) throw new Error(`gate-registry: block is not closed: ${header}`);
  return { start, end };
}

function renderRows() {
  return GATE_MANIFEST.legacy.registryRows.map(
    (row) => `  "${row.name}|${row.number}|${row.impl}|${row.blocks}|${row.hook}"`,
  );
}

function renderScopes() {
  return GATE_MANIFEST.legacy.registryRows.map(
    (row) => `  "${row.number}|${row.scopes[0]}|${row.scopes[1]}|${row.scopes[2]}"`,
  );
}

function renderOverrides() {
  return Object.entries(GATE_MANIFEST.legacy.reportKeyOverrides).map(
    ([name, key]) => `  "${name}|${key}"`,
  );
}

function renderGateAliases() {
  const map = new Map();
  for (const row of GATE_MANIFEST.legacy.registryRows) {
    for (const gateId of row.gates || []) {
      if (typeof gateId !== 'string' || !gateId.startsWith('G-')) continue;
      const key = gateId.toLowerCase();
      if (map.has(key)) continue;
      map.set(key, [`  "${gateId}|${row.number}"`, `  "${key}|${row.number}"`]);
    }
  }
  return [...map.values()].flat();
}

function replaceBlock(lines, header, generated) {
  const { start, end } = findBlock(lines, header);
  const comments = lines.slice(start + 1, end).filter((line) => line.trim().startsWith('#'));
  return [...lines.slice(0, start + 1), ...comments, ...generated, ...lines.slice(end)];
}

function render() {
  let text;
  try {
    text = fs.readFileSync(REGISTRY_PATH, 'utf8');
  } catch (error) {
    throw new Error(`gate-registry: cannot read ${REGISTRY_PATH}: ${error.message}`);
  }
  let lines = text.split('\n');
  lines = replaceBlock(lines, 'GATE_REGISTRY_ROWS=(', renderRows());
  lines = replaceBlock(lines, 'export GATE_SCOPES=(', renderScopes());
  lines = replaceBlock(lines, 'export GATE_REPORT_KEY_OVERRIDES=(', renderOverrides());
  lines = replaceBlock(lines, 'export GATE_G_ALIASES=(', renderGateAliases());
  const hashLine = `export GATE_MANIFEST_SHA256="${computeManifestHash()}"`;
  const hashIdx = lines.findIndex((line) => line.startsWith('export GATE_MANIFEST_SHA256='));
  if (hashIdx === -1) throw new Error('gate-registry: GATE_MANIFEST_SHA256 line not found');
  lines[hashIdx] = hashLine;
  return lines.join('\n');
}

const anchor = `${JSON.stringify({ manifestSha256: computeManifestHash() }, null, 2)}\n`;
const currentAnchor = fs.existsSync(ANCHOR_PATH) ? fs.readFileSync(ANCHOR_PATH, 'utf8') : '';
const current = fs.readFileSync(REGISTRY_PATH, 'utf8');
const next = render();
const stale = current !== next || currentAnchor !== anchor;
if (!stale) {
  console.log('gate-registry.sh and manifest hash anchor are in sync with gate-manifest.json');
} else if (process.argv.includes('--check')) {
  console.error('gate-registry.sh or gate-manifest-hash.json is stale; run node scripts/generate-gate-registry.cjs');
  process.exitCode = 1;
} else {
  fs.writeFileSync(REGISTRY_PATH, next);
  fs.writeFileSync(ANCHOR_PATH, anchor);
  console.log('Updated githooks/gate-registry.sh and gate-manifest-hash.json from gate-manifest.json');
}
