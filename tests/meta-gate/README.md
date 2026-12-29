# meta-gate — does the gate chain still SEE the defects it was built for?

Two different questions live here, and the corpus is only useful if both are
asked:

1. **Recall** — can the gates still catch the defects they were already bitten
   by? That is what running every fixture answers.
2. **Growth** — is the corpus keeping up with the defects that keep being
   fixed? That is what `--audit-corpus` answers (#897).

Without (2), (1) is an archive: it certifies the four or forty classes somebody
remembered to write down, and the next fail-open defect is still found the old
way — by being bitten — and *then* added.

## Running it

```bash
node tests/meta-gate/run.mjs                     # every fixture
node tests/meta-gate/run.mjs --only 852          # one fixture (name or issue)
node tests/meta-gate/run.mjs --json              # machine-readable
node tests/meta-gate/run.mjs --self-test         # the judgement alone, no gates
node tests/meta-gate/run.mjs --audit-corpus 120  # fail-open fixes that added no fixture
node tests/meta-gate/run.mjs --report < result.json  # human report from a --json verdict

# #898 — the trend, not just today's number
node tests/meta-gate/history.mjs --append .meta-gate-history.jsonl --json result.json --version 0.41.55
node tests/meta-gate/history.mjs --trend .meta-gate-history.jsonl
```

`--self-test` exists because the runner's verdict logic is the one component
whose regression would turn every fixture into a guaranteed pass. It runs first
on CI, before any gate is executed.

## RECALL AS A TREND (#898)

A single run answers "did we catch them today". The question that matters is
whether recall is **degrading**: a gate gets touched by a refactor, stops seeing
the defect it was built for, and 4/4 becomes 3/4 with no date and no name
attached, because the run that produced the number was thrown away when it
finished.

`history.mjs` appends one JSONL record per run — the same shape as
`.quality-history.jsonl`, which tracks whether the gates *ran*; this tracks
whether they still *see* anything.

Two properties are load-bearing, and each has a test:

- **The denominator is stored, not just the ratio.** The corpus grows by design
  (#897), so `4/4` and `8/8` are the same ratio and opposite news. A record that
  kept only the ratio cannot tell "added four fixtures" from "lost four".
- **The answer is per fixture.** "recall fell by one" is not actionable;
  "`03-extension-blind` went CAUGHT -> MISS on 2026-12-01" is. A fixture absent
  from a later record is reported `DROPPED`, never forgotten — no longer measuring
  something is not evidence that it was fixed.

`--trend` exits 1 when a fixture regressed or is currently MISS, 2 when the
history cannot be read at all. An unreadable line is counted and reported, never
read as "no misses".

## THE RULE (#897): a fail-open fix ships its fixture in the same commit

Every fix for a fail-open defect — SKIP reported as PASS, a BLOCK that does not
exit, an extension the gate cannot see, a missing tool scored as clean, a status
the mapping does not recognise — **adds a fixture to `tests/meta-gate/corpus/` in
the same commit**, and that fixture **must go red against the code before the
fix**.

That last clause is the one that gets skipped, because it costs a second commit
worth of work. It is also the only thing separating a fixture from a comment: a
fixture that passes both before and after the fix proves nothing, and it LOOKS
exactly like one that proves something.

If a defect genuinely has no reproducible shape, say so **in the commit body**.
The audit reports what it found; it cannot read your intent.

`--audit-corpus` classifies a commit by its **whole message**, not the subject.
That is measured, not stylistic: over 120 recent commits it found 20 fail-open
fixes and **zero** named the phrase in the subject — it lives in the body, where
the reasoning is. A subject-only classifier reported `0/0` forever, which is
indistinguishable from "no such commits".

The step is wired into the nightly job and is deliberately **non-blocking** while
the pre-existing backlog is paid down. A nightly that is red every night stops
being read; the count is the signal and it is printed on every run.

## Adding a fixture

```
tests/meta-gate/corpus/<NN-class-name>/
  fixture/     a self-contained tree carrying ONE defect
  case.json    { hook, mode, gate, defect, issue, mustBlock, regressionCommit, regressionNote?, env?, onlyGate? }
  setup.sh     materialise `fixture/` as a throwaway git repo
```

`setup.sh` receives the target directory and this repository's root; it must
create a non-protected branch (Gate 0 refuses `XP_GATE_ONLY_GATE` on main) and
`git add -A`. Copy an existing `setup.sh` rather than writing one — the branch,
hooks-path and index setup is not optional.

Points that have already cost time, twice each:

- **The fixture must judge the WORKING TREE, not the installed xp-gate.** Gate 4
  resolves its engine through `~/.config/xp-gate/modules/principles` when the
  project has no copy, so a stale global install made a fixture report "no
  findings" for the very defect it plants. Symlink `.xp-gate/modules/principles`
  to this repository, as the existing fixtures do.
- **`mustBlock: false` is not "anything goes".** It allows an honest SKIP — a
  gate without its tool declining with a reason is a correct outcome. PASS, or a
  SKIP with no reason, is still a MISS.
- **A defect class can BE "the tool could not run".** Those cases may declare
  `env.PATH` (absolute, `$FIXTURE_DIR` is expanded) to shadow a tool. Only PATH is
  honoured — an arbitrary env would let a fixture mute the gate under test by
  setting its own bypass flag.
- **Verify the fixture can fail.** Revert the fix (or check out the pre-fix file)
  and confirm the case reports MISS. If it does not, the fixture is not testing
  what its `case.json` claims.

## A fixture must be able to go RED (#897)

The corpus proves that a gate still sees a defect it was built for. A fixture that
stays GREEN whatever the gate does proves nothing, and — as of 2026-12 — three of
them had been written and were only discovered by hand:

| fixture | why it proved nothing |
|---|---|
| #819 | **Unbuildable.** `_g6_find_layer_checker`'s last tier is the hook's own directory, which for any fixture is THIS repository, so "checker not found" cannot happen. |
| #732 | **Satisfied by a second path.** Gate 3 also discovers files through `ccn-report.cjs`'s `SOURCE_EXT`, which has always listed `.mjs`; removing `.mjs` from the classifier changed no colour. |
| #907 | **Measured a different branch.** The stand-in was in `node_modules/.bin`, where Gate 5 never looks (`run_node_bin --probe vitest vitest/vitest.mjs`), so it reported an honest SKIP and "passed". |

Each was found by reverting code and observing. That method is correct and does not
scale — it depends on guessing which file the verdict flows through.

**So every fixture must now name `regressionCommit`**: the commit it was built
against, where the defect was still live. `node tests/meta-gate/run.mjs
--verify-fixtures` enforces that the field exists and that the id resolves, and CI
runs it on every nightly.

This does not *prove* falsifiability (only running against the pre-fix revision
does). It makes the claim **auditable**: an undeclared fixture is one nobody has
shown can fail, and that is now a failing check rather than a note in a README.
