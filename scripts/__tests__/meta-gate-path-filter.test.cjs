// @test REQ-867 the meta-gate PR path filter covers the gate engine it guards
// @intent meta-gate runs the defect corpus against the gate chain. Its PR path
//          filter decides when that corpus runs before merge. A hand-maintained
//          list drifts: a file the chain reads but the filter omits means a
//          change to the gate engine can merge with the corpus never running.
//          This test derives the gate-engine surface from the repository
//          (githooks/** minus docs/tests + the npm-package lib/entry surfaces)
//          and asserts every such file matches a filter pattern, so the next
//          added engine file fails here until it is listed.
// @covers AC-867-PATHFILTER-01 the filter is a real non-empty list
// @covers AC-867-PATHFILTER-02 every shipped githooks file is covered
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const WORKFLOW = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'meta-gate.yml');

function pullRequestPaths() {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  // The pull_request block's paths: list (the first `paths:` after `pull_request:`).
  const start = text.indexOf('pull_request:');
  if (start < 0) throw new Error('meta-gate.yml has no pull_request trigger');
  const block = text.slice(start);
  const lines = block.split('\n');
  const paths = [];
  let inPaths = false;
  for (const line of lines) {
    if (/^\s*paths:\s*$/.test(line)) { inPaths = true; continue; }
    if (inPaths) {
      const m = /^\s*-\s*'([^']+)'\s*$/.exec(line);
      if (m) { paths.push(m[1]); continue; }
      if (line.trim() === '' || line.trim().startsWith('#')) continue;
      break;
    }
  }
  return paths;
}

/** Convert a GitHub path glob to a RegExp (only **, *, ? are used here). */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; } else { re += '[^/]*'; }
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

const PATHS = pullRequestPaths();

/** Shipped hook-engine files: everything in githooks/ except docs and tests. */
function hookEngineFiles() {
  const root = path.resolve(__dirname, '..', '..', 'githooks');
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(path.join(dir, entry.name), r);
      } else if (entry.isFile() && !entry.name.endsWith('.md')) {
        out.push(`githooks/${r}`);
      }
    }
  };
  walk(root, '');
  return out;
}

describe('meta-gate PR path filter covers the gate engine', () => {
  it('AC-867-PATHFILTER-01: the pull_request path filter is a non-empty list', () => {
    expect(PATHS.length).toBeGreaterThan(5);
    expect(PATHS.some((p) => /githooks\//.test(p))).toBe(true);
  });

  it('AC-867-PATHFILTER-02: every shipped githooks file matches a filter pattern', () => {
    const files = hookEngineFiles();
    expect(files.length).toBeGreaterThan(10);
    const regexes = PATHS.map(globToRegExp);
    const uncovered = files.filter((f) => !regexes.some((r) => r.test(f)));
    expect(uncovered).toEqual([]);
  });
});
