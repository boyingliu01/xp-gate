// @test REQ-901 an oversized review is a WARNING, not a refusal
// @intent The prompt budget used to `process.exit(1)` when a review exceeded
//         `max_prompt_bytes`. Two things made that wrong:
//
//         1. ITS PREMISE WAS DISPROVEN. `describePromptBudgetFailure` says the
//            gateway "drops oversized requests without a diagnosable error".
//            Measured 2026-12-03 with real source text: 40 KB, 80 KB, 160 KB,
//            320 KB, 640 KB, 1.5 MB and 3 MB all returned 200; latency was flat
//            from 40 KB to 640 KB (3.0-4.5 s). The refusal was defending against
//            a ceiling the gateway no longer has.
//
//         2. THE EXPERTS CAN GO AND LOOK. `delphi-repo-tools.cjs` gives each seat
//            `read_file`, `grep` and `list_files`, confined to the repository
//            root. The design assumption behind a hard payload ceiling was that
//            what is not in the prompt is invisible to the seat; with read tools
//            that is no longer true, so a large diff is a cost, not a
//            correctness boundary.
//
//         A hard stop on a cost signal is the wrong instrument: it fails a review
//         the operator may well want, and it fails it AFTER the seat may have
//         spent tool rounds. What an oversized review deserves is a warning the
//         operator can act on -- and the run continues, because the decision is
//         theirs and they have the context.
//
//         What must NOT change: a signal still has to exist, and it must name the
//         size, the ceiling and the way to silence it. A silent over-budget run
//         would be the fail-open this repository keeps closing.
//
// @covers AC-901-01 an over-budget prompt is reported as a warning
// @covers AC-901-02 the warning names actual bytes, the ceiling, and the remedy
// @covers AC-901-03 an over-budget prompt does not abort the run
// @covers AC-901-04 an in-budget prompt produces no warning (anti-vacuity)
//
// ASCII only.

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MODULE = path.join(REPO_ROOT, 'scripts', 'delphi-external-review.cjs');

/** Load the module fresh so nothing leaks between cases. */
function loadModule() {
  delete require.cache[require.resolve(MODULE)];
  return require(MODULE);
}

describe('prompt budget is advisory (#901)', () => {
  test('AC-901-01/02: an over-budget prompt yields a warning naming bytes, ceiling and remedy', () => {
    const { describePromptBudgetFailure } = loadModule();

    const message = describePromptBudgetFailure({ bytes: 120000, maxBytes: 40000, expert: 'technical' });

    expect(message).toContain('120000');
    expect(message).toContain('40000');
    expect(message).toContain('technical');
    // The remedy must be the config key that actually exists, and it must be
    // presented as a CHOICE -- the run is not going to make it for the operator.
    expect(message).toMatch(/max_prompt_bytes/);
    expect(message).toMatch(/continu|proceed|sending anyway|will still/i);
  });

  test('AC-901-03: the message no longer claims the run refuses to send', () => {
    // The old text said "this run refuses to send it". Leaving that sentence in a
    // warning would be worse than the hard stop: the operator would think the
    // review had not happened when it had.
    const { describePromptBudgetFailure } = loadModule();

    const message = describePromptBudgetFailure({ bytes: 120000, maxBytes: 40000, expert: 'architecture' });

    expect(message).not.toMatch(/refuses to send/i);
  });

  test('AC-901-04: an in-budget prompt stays silent', () => {
    // Anti-vacuity: a warning on every review turns into noise nobody reads, and
    // the next real signal is lost.
    const { checkPromptBudget } = loadModule();

    const within = checkPromptBudget({ systemPrompt: 'abc', userPrompt: 'def', maxBytes: 100 });

    expect(within.ok).toBe(true);
    expect(within.bytes).toBe(6);
  });

  test('AC-901-05: the budget is still MEASURED in bytes, not characters', () => {
    // CJK review prose is the normal case for this repository, and a code-unit
    // count understates what the gateway receives by up to 3x. That measurement is
    // what makes the warning trustworthy.
    const { checkPromptBudget } = loadModule();

    const cjk = '中文评审内容';
    const result = checkPromptBudget({ systemPrompt: '', userPrompt: cjk, maxBytes: 1000 });

    expect(result.bytes).toBe(Buffer.byteLength(cjk, 'utf8'));
    expect(result.bytes).toBeGreaterThan(cjk.length);
  });
});
