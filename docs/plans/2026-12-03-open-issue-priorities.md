# Open Issues — Priority Plan (2026-12-03)

> Generated from the 41 open issues after the sessions of 2026-12-01..03.
> Priority is **not** the issue number and **not** the label. It is
> `(blocks other work) × (silent-failure risk) × (cost to do now)`.
>
> Anything already resolved but still open is listed in §5 with the commit that
> settled it; closing those is bookkeeping, not work.

---

## The one-line ranking

| P | What | Why this rank |
|---|---|---|
| **P0** | #900 ccn-verify mislocates anonymous callbacks | A verifier that UNDER-reports is the exact fail-open this repo keeps fixing; it feeds Gate 3 |
| **P1** | #897 corpus must grow · #829 Rust Gate 10 | Silent-skip families, both still open with real work left |
| **P2** | #878/#877 Delphi ledger · #790 mirror governance | Blocked on a decision or on serialisation, not on effort |
| **P3** | #748 cognition report · #802 C# cast audit · #731/#730 language detection | Contained features with clear acceptance criteria |
| **P4** | ARCH-* family (#685..#700) · #609/#608/#606 | Index issues and rule additions; large, low urgency |
| **P5** | #898 retention · #638/#640/#562/#539 | Tracking or measurement issues whose premise has moved |

---

## §1 P0 — do first, blocks trust

### #900 `locateBodyAtRow` binds an anonymous callback to the wrong function

**Why P0.** Measured: a 13-line `process.stdin.on('end', ...)` callback is located
as the two lines *two functions earlier*, and `recomputeRow()` then recomputes its
CCN from that unrelated body — reporting **1 where lizard measured 2**. The output
is `corrected: true`, so it looks verified.

It is an under-count in the direction #543/#666/#737 exist to prevent, and
`ccn-report --csv-verified` is what Gate 3 hands the ratchet. A verifier that can
silently lower a number invalidates every ratchet reading that passes through it.

**Cost.** Small: validate that the located body CONTAINS the requested start line;
return `null` (→ `unlocatable`) when it does not, never `corrected: true`. Plus one
test with two adjacent anonymous arrows (single-line then multi-line).

**Acceptance.** A regression test that fails on the current code and passes after;
the two seeds named in the issue verified.

---

## §2 P1 — silent-skip families with real work left

### #897 meta-gate corpus must grow with each fail-open fix

The audit mechanism landed (`--audit-corpus`), and it immediately reported
**20 fail-open fixes in 120 commits, 0 with a fixture**. The corpus is still 4
fixtures. Two attempts to add a fifth were abandoned because neither could
falsify the pre-fix code — which is the correct bar and is now documented in
`tests/meta-gate/README.md`.

**Next concrete step.** Pick the three most recent fail-open commits from
`node tests/meta-gate/run.mjs --audit-corpus 120` and build one fixture each,
verifying each goes red on its pre-fix revision. If a class has no reproducible
shape, record that in the commit body — the audit cannot read intent.

### #829 Rust: Gate 10 SAST ruleset + the Tauri case

Detection, Gate 5, Gate 3 and the adapter are done. Left: semgrep's `p/rust`
ruleset wiring in Gate 10 (Gate 10 still SKIPs for Rust rather than passing it),
and the mixed `package.json` + `src-tauri/**/*.rs` end-to-end case, which I
verified standalone but not in the dual-language form.

**Precondition.** None. It is a small, well-bounded addition.

---

## §3 P2 — blocked on a decision or serialisation

### #877 / #878 Delphi finding ledger

Design approved (3/3), S0 and part of S1 landed via #895. #878 is the runner +
gate half and its own text says it **must be serialised with the CCN refactor**
of `delphi-external-review.cjs`.

**Decision taken 2026-12-03:** CCN refactor is senior to this. Note that the
refactor turned out to be a *baseline* problem, not a code problem — live CCN is
≤10 across the repo — so #878 is no longer blocked by complexity debt, only by
the 36 KB file still sitting at 90% of the Gate MW per-seat budget.

**Next step.** Split `delphi-external-review.cjs` so the two halves can be
reviewed in separate pushes (the file cannot be covered in one 40 KB review).

### #790 Mirror governance A/B/C

~429 mirrored files, ~30,400 duplicated lines, and 58 recorded rework paths.
**Deferred by the maintainer 2026-12-03** until mirror work is actually reached.
When it is, the decision needed is which of A (generate at build only), B
(keep mirrors, strengthen the guard), or C (drop npm mirrors) to take.

---

## §4 P3 — contained features, clear criteria

| Issue | Work | Note |
|---|---|---|
| #748 `xp-gate cognition` | Advisory CCN × CogC divergence report | Data already exists (#750); the report does not |
| #802 C# cast audit | Signed/unsigned mismatch, narrowing truncation | Rule addition, no infrastructure |
| #731 `actions/setup-dotnet` | Make the C# branch really run on CI | Needs a runner decision |
| #730 multi-language auto-registration | `init` full scan + commit/push incremental | Touches `LANGUAGE_REGISTRY` |

---

## §5 Already resolved, still open — close these

| Issue | Settled by | Evidence |
|---|---|---|
| #834 spec_hash binding | `b5c6d506` | `spec_path` + three states + escape guard |
| #825 `XP_STAGED_ACM` leak | `59fcf8bf` | `unset` in the fixture + AC-825-01 |
| #819 vendored `githooks/` | `395d05a4` | per-file fallback + fail-closed |
| #711 project-level `channels` | `0a805c8a` | reported, machine still authoritative |
| #712 Delphi install-time guard | `61c8853a` | `pinned_models` + install runs the chain |
| #706 kotlin lint that cannot run | `ac7642ad` | ktlint rule applied to detekt |
| #746 CogC collection | `7f2cc03f` | `-Ecognitive`, column-adaptive, null≠0 |
| #727 baseline drift | `e2f1a350` | 556 orphans reported and cleared |

Closing these is bookkeeping, but leaving them open distorts every later
priority pass — this list itself was rebuilt twice because of it.

---

## §6 What this plan deliberately does NOT do

- **No measurement issues without a consumer.** #869 and #868 were closed on
  2026-12-03 because the decisions they were preconditions for had been taken.
  The same test applies to #638 and #562: if nobody is waiting on the number,
  the measurement is not priority.
- **No ARCH-* work until the index issues (#685) are split.** A single issue that
  lists 33 rules cannot be completed; it can only be cited.
- **No 1000-line-file refactor as a batch.** `doctor.js` is 4373 lines and
  `gate-runner.js` 1489, but both are **WARNING-only** — they do not block a
  commit. The ERROR-level violations (`test-alignment.ts`, five long functions)
  are what the gate actually refuses, and those come first.
