/**
 * @test REQ-982
 * @intent In entry mode `require.main === module`, so a `require.main !== module`
 *         guard skips every export. `delphi-repo-tools.cjs` lazily requires this
 *         module from the runner (always entry mode) and could never reach the
 *         HTTP status classifier — every 4xx/5xx degraded to the misleading
 *         "classifier was unavailable" message. Pin the fix behaviourally by
 *         compiling the real file with itself as the main module and checking
 *         that its exports are present.
 * @covers AC-982-01
 */

'use strict';

const path = require('path');
const fs = require('fs');
const Module = require('module');
const { spawnSync } = require('child_process');

const scriptDir = path.resolve(__dirname, '..');
const target = path.join(scriptDir, 'delphi-external-review.cjs');

/**
 * Compile the module in a child where it IS the main module, then report the
 * export shape. Running in a child avoids polluting this test's module cache
 * and node's main module.
 */
function exportsInEntryMode() {
  const probe = `
    const Module = require('module');
    const fs = require('fs');
    const path = require('path');
    const target = ${JSON.stringify(target)};
    const m = new Module(target, null);
    m.filename = target;
    m.paths = Module._nodeModulePaths(path.dirname(target));
    process.mainModule = m;
    // Skip only the entry-point invocation; the export guard is what we test.
    let src = fs.readFileSync(target, 'utf8');
    src = src.replace('main().catch(err => {', 'false && main().catch(err => {');
    m._compile(src, target);
    process.stdout.write(JSON.stringify({ hasClassifier: typeof m.exports.classifyHttpResponse }));
  `;
  const result = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0 && !result.stdout) {
    throw new Error(`probe crashed (status=${result.status}): ${result.stderr}`);
  }
  // The first JSON object on stdout is our probe; main() may add noise after.
  const match = result.stdout.match(/\{"hasClassifier":"[^"]+"\}/);
  if (!match) throw new Error(`no probe output: ${result.stdout.slice(0, 400)}`);
  return JSON.parse(match[0]);
}

describe('#982 entry-mode module exports', () => {
  it('AC-982-01: classifyHttpResponse is exported when the module is the entry point', () => {
    expect(exportsInEntryMode().hasClassifier).toBe('function');
  });

  it('AC-982-02: keep the export when required as a library (regression)', () => {
    const lib = require('../delphi-external-review.cjs');
    expect(typeof lib.classifyHttpResponse).toBe('function');
  });
});
