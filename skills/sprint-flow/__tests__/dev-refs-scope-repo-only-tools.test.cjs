#!/usr/bin/env node
/**
 * @test REQ-835
 * @intent The sprint-flow Definition of Done and the Phase 3/4 checklists are shipped to
 *         EVERY consumer project, but two of their rows name tools that exist only in
 *         xp-gate's own repository:
 *
 *           | 1 | 需求可追溯 | ... `scripts/__tests__/ac-reference-guard.test.cjs` 通过 |
 *           | 6 | 镜像已同步 | ... `bash scripts/check-hook-mirror.sh` 输出 PASS |
 *
 *         A Java/Maven consumer (whaleAudit, sprint-20261112-73) reached those rows and
 *         had nothing to run: neither path exists in their repo. The only options were
 *         "look like the sprint is unfinished" or invent an equivalent check -- and the
 *         invented one is recorded nowhere, so the next sprint guesses again.
 *
 *         The rows themselves are legitimate for THIS repository. The defect is that the
 *         document does not say so, so a consumer cannot tell "I must build this" from
 *         "this does not apply to me".
 *
 * @intent WHAT THE FIX MUST PRODUCE. A consumer reading the row has to be able to
 *         decide, without asking anyone, whether the criterion applies to them. This
 *         test therefore requires the row to carry a scoping note that names xp-gate
 *         itself -- not merely to drop the path (that would lose the check for us) and
 *         not merely to add a footnote (footnotes are not read at the point of use).
 * @covers AC-835-01, AC-835-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const REFS = path.join(__dirname, '..', 'references');

/** Tools that exist only inside the xp-gate repository. */
const XPGATE_ONLY_TOOLS = [
  'scripts/__tests__/ac-reference-guard.test.cjs',
  'scripts/check-hook-mirror.sh',
];

/** Every checklist/reference document that ships to consumers. */
function shippedReferences() {
  let names;
  try {
    names = fs.readdirSync(REFS).filter((n) => n.endsWith('.md'));
  } catch (err) {
    throw new Error(`could not read ${REFS}: ${String(err)}`);
  }
  return names.map((n) => ({ name: n, text: fs.readFileSync(path.join(REFS, n), 'utf8') }));
}

/** The line of `text` that mentions `tool`, or null. */
function lineMentioning(text, tool) {
  return text.split('\n').find((l) => l.includes(tool)) ?? null;
}

test('AC-835-01: a repo-only tool is marked as such where it is named', () => {
  const docs = shippedReferences();
  assert.ok(docs.length > 3, `only ${docs.length} reference document(s) found`);

  const unscoped = [];
  for (const { name, text } of docs) {
    for (const tool of XPGATE_ONLY_TOOLS) {
      const line = lineMentioning(text, tool);
      if (line === null) continue;
      // The note has to be ON the line: a reader deciding about this row reads this row.
      if (!/xp-gate/i.test(line)) unscoped.push(`${name}: ${line.trim().slice(0, 100)}`);
    }
  }

  assert.deepStrictEqual(unscoped, [],
    `these rows name an xp-gate-only tool without saying it is repo-specific:\n  `
      + `${unscoped.join('\n  ')}\n`
      + 'A consumer cannot tell "I must build this" from "this does not apply to me" (#835).');
});

test('AC-835-02 anti-vacuity: the tools are still named somewhere', () => {
  // Deleting the paths would satisfy the case above and lose both checks for the
  // repository that DOES have them.
  const all = shippedReferences().map((d) => d.text).join('\n');
  for (const tool of XPGATE_ONLY_TOOLS) {
    assert.ok(all.includes(tool), `${tool} disappeared from the shipped references entirely`);
  }
});

test('AC-835-03: a consumer is told what to do instead', () => {
  // A scoping note that only says "not applicable" leaves the consumer where the issue
  // found them. The row must point at the portable equivalent.
  const all = shippedReferences().map((d) => d.text).join('\n');
  assert.match(all, /本仓库|自身仓库|only in (?:the )?xp-gate|xp-gate (?:repo|repository)/i,
    'no document explains that some criteria are scoped to the xp-gate repository');
  assert.match(all, /等价|equivalent|自带|你的项目|your project/i,
    'a consumer is told the row does not apply but not what to do instead');
});
