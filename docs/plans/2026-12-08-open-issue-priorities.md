# Open Issues — Priority Plan (2026-12-08, supersedes the 2026-12-07 revision)

> 40 open issues. The ordering rule is unchanged and stated here so it can be argued
> against rather than re-derived: **(does it produce a wrong verdict) × (how many users
> hit it) × (cost to fix now)**.
>
> Seven new issues arrived on 2026-12-08 (#911–#917). **Two are regressions of fixes this
> repository already shipped** (#914, #915), and one produces two contradictory verdicts
> in a single run (#917). Those three take the top slots.

---

## P0 — the tool reports success while doing nothing, or contradicts itself

### #917 `principles` prints FAIL, then `✓ No violations found`, then exits 0
1753 violations detected, `FAIL` printed, then the aggregator prints a clean verdict and
the process exits 0. Cause per the report: `stdio: 'inherit'` lets the CHILD's summary
leak past the parent's decision, and the child's "clean" line wins.
**Verified**: `gate-runner.js` has multiple `stdio: 'inherit'` sites.
**This is the root of #908's symptom** — the same family, one level lower.

### #914 REGRESSION — the DSH gate tools always return PASS on Windows
#669 changed the dialect test from `process.platform` to `shell.bashPath`, but **DSH's
shell object does not expose `bashPath`**, so it still resolves to `powershell`. The
`exit $__rc` suffix #669 added then produces exit code 0 when `$LASTEXITCODE` is `$null`.
Result: `gate-check` / `gate-principles` / `gate-arch` print `PASS`, emit no report body,
and execute nothing. The same path pollutes the save-time principles check.
**Regressed fix**: #669.

### #915 REGRESSION — a sprint with state but no verdict still deadlocks the session
Reported as "delphi-review itself is blocked". Checked the code: `delphi-review` and
`sprint` ARE in `UNGATED_TOOLS` (`hooks.ts:69-70`) and 16 deadlock tests pass — so that
part of the report no longer reproduces on this tree.
**The real gaps it identifies are both live:**
1. `skill` and MCP tools are NOT exempt, and the default is "unrecognised = may write".
   I hit exactly this yesterday: loading a skill was denied, and the only escape was
   deleting `.sprint-state` from a terminal outside the session.
2. **No staleness handling.** A sprint paused on `wait_uat` for a year still locks the
   project forever. The report calls it a "zombie sprint" and that is the right name.
**Regressed fix**: the #865 family (zombie sprints were fixed on the pre-commit side only).

### #908 the check summary collapses WARN into silence
`check.js` declares `warned: 0` at two sites and never increments it. 149 Gate-4 warnings
plus 90 duplicated clones came out as `0 failed`.
**Verified**: `grep -n warned check.js` → 2 initialisers, 1 read.

### #909 `--all` never reaches Gate 3
`gate-3.ts:184-188` calls `getChangedFiles()` unconditionally; the scope never arrives.
342 Java files → `SKIPPED (no source files)` while Gate 4 enumerates the same 342.
#820 fixed the library and left the CLI entry untouched.
**Verified**: the `--run` branch has no scope argument.

---

## P1 — wrong verdicts with a narrower blast radius

### #910 three lines that render "nothing measured" as "perfect"
`test-layers.ts:292-296` **deliberately** returns 100 at a zero denominator
(`totalNeedingTests > 0 ? … : 100`); `python-health` prints a ⚠️ then `healthy`; so does
the all-tools-skipped case. Same family as #908, three independent sites.

### #916 csharp testhost failure misread as a test failure
The regex says `test host 进程已退出` (with a space); the real message is `Testhost` (no
space). `grep -i` ignores case but not spacing, so the environment fault is classified as
a code failure.
**Verified**: `adapters/csharp.sh:258`.

### #913 generated code is reviewed as hand-written code
`src/generated/**` is scanned with no default exclusion, even when gitignored, producing
必然成立 warnings ("file too large", "too many exports") the user can neither fix nor
adopt as debt. 36% of one project's findings.

### #878 Delphi ledger, the remainder  ·  #904 Delphi detail rabbit-hole, P1/P2/P4
Both partially shipped; the remainders are larger than a fix (P4 opens a new security
surface and needs its own design).

---

## P2 — real false positives, narrower still

| #912 | `missing-error-handling` only looks for `try`, so `if (!x.ok) throw` reads as unhandled. 11/11 in the report. |
| #911 | `solid.dip` flags `new DomainError()` (a throw) the same as `new Collab()` (a real dependency). |

Both are rule-quality defects: they produce warnings, not wrong verdicts, so they sit
below the blocking ones.

---

## P3 — blocked, or a decision rather than a fix

| Issue | Blocked on |
|---|---|
| #901 config semantic duplication | a second labelled project; this repo has 2 key constants, no positives |
| #790 mirror governance | your A/B/C decision |
| #796 executable 3-seat CLI | overlaps #878's runner |

## P4 — features and long arcs
#829 Rust Gate 10 · #802 C# cast audit · #748 cognition · #730 auto-registration ·
ARCH-* family (#685/#690–#700) · #610/#609/#608 · #640/#638 · #562

---

## Not worth doing as written
- **#791** — 0 of 782 recorded runs exceeded 60 s (re-measured 2026-12-04); the timeout
  mechanism behind the original population is closed.
- **#539** — its gate is now a Gate-5 sub-step; the premise moved.

---

## The pattern worth naming

Of the seven new issues, **five** (#908, #910, #913, #914, #917) are the same defect:
**a check that did not run, reported as a check that passed.** This is not a coincidence
of reporting — it is the dominant failure mode of this codebase, and it is why #903,
#907, #878-T7b and #908 keep arriving from different directions.

A structural remedy worth considering after the P0 set: make every gate's summary line
carry the count of things it actually examined, so "0 violations" can never be printed
by a run that inspected 0 files. Several of these issues would have been caught at
authoring time by that one rule.
