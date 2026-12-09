# Phase 1/6: PREP — Summary

**Status:** completed
**Date:** 2026-12-08

## Task
Harden the DSH sprint guard (#915 remainder): normalise tool-name matching,
expose the effective exemption list, surface staleness in doctor.

## Sizing
**lightweight** — two small items from a five-item issue; three items already
landed in `7be04282`. No schema change, no new module, one file plus doctor.

## Isolation
- Branch: `sprint/2026-12-08-01`
- Worktree: `.worktrees/sprint-915-878`
- Base: `7be04282` (main)

## Bootstrap ordering (constraint discovered in PREP)
`sprint-init` makes the DSH guard deny `write`/`edit`/`bash` until an APPROVED
verdict exists. The design document was therefore written BEFORE `sprint-init`;
a design that needed revision after a non-APPROVED verdict could not be
revised. This is the guard design's own implication, and #915's subject.

Verified after init: `bash` still usable (the new exemptions and the escape
hatch from `7be04282` are what make the sprint runnable at all).

## Outputs
- `docs/plans/2026-12-08-dsh-guard-hardening-design.md`
- `.sprint-state/sprint-state.json`

## Next phase context
Design is DRAFT and needs Delphi R2 (3 distinct models, >=90% consensus).
