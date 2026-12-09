# Design — DSH guard hardening (sprint/2026-12-08-01, issue #915 remainder)

> **Status: REVISION 4 — awaiting R2 re-review.**
> Round 1 (3/3 REJECT): namespace stripping is not injective ⇒ removed.
> Round 2 (3/3 REJECT): the safety claim was an assertion ⇒ invariants I1–I3;
> non-string coercion closed; canonical-vs-display fixed; staleness data flow.
> Round 3 (3/3 REJECT, architecture seat APPROVED twice): I3 was FALSE as
> written (the function preserves `/` while the invariant denied it) ⇒ R0
> registry validation + I3 re-derived; I2 restated in code units; mtime
> objection answered with its failure direction.
> See DR-001, DR-002, DR-003.
> Written BEFORE `sprint-init` on purpose: once `.sprint-state/` exists, the DSH
> guard denies `write`/`edit`/`bash`, so a design that needed revision after a
> non-APPROVED verdict could not be revised. This is the bootstrap ordering the
> guard's own design implies and that #915 exposed.

## Problem

`delphiGuardDecision()` refuses every write-class tool while `.sprint-state/`
exists without an APPROVED verdict. The main escape hatches landed in `7be04282`:

- `skill` and `mcp_connector_status` are no longer gated;
- a sprint idle for more than 14 days no longer jails the project;
- every denial names an escape that requires no tool at all.

Two parts of #915 remain, both from its "白名单匹配健壮性" item:

1. **Whitelist matching is exact and case-sensitive.** `exec.name` compared with
   `Set.has` fails for `Skill` or `Delphi-Review`. The consequence is the
   deadlock the list exists to prevent, arriving through a capital letter.
2. **The effective exemption list is invisible.** A user locked out cannot tell
   whether their tool was exempted, misspelled, or never reached the guard. They
   cannot self-diagnose, and neither can a bug report.

## Decision

### D1 — One canonical registry, one comparison rule (revision 4)

```ts
// The registry is VALIDATED at module load; an invalid entry is a startup
// error, not a silently-widened allow-list.
const UNGATED_TOOLS: readonly string[] = Object.freeze(
  RAW_UNGATED.map(assertCanonical).sort(),
);

function assertCanonical(name: string): string {
  if (name !== name.trim().toLowerCase()) throw new Error(`not canonical: ${name}`);
  if (name.includes("/")) throw new Error(`namespaced entry refused: ${name}`);
  return name;
}

function canonical(x: unknown): string {          // the ONLY normaliser
  if (typeof x !== "string") return SENTINEL;     // never exempt
  // ASCII-only fold. String#toLowerCase is locale-sensitive for a handful of
  // code points (the Turkish dotless i is the classic), and I2 is stated in
  // ASCII terms -- so the fold must be too, or the invariant and the code
  // would disagree exactly as I3 did in revision 3.
  return x
    .replace(/^[\u0020\u0009]+|[\u0020\u0009]+$/g, "")
    .replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}
```

`mayModifyFiles(x)` = `!UNGATED_TOOLS.includes(canonical(x))`.
`ungatedToolNames()` = `[...UNGATED_TOOLS]` — the registry itself, already
sorted and canonical, derived from the same frozen array the comparison reads.

#### The invariants, stated so they can be checked

> **R0 (registry well-formedness).** Every entry of `UNGATED_TOOLS` satisfies
> `entry === entry.trim().toLowerCase()`, contains no `/`, and is unique. This is
> ENFORCED at load by `assertCanonical`, not assumed (FC-01). Uniqueness follows
> from the dedupe in `RAW_UNGATED`'s validation.

> **I1.** For any input `x`, `x` is exempt iff `canonical(x) ∈ UNGATED_TOOLS`.

> **I2 (injectivity of canonical on the registry).** For strings `x`, `y`:
> `canonical(x) === canonical(y)` iff `x` and `y` differ only by ASCII case or by
> leading/trailing U+0020/U+0009. Spelling it in code units rather than as
> "the same name written two ways" is the point (FC-03): the relation is
> defined, not gestured at.

> **I3 (namespace opacity).** By R0 no registry entry contains `/`; by
> definition `canonical` only trims and lowercases, so it never introduces or
> removes a `/`. Therefore `canonical(x)` contains `/` iff `x` does, and hence
> any `x` containing `/` fails the membership test in I1. **Every
> `/`-containing name is gated, whatever its prefix and depth** (FC-04).

