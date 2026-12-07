# Open Issues — Priority Plan (2026-12-07, supersedes the 2026-12-03 revision)

> 37 open issues. Ordering is **not** the issue number: it is
> `(does it produce a wrong verdict) × (how many people are affected) × (cost to fix now)`.
>
> Three issues arrived on 2026-12-07 (#908/#909/#910) and all three are the SAME shape this
> repository has spent the recent releases removing: **the summary contradicts the evidence
> printed directly above it.** They take the top three slots.

---

## P0 — conclusion contradicts evidence (fix first, they lie to the operator)

Verified in the source, not taken on trust:

### #908 the summary collapses WARN into silence
`src/npm-package/lib/check.js` declares `warned: 0` at **two** sites and never increments it
(`186`, `275`). A gate exiting 3 lands in `failed`, so a run with 149 Gate-4 warnings and 90
duplicated clones reports `0 failed`.
**Verified**: `grep -n warned check.js` → only initialisers and one read.

### #909 `--all` never reaches Gate 3
`src/gates/gate-3.ts:184-188` (CLI entry) calls `getChangedFiles(cwd)` unconditionally. On a
clean tree that is an empty set, so a 342-file Java project reports
`SKIPPED - Complexity (no source files to check)` **while Gate 4 enumerates the same 342**.
#820 claimed this was fixed; the library was fixed and the CLI entry was not.
**Verified**: the `--run` branch has no scope argument at all.

### #910 three output lines that mis-render "nothing measured" as "perfect"
- `test-layers.ts:292-296` **deliberately** returns 100 when the denominator is zero
  (`totalNeedingTests > 0 ? … : 100`), so "nothing to measure" renders as a perfect score
- `python-health`: prints `⚠️ No virtual environment detected`, then `✅ ... healthy`
- same for "every tool skipped"
**Verified**: read `test-layers.ts:292-296`.

**Why these three outrank everything else**: each one makes a *green* report out of *not having
checked*. That is the exact failure class #554/#800/#830/#903/#907/#878 all exist to close, and
the operator reading `10 passed / 0 failed` has no way to know otherwise.

---

## P1 — silently unreachable verification

### #878 Delphi ledger, the remainder
T7b is done (`2802416d`). Still open: the runner must reject free-text `disprove` (T3 at runner
level), and `findings[]` must be required when the tool produced a ledger. Needs a decision on
how the runner proves a provenance marker — the same question `reviewed_paths` answered for
evidence.

### #904 Delphi reviews dive into detail; the gate becomes unreachable
P0 shipped (`b94609c`): only a CRITICAL finding blocks consensus. Still open: P1 cross-round
dedupe, P2 `xp-gate delphi override`, P4 read tools that can *verify* rather than assert.
**P4 opens a new security surface and needs its own design.**

### #897 / #898 — DONE, close them
#898 verified working on 2026-12-07: CI committed `.meta-gate-history.jsonl` twice, and the
record reads `5/5 caught`. #897 delivered `--verify-fixtures` and all five fixtures now name
their `regressionCommit`. Both are complete; closing them is bookkeeping.

---

## P2 — real, but blocked on something other than effort

| Issue | Blocked on |
|---|---|
| **#901** config semantic duplication | A second labelled project. Measured: this repo has **2** config-key constants, each defined once and reused — zero positives, zero negatives. A detector built here would be validated only against its own example. |
| **#790** mirror governance A/B/C | Your decision, deferred until mirror work is reached |
| **#877** S1 remainder | Effectively done (`cb04ae90`). T10 was re-scoped after three Delphi rounds found no consensus; it is now a regression guard, not a security boundary. |
| **#796** no executable 3-seat CLI | Needs an external-only run path; overlaps #878's runner work |

---

## P3 — contained features with clear acceptance

#829 Rust Gate 10 wiring · #802 C# cast audit · #748 `xp-gate cognition` ·
#750 cognitive baseline (shipped, verify then close) · #731 setup-dotnet (shipped `11a19026`) ·
#730 multi-language auto-registration

---

## P4 — index issues and long arcs

#685/#690–#700 ARCH-* family (33-rule tracking) · #610/#609/#608 family ·
#640/#638 performance and debt tracking · #562 coverage ratchet

**No ARCH-* work until #685 is split.** One issue listing 33 rules cannot be completed, only cited.

---

## Not worth doing as written

- **#791** — re-measured 2026-12-04: **0 records over 60 s** in 782 samples. The "82 fake passes"
  population is gone, and the mechanism that produced it (`SEMGREP_TIMED_OUT` → SKIP) is closed.
  I asked for it to be closed or re-opened with a reproducing runner; no reply yet.
- **#539** System-One mock density — the gate it modulates is now a Gate-5 sub-step, so the
  premise moved.

---

## Measured, not assumed

| Claim | How it was checked |
|---|---|
| #908 `warned` never written | `grep -n warned check.js` → 2 initialisers, 1 read |
| #909 `--all` unreachable in the CLI | read `gate-3.ts:184-188` |
| #910 zero-denominator | read `test-layers.ts:294` |
| #898 history works | CI commit `e39490c2` contains `5/5 caught` |
