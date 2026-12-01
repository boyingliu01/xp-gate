#!/usr/bin/env node
/**
 * @test REQ-880
 * @intent A seat in `.delphi-config.json` carried an `expected_echo` field on every
 *         entry:
 *
 *           technical:    model=g-qwen3.7-max   expected_echo=g-glm-5.3
 *           feasibility:  model=g-minimax-m3    expected_echo=g-mimo-v2.6-pro
 *
 *         `grep -r expected_echo .` finds no reader. `git log -S expected_echo
 *         --all` finds no commit. The documented example ships seats with
 *         `provider` and `model` only. The field has NEVER been in this codebase.
 *
 *         The harm is not the stale value. It is that the config LOOKS like it
 *         asserts "this seat must resolve to that model" while asserting nothing --
 *         and the reviewer reads the evidence's `resolved_model` as confirmation of
 *         it. A field nothing reads is a claim nothing checks.
 *
 *         Deleting it from one machine fixes one machine. Silence is what kept it
 *         alive, so the fix is to make the NEXT one loud: an unknown seat key is
 *         reported, and the three keys that ARE read stay quiet -- a warning that
 *         fires on valid config is ignored within a week.
 * @covers AC-880-01, AC-880-02, AC-880-03
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { readConfig } = require('../../delphi-config-read.cjs');

/** A config with one seat carrying whatever extra keys the case wants. */
function configWithSeat(seat) {
  return {
    active_profile: 'default',
    profiles: {
      default: {
        providers: { gw: { base_url: 'https://example.test/v1', api_key: 'key' } },
        experts: {
          architecture: { provider: 'gw', model: 'model-a', ...seat },
          technical: { provider: 'gw', model: 'model-b' },
          feasibility: { provider: 'gw', model: 'model-c' },
        },
      },
    },
  };
}

/** Write `doc` to a temp config and read it back. */
function load(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-880-'));
  try {
    const file = path.join(dir, '.delphi-config.json');
    fs.writeFileSync(file, JSON.stringify(doc));
    return readConfig(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('AC-880-01: an unread key on a seat is reported by name', () => {
  const result = load(configWithSeat({ expected_echo: 'g-glm-5.3' }));

  const hits = (result.warnings || []).filter((w) => w.startsWith('unknown_seat_key:'));
  assert.strictEqual(hits.length, 1,
    `expected exactly one unknown_seat_key warning, got ${JSON.stringify(result.warnings)}`);
  // Both halves named: which seat, and which key. "unknown key somewhere" would
  // leave the reader to diff the config against the docs.
  assert.match(hits[0], /architecture\.expected_echo/);
});

test('AC-880-02 anti-vacuity: the keys that ARE read stay quiet', () => {
  // A warning that fires on valid config is ignored within a week, and then the
  // real one is too.
  const result = load(configWithSeat({ max_tokens: 4096 }));

  assert.deepStrictEqual(
    (result.warnings || []).filter((w) => w.startsWith('unknown_seat_key:')),
    [],
    'provider / model / max_tokens are read by this module and must not be reported',
  );
});

test('AC-880-03: the field is preserved, not silently dropped', () => {
  // Reporting it is the fix; deleting it here would hide the evidence from the
  // person who needs to clean the config.
  const result = load(configWithSeat({ expected_echo: 'g-glm-5.3' }));

  assert.strictEqual(result.experts.architecture.expected_echo, 'g-glm-5.3',
    'the unknown key must survive reading, so the warning names something the caller can still see');
});
