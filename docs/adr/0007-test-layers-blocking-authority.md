# ADR 0007 — test-layers blocking authority and artifacts

## Status
Accepted (2026-12-30) — incremental delivery for issue #1182.

## Context
The initial P2-min blocking mode read policy, baseline, coverage and mutation evidence
from the working tree and evaluated only uncommitted changes. That made it usable as a
local hint but not as a CI gate: a PR could weaken policy/baseline or forge evidence in
the same change set, and committed changes were invisible.

## Decision
- Working-tree mode (`--block` without `--base`) reads policy and baseline from `HEAD`
  (falling back to the working tree only for initial policy adoption). Changed files are
  the working-tree diff vs HEAD plus untracked files.
- Base mode (`--base <ref> --artifacts <abs-dir>`) resolves `merge-base(ref, HEAD)`,
  reads policy/baseline from that commit, and evaluates `merge-base..HEAD`. `--base`
  requires `--artifacts`; the artifacts directory must resolve outside the repository.
- Base mode requires `<artifacts>/artifacts.json` with `version: 1`, `head_commit` equal
  to HEAD, and `generated_at` within 24h and not in the future. Coverage is read from
  `<artifacts>/coverage/lcov.info`; mutation evidence from
  `<artifacts>/mutation-evidence.json`.
- If the source policy changes in the change set, waivers are reported in
  `waivers_deferred` and not applied. Policy/baseline changes from the change set are
  never used for the current evaluation (source-commit authority).
- The block report records `policy_source`, `baseline_source`, `base_commit`,
  `artifacts_dir`, and `artifacts_manifest_sha256`.

## Consequences / still deferred
- This closes same-change policy/baseline/evidence self-suppression for the evaluated
  run and makes committed PR changes evaluable; it does not yet pin the gate
  implementation to the base revision, nor does it provide an automatic hook/CI call
  site (a helper script is provided).
- `changed-lines` line-level attribution, blocking `scope_mismatch`/undeclared-source
  checks, E2E/contract release gates, and Sprint Flow `test_type` integration remain
  incremental work under reopened issue #1182.
- CODEOWNERS entries document ownership for policy, baseline, evidence, gate code and
  this script; branch protection still needs to be enabled in repository settings.
