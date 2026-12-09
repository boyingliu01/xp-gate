# Phase 3/6: BUILD — Summary

**Status:** completed
**Commit:** 43765f64

## Slices
| Slice | ACs | Status |
|---|---|---|
| 1 canonical registry + ASCII fold | AC-915-06/07/08/08b/09 | done |
| 2 expose exemption list | AC-915-09 | done |
| 3 doctor staleness wiring | AC-915-10 | **module + tests only** (DR-005) |

## TDD evidence
RED first for every AC. Measured before the fix:
`mayModifyFiles("Skill")` → GATED, `mayModifyFiles("SKILL")` → GATED —
the deadlock, reachable through a capital letter.

## Verification
- Sprint worktree, full suite: **4954 passed, 0 failed**
- dsh plugin: 347 passed
- sprint-staleness: 4 passed, including both sides of the 14-day boundary

## Environment note (cost real time, recorded for the next sprint)
The worktree starts without `node_modules` in two places (repo root and
`plugins/dsh/`). Several suites failed with `Cannot find module` and looked like
product defects; each was the worktree, not the code. Both must be symlinked to
the main checkout before trusting a worktree test run.
`ln -s /home/bull/xp-gate/node_modules ./node_modules`
`ln -s /home/bull/xp-gate/plugins/dsh/node_modules plugins/dsh/node_modules`
