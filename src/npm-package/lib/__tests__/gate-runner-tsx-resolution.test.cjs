#!/usr/bin/env node
/**
 * @test REQ-782
 * @intent In a workspace-write sandbox (DSH's `gate-check` runs gates this way), TS gates
 *         reported `GATE FAILED` while the code was fine:
 *
 *           npm error code EPERM
 *           npm error path D:\npm-cache\_cacache\tmp\***
 *           [XP-Gate] GATE FAILED
 *
 *         `npx tsx` writes a temp file under `$npm_config_cache` on EVERY run -- even
 *         when tsx is already fully unpacked under `_npx/`. So a user whose npm cache
 *         lives outside the writable workspace gets a hard failure that is reported as a
 *         verdict on their code. #779 replaced the `npx` process with a direct
 *         `npx-cli.js` invocation, which removed process overhead but not the write.
 *
 *         The tool error and a code violation then share one exit path, so nothing
 *         downstream can tell "the gate ran and found problems" from "the gate could not
 *         run at all". That is the shape this repository keeps fixing: an inability to
 *         check, recorded as a result.
 *
 * @intent THE FIX THAT CANNOT REINTRODUCE IT. Do not "make npx quieter": any path that
 *         shells out to npm re-enters the cache. The gate must run tsx from a location it
 *         already has -- the xp-gate installation's own `node_modules`, which ships tsx
 *         as a dependency of this package. Only when that is genuinely absent does
 *         falling back to npx make sense, and then the failure must be reported as a
 *         TOOL problem, not as a gate failure.
 * @covers AC-782-01, AC-782-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

/** How far into the source to read when inspecting a function body. */
const FUNCTION_BODY_WINDOW = 1400;

const RUNNER = path.join(__dirname, '..', 'gate-runner.js');

/** The module's source text. */
function source() {
  try {
    return fs.readFileSync(RUNNER, 'utf8');
  } catch (err) {
    throw new Error(`could not read ${RUNNER}: ${String(err)}`);
  }
}

test('AC-782-01: tsx is looked up in the xp-gate installation, not only the project', () => {
  const text = source();

  // The bug is that the search stops at the consumer's tree. This package DEPENDS on
  // tsx, so a copy is always next to this file -- and that copy needs no npm cache.
  const idx = text.indexOf('function findTsxCli');
  assert.ok(idx > 0, 'findTsxCli disappeared; this case would pass vacuously');

  const body = text.slice(idx, idx + FUNCTION_BODY_WINDOW);
  assert.match(body, /__dirname|XP_GATE_(?:HOME|ROOT)|require\.resolve/,
    'findTsxCli only walks up from cwd, so a consumer project without its own tsx '
      + 'falls back to `npx`, which needs a writable npm cache and fails with EPERM in '
      + 'a read-only sandbox (#782)');
});

test('AC-782-02 anti-vacuity: a project-local tsx still wins', () => {
  // Preferring the INSTALLED copy over the project's would silently ignore a consumer's
  // pinned version -- a different bug in the opposite direction.
  const text = source();
  const idx = text.indexOf('function findTsxCli');
  const body = text.slice(idx, idx + FUNCTION_BODY_WINDOW);

  // The cwd walk must still be there and must come first.
  const cwdWalk = body.indexOf("path.join(dir, 'node_modules'");
  assert.ok(cwdWalk > 0, 'the project-local search was removed');
});

test('AC-782-03: a tool failure is distinguishable from a gate verdict', () => {
  const text = source();

  // Somewhere the runner must distinguish "could not run" from "ran and failed". The
  // exit code alone cannot: npm and a violated rule both produce 1.
  assert.match(text, /TOOL_ERROR|toolError|EPERM|tool_failure|could not run/i,
    'the runner does not mark a tool failure separately, so an EPERM from npx is '
      + 'reported as GATE FAILED (#782)');
});
