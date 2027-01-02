#!/usr/bin/env node
/**
 * @test REQ-824
 * @intent `.gitattributes` declares `eol=lf` for every extensionless hook script, one
 *         path at a time. On Windows with the Git-for-Windows default
 *         `core.autocrlf=true`, any hook file NOT in that list is checked out with
 *         CRLF, and G-MIRROR-HOOK -- which compares the canonical hook with its npm-package
 *         mirror byte for byte -- then reports drift on identical content:
 *
 *           FAIL: src/npm-package/hooks/post-commit differs from canonical
 *           ❌ GATE MP FAILED — PUSH BLOCKED
 *
 *         while `git ls-files -s` shows both blobs identical and
 *         `diff --strip-trailing-cr` agrees.
 *
 *         The list was hand-maintained and `post-commit` was added to the canonical
 *         side only, so every Windows contributor hit a push block that no local
 *         Linux run could reproduce. The mirror has an exact twin for each hook, which
 *         makes this a list that can be DERIVED instead of remembered.
 *
 * @intent WHY DERIVE IT. A test that spells out the paths is the list again, in a
 *         second place, and the two drift independently -- which is how this happened.
 *         The check walks the directories and asserts each hook that ships is covered
 *         by an `eol=lf` rule.
 * @covers AC-824-01, AC-824-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..', '..');

/** The `.gitattributes` rules, as [pattern, attributes] pairs. */
function attributeRules() {
  let text;
  try {
    text = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');
  } catch (err) {
    throw new Error(`could not read .gitattributes: ${String(err)}`);
  }
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [pattern, ...attrs] = l.split(/\s+/);
      return { pattern, attrs };
    });
}

/**
 * Extensionless files directly under `dir` -- the hook scripts.
 *
 * Extensionless is the whole point: `*.sh` is covered by a wildcard, but a hook such
 * as `pre-commit` matches nothing unless it is named.
 */
function extensionlessFiles(dir) {
  const abs = path.join(ROOT, dir);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && !path.extname(e.name))
    .map((e) => `${dir}/${e.name}`);
}

/** Whether some rule names this exact path with `eol=lf`. */
function hasLfRule(rules, relPath) {
  return rules.some((r) => r.pattern === relPath && r.attrs.includes('eol=lf'));
}

test('AC-824-01: every shipped hook script declares eol=lf', () => {
  const rules = attributeRules();
  const hooks = [...extensionlessFiles('githooks'), ...extensionlessFiles('src/npm-package/hooks')];
  assert.ok(hooks.length >= 4,
    `found only ${hooks.length} hook script(s); the walk is looking in the wrong place`);

  const missing = hooks.filter((h) => !hasLfRule(rules, h));
  assert.deepStrictEqual(missing, [],
    `these hook scripts have no \`eol=lf\` rule:\n  ${missing.join('\n  ')}\n`
      + 'On Windows (core.autocrlf=true) they are checked out with CRLF, and G-MIRROR-HOOK '
      + 'then reports mirror drift on identical content (#824).');
});

test('AC-824-02 anti-vacuity: the rule lookup actually matches something', () => {
  // A `hasLfRule` that never matched would make the case above pass for every hook,
  // and a `.gitattributes` that stopped declaring anything would pass too.
  const rules = attributeRules();
  assert.ok(rules.length > 5, `only ${rules.length} attribute rule(s) parsed`);
  assert.ok(hasLfRule(rules, 'githooks/pre-commit'),
    'the parser does not recognise a rule that is definitely present');
  assert.ok(!hasLfRule(rules, 'githooks/does-not-exist'),
    'the lookup matches paths that are not in the file at all');
});
