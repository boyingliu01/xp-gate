/**
 * @test REQ-LANGUAGE-EXTENSION-CONTRACT
 * @intent language-extensions.json is the single contract for the gate
 *         extension populations; this pins parity between the JSON contract,
 *         githooks/lib/file-classifier.sh, src/principles/analyzer.ts and
 *         src/npm-package/lib/arch.js so the parallel representations cannot
 *         drift silently (walkthrough AR-02/AR-03).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const contract = JSON.parse(read('src/npm-package/lib/language-extensions.json'));
const sorted = (arr) => [...new Set(arr)].sort();

function shellVars(text) {
  const map = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?(XP_GATE_[A-Z0-9_]+)=(['"])(.*?)\2\s*$/.exec(line);
    if (m) map[m[1]] = m[3];
  }
  return map;
}
function expand(value, vars, depth = 0) {
  if (depth > 10) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced, bare) => {
      const name = braced || bare;
      return vars[name] === undefined ? match : expand(vars[name], vars, depth + 1);
    });
}
const splitSet = (v) => sorted(String(v).split('|').filter(Boolean));

describe('language extension contract parity', () => {
  const classifier = read('githooks/lib/file-classifier.sh');
  const vars = shellVars(classifier);

  it('file-classifier CCN / principles / semgrep lists equal the JSON contract', () => {
    expect(splitSet(expand(vars.XP_GATE_CCN_EXTS || '', vars))).toEqual(sorted(contract.lizard));
    expect(splitSet(expand(vars.XP_GATE_PRINCIPLES_EXTS || '', vars))).toEqual(sorted(contract.principles));
    expect(splitSet(expand(vars.XP_GATE_SEMGREP_EXTS || '', vars))).toEqual(sorted(contract.semgrep));
  });

  it('analyzer.ts adapterMap keys equal the contract analyzer list', () => {
    const text = read('src/principles/analyzer.ts');
    const start = text.indexOf('const adapterMap');
    const end = text.indexOf('\n  };', start);
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, end);
    const keys = sorted([...block.matchAll(/'\.([A-Za-z0-9]+)'\s*:/g)].map((m) => m[1]));
    expect(keys).toEqual(sorted(contract.analyzer));
  });

  it('source is a superset of every gate extension population', () => {
    const source = new Set(contract.source);
    for (const field of ['jscpd', 'lizard', 'principles', 'semgrep', 'analyzer', 'layers', 'arch']) {
      if (field === 'arch') continue;
      for (const ext of contract[field]) expect(source.has(ext), `${field}: ${ext}`).toBe(true);
    }
  });

  it('arch.js LANGUAGE_BY_EXTENSION values equal the contract arch list', () => {
    const text = read('src/npm-package/lib/arch.js');
    const start = text.indexOf('const LANGUAGE_BY_EXTENSION = new Map([');
    const end = text.indexOf(']);', start);
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, end);
    const langs = sorted([...block.matchAll(/\[\s*'\.([A-Za-z0-9]+)'\s*,\s*'([a-z]+)'\s*\]/g)].map((m) => m[2]));
    expect(langs).toEqual(sorted(contract.arch));
  });

  it('gate-runner declares the gate-2 handler the contract advertises', () => {
    const runner = read('src/npm-package/lib/gate-runner.js');
    expect(runner).toContain("require('./language-extensions.json')");
    if (contract.gate2Handler === true) {
      expect(/'2'\s*:\s*\{/.test(runner)).toBe(true);
      expect(/runJscpd\s*\(/.test(runner)).toBe(true);
    }
  });
});
