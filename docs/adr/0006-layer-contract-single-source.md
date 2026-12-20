# 0006. Layer contract is the single source of truth; native tool configs are generated and committed

## Status

Accepted

## Context

#690 (ARCH-03) asked for a language-agnostic declaration of layers and permitted
dependency directions, then generation of each language's native tool config.
Two questions were left open by the issue:

1. Does `.layer-contract.yaml` merge with, or coexist alongside, the existing
   `architecture.yaml`?
2. Are generated tool configs written into the repository or produced at runtime?

ADR 0002 already settled that an explicit layer contract wins over the
hard-coded ArchUnit-derived principles rules when present. Leaving a second
authoritative file (`architecture.yaml`) would recreate the exact "two configs,
one unread" failure that #686 identified as dead configuration.

For generation, a runtime-only artifact cannot be reviewed, cannot be diffed in
a PR, and silently drifts from the declaration. A committed artifact can be
reviewed and checked for sync.

## Decision

`.layer-contract.yaml` is the single source of truth for layer definitions and
permitted dependency directions. `architecture.yaml` remains in place for the
existing Gate 6 checker and is not a second authoritative source for the layer
contract; once ARCH-03's `check` command lands, it will read the layer contract
for directions and treat `architecture.yaml` as a legacy alias. Until then the
hard-coded principles rules remain the default when no layer contract exists,
per ADR 0002.

Generated native configs are committed into the repository, and `xp-gate arch
generate --check` verifies they are in sync with the contract. Generation is
idempotent: the same contract always produces byte-identical output.

## Consequences

### Positive
- One declaration drives every language tool; no competing sources of truth.
- Generated configs are reviewable in PRs and drift is detectable in CI.
- Unlocks #691-693 (ARCH rules expressed as layer-contract instances).

### Negative
- Generated files add repository surface and must be kept in sync; a stale
  generated file needs `generate` (not a hand-edit) to fix.
- Supporting four languages' native config formats is real work; the first
  slice covers TS (dependency-cruiser) and Python (import-linter) only.

## Alternatives Considered

- **Coexisting configs**: rejected — recreates the dead-config problem (#686).
- **Runtime temp generation**: rejected — artifacts unreviewable and drift
  invisible.

## References

- #690 (ARCH-03), ADR 0002, #686, #685