> **I4 (non-string refusal).** `canonical` maps every non-string to `SENTINEL`,
> which is not in `UNGATED_TOOLS` (R0 forbids it). No coercion path exists
> (FC-02 round 2). Whitespace-padded STRINGS remain valid inputs — `trim()` runs
> on them, and the sentinel path is never reached (FC-01 round 3).

**Revision 3 error, recorded:** I3 previously read "No canonical name contains
`/`" while `canonical()` preserved `/`. The invariant was true of the registry
and false as written about the function. R0 + the explicit derivation above
replace it.


### D2 — The list is reachable, not broadcast

`ungatedToolNames()` returns the canonical values, sorted (TC-01: canonical, not
display — the same strings `mayModifyFiles` compares against).

Denial messages do NOT inline the list. They point at `xp-gate doctor`.
Rationale: a denial can be triggered by any caller, including an MCP tool, and
inlining the full exemption surface tells an attacker exactly which names to
collide with.


### D3 — Staleness: advisory, never silent, with a stated data flow

`sprintStaleness(root)` already exists in `plugins/dsh/src/hooks.ts`.

| Question | Answer |
|---|---|
| Source | `.sprint-state/sprint-state.json` mtime |
| Why mtime, not a field | A sprint that only ever wrote `started_at` has no "last touched" field; mtime cannot be forgotten by a state writer |
| "Stale" | age > 14 days ⇒ guard stands down, notice returned |
| What updates it | Every `phase-transition`, which rewrites the file through `SprintStateManager.save()` — the only writer in the codebase |
| Unreadable state | returns `null` ⇒ guard stays ON (an unmeasurable age must not look stale) |

`xp-gate doctor` reports it by invoking the SAME function from the plugin
package, not a re-implementation, so the two surfaces cannot disagree.

#### On the mtime write-lifecycle objection (round 3 FC-02) — considered, not accepted as blocking

The objection: "any write updates mtime" is not guaranteed; an atomic rename or
external tooling could preserve it.

1. **The failure direction is the safe one.** If mtime is preserved across a
   write, the sprint merely looks OLDER than it is, so the guard stands down
   EARLIER. The consequence is "the guard is not enforcing for an
   abandoned-looking sprint", which is what it already does for a genuinely
   stale one and what #915 asked for. A wrong mtime cannot make a fresh sprint
   MORE protected; it can only under-protect, and the escape hatch (delete
   `.sprint-state/`) is unaffected.

2. **There is exactly one writer.** `SprintStateManager.save()` is the only code
   that writes `sprint-state.json`. An external process editing the file is
   outside the guard's threat model — such a process can equally delete
   `.sprint-state/` outright.

Recorded as an operational note rather than a design change: a monotonic field
would be written by the same code that already controls the file, so it adds no
assurance over mtime.


## Non-goals

- Changing the 14-day threshold (chosen deliberately generous: wrong-low is
  harmless, wrong-high is the outage).
- Exempting `bash`. It is the hole the "unknown means writable" rule closes.
- Making the guard configurable off. A user who wants that can delete
  `.sprint-state/`, which is stated in every denial.

## Acceptance criteria

| ID | Criterion |
|----|-----------|
| AC-915-06 | `Skill`, `SKILL`, ` DelPhi-Review ` are exempt BECAUSE their canonical form is a registry entry (I1). `DelPhi-Review`'s canonical form is `delphi-review`, which IS listed — the criterion tests the canonicalisation, not a second exemption |
| AC-915-07 | `Bash`, `xp-gate/bash`, `read/bash`, `skill/bash`, `a/b/c/skill` are ALL gated (I3: by construction, not by listing) |
| AC-915-08 | An unrecognised tool is still treated as writable-therefore-gated |
| AC-915-08b | Non-string input (`["bash"]`, `null`, `{}`, `42`) is never exempt (I4) |
| AC-915-09 | `ungatedToolNames()` returns the frozen canonical sorted registry; a load-time test asserts R0 (lower-case, slash-free, unique) |
| AC-915-10 | `xp-gate doctor` reports staleness via the same `sprintStaleness()` the guard uses |


## Risk

Normalisation is a widening operation on an allow-list, which fails OPEN if it
is wrong — that is why the first draft was rejected five times.

The mitigation is structural: R0 refuses an ill-formed registry at load, I2
bounds what two names can collapse into, and I3 makes every namespaced form
gated by construction. AC-915-07 samples the adversarial space; I3 covers it.

A future "simplification" that reintroduced prefix-dropping would break I3 and
fail AC-915-07 immediately.

## Question for reviewers (round 1, answered)

> Is the one-way normalisation sufficient, or does dropping namespace prefixes
> introduce a collision path?

It did. The design now does not drop them.
