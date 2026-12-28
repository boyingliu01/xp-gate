#!/usr/bin/env bash

# #944: has_project_lang lives in lib/project-lang.sh. Loaded here as well as
# in the driver so a standalone entry run does not depend on whichever gate
# happened to define it first.
_xp_pl="${BASH_SOURCE[0]%/*}/../lib/project-lang.sh"
if [ -f "$_xp_pl" ]; then . "$_xp_pl"; fi
unset _xp_pl

# ARCH-15 (#1093): discover the PowerShell architecture checker. Convention:
# tools/Test-PowerShellArchitecture.ps1, or `powershell.checker` in architecture.yaml.
# Echoes the checker path, or nothing when absent. Extracted for direct testing.
# shellcheck disable=SC2329
_gate6_powershell_arch_checker() {
  local cfg=""
  if [ -f "architecture.yaml" ]; then
    # #1093 review: `checker:` must be scoped to the `powershell:` section, not
    # the first checker anywhere in the file. Track the current top-level
    # section by indentation; accept `checker:` only while inside powershell:.
    cfg=$(awk '
      /^[[:space:]]*$/ { next }
      /^[^[:space:]]/ {
        # top-level key: is it the powershell section?
        section = ($0 ~ /^powershell:[[:space:]]*$/) ? 1 : 0
        next
      }
      section && $1 == "checker:" {
        v = $0
        sub(/^[[:space:]]*checker:[[:space:]]*/, "", v)
        # strip optional surrounding quotes
        gsub(/^["'"'"']|["'"'"']$/, "", v)
        print v
        exit
      }
    ' architecture.yaml 2>/dev/null)
  fi
  if [ -n "$cfg" ] && [ -f "$cfg" ]; then
    printf '%s' "$cfg"
    return 0
  fi
  if [ -f "tools/Test-PowerShellArchitecture.ps1" ]; then
    printf '%s' "tools/Test-PowerShellArchitecture.ps1"
    return 0
  fi
  return 0
}

# #1189: Rust architecture via archunit tests (tests/architecture.rs) or an
# architecture.yaml `rust.checker` command/file. Detection is a helper so the
# verdict logic can be tested with a stub cargo below.
# shellcheck disable=SC2329
_gate6_rust_arch_checker() {
  local cfg=""
  if [ -f "architecture.yaml" ]; then
    cfg=$(awk '
      /^[[:space:]]*$/ { next }
      /^[^[:space:]]/ {
        section = ($0 ~ /^rust:[[:space:]]*$/) ? 1 : 0
        next
      }
      section && $1 == "checker:" {
        v = $0
        sub(/^[[:space:]]*checker:[[:space:]]*/, "", v)
        gsub(/^["'"'"']|["'"'"']$/, "", v)
        print v
        exit
      }
    ' architecture.yaml 2>/dev/null)
  fi
  printf '%s' "$cfg"
}

# #1189: the Rust packages that carry an archunit architecture test.
# Prints package directories (`.` for the repo root), space-separated.
# shellcheck disable=SC2329
_gate6_rust_arch_packages() {
  local _p _out=""
  while IFS= read -r _p; do
    [ -n "$_p" ] || continue
    [ -f "$_p/Cargo.toml" ] || continue
    _out="${_out} ${_p}"
  done <<RUSTARCHPKGS
$(find . -path ./node_modules -prune -o -path ./target -prune -o \
    -path '*/node_modules' -prune -o -path '*/target' -prune -o \
    -type f -path '*/tests/architecture.rs' -print 2>/dev/null \
  | sed 's|^\./||; s|^tests/architecture.rs$|.|; s|/tests/architecture.rs$||')
RUSTARCHPKGS
  printf '%s' "$_out"
}

# #1189: resolve cargo like the Rust adapter does: explicit override, PATH, then
# the rustup location a non-login hook shell does not see.
# shellcheck disable=SC2329
_gate6_rust_cargo() {
  if [ -n "${XP_GATE_CARGO_BIN:-}" ]; then
    printf '%s' "$XP_GATE_CARGO_BIN"
    return 0
  fi
  if command -v cargo >/dev/null 2>&1; then
    printf '%s' "cargo"
    return 0
  fi
  local _cand
  for _cand in "${HOME:-/nonexistent}/.cargo/bin/cargo" "${HOME:-/nonexistent}/.cargo/bin/cargo.exe"; do
    if [ -x "$_cand" ]; then
      printf '%s' "$_cand"
      return 0
    fi
  done
  return 0
}

# #1189: run the Rust architecture check and set GATE6_RUST_VERDICT/REASON.
# PASS/FAIL/SKIP mirror the Kotlin helper's contract: a missing architecture
# setup is SKIP with architecture_not_configured; a missing cargo after the
# project opted in is FAIL (fail-closed, matching the Rust adapter).
# shellcheck disable=SC2329
_gate6_rust_arch_check() {
  GATE6_RUST_VERDICT="SKIP"
  GATE6_RUST_REASON="architecture_not_configured"
  local checker pkg pkg_list cargo_bin out rc
  checker=$(_gate6_rust_arch_checker)
  if [ -n "$checker" ]; then
    echo "     Running Rust architecture checker: $checker"
    if [ -f "$checker" ]; then
      out=$(bash "$checker" 2>&1)
    else
      out=$(bash -c "$checker" 2>&1)
    fi
    rc=$?
    printf '%s\n' "$out" | tail -20
    if [ "$rc" -ne 0 ]; then
      echo ""
      echo "     ❌ BLOCKED - Rust architecture check failed (exit $rc)"
      GATE6_RUST_VERDICT="FAIL"
      GATE6_RUST_REASON="architecture_tests_failed"
      return 0
    fi
    echo "     ✅ Rust architecture validation completed."
    GATE6_RUST_VERDICT="PASS"
    return 0
  fi

  pkg_list=$(_gate6_rust_arch_packages)
  if [ -z "$pkg_list" ]; then
    echo "     ℹ️  Rust architecture is NOT CONFIGURED — no tests/architecture.rs and no architecture.yaml rust.checker"
    echo "     ⏭️  SKIPPED - Rust architecture validation (NOT CONFIGURED)"
    return 0
  fi

  cargo_bin=$(_gate6_rust_cargo)
  if [ -z "$cargo_bin" ] || { [ "$cargo_bin" != "cargo" ] && [ ! -x "$cargo_bin" ]; }; then
    echo "     ❌ BLOCKED - cargo not found; Rust architecture tests cannot run (fail-closed)"
    echo "     Install the Rust toolchain (https://rustup.rs)."
    GATE6_RUST_VERDICT="FAIL"
    GATE6_RUST_REASON="rust_cargo_missing"
    return 0
  fi

  for pkg in $pkg_list; do
    echo "     Running Rust architecture tests (cargo test --test architecture) in $pkg..."
    out=$(cd "$pkg" && "$cargo_bin" test --test architecture 2>&1)
    rc=$?
    printf '%s\n' "$out" | tail -20
    if [ "$rc" -ne 0 ]; then
      echo ""
      echo "     ❌ BLOCKED - Rust architecture test(s) failed (exit $rc)"
      echo "     Fix the layering violation(s) above before committing."
      GATE6_RUST_VERDICT="FAIL"
      GATE6_RUST_REASON="architecture_tests_failed"
      return 0
    fi
  done
  echo "     ✅ Rust architecture validation completed."
  GATE6_RUST_VERDICT="PASS"
}

# ARCH-15 (#700): whether this Kotlin project declares Konsist in a build file.
# Consulted by the Kotlin arm; extracted so the detection is directly testable.
# shellcheck disable=SC2329
_gate6_kotlin_konsist_declared() {
  local cfg
  for cfg in build.gradle.kts build.gradle pom.xml; do
    [ -f "$cfg" ] || continue
    if grep -qiE 'konsist|com\.lemonappdev' "$cfg" 2>/dev/null; then
      return 0
    fi
  done
  return 1 # no Konsist declaration
}

# ARCH-15 (#700): run Konsist architecture tests for a Kotlin project.
# Sets GATE6_KOTLIN_VERDICT (PASS/FAIL/SKIP) and GATE6_KOTLIN_REASON, and prints
# the human-readable lines. Extracted from the case arm so the verdict logic is
# directly testable with stubbed build runners.
# shellcheck disable=SC2329
_gate6_kotlin_konsist_check() {
  GATE6_KOTLIN_VERDICT="SKIP"
  GATE6_KOTLIN_REASON=""
  if ! _gate6_kotlin_konsist_declared; then
    GATE6_KOTLIN_REASON="architecture_not_configured"
    echo "     ⏭️  SKIPPED - Architecture validation (Konsist not declared for kotlin)"
    GATE_6_DETAIL="architecture_skipped: Konsist not declared for kotlin"
    return 0
  fi
  local _ktest
  local _konsist_test_hit=0
  while IFS= read -r _ktest; do
    [ -n "$_ktest" ] || continue
    _konsist_test_hit=1
    break
  done <<KONSLISTTESTS
$(find . -path ./build -prune -o -path ./target -prune -o -name '*Architecture*Test.kt' -type f -print 2>/dev/null)
KONSLISTTESTS
  if [ "$_konsist_test_hit" -eq 0 ]; then
    GATE6_KOTLIN_REASON="architecture_not_configured"
    echo "     ⏭️  SKIPPED - Konsist declared but no *Architecture*Test.kt found"
    return 0
  fi
  echo "     Running Kotlin architecture tests (Konsist)..."
  local _konsist_rc=0
  local _konsist_ran=0
  if [ -x "./gradlew" ]; then
    _konsist_ran=1
    ./gradlew test --tests '*Architecture*' 2>&1 | tail -20
    _konsist_rc="${PIPESTATUS[0]}"
  elif command -v gradle >/dev/null 2>&1; then
    _konsist_ran=1
    gradle test --tests '*Architecture*' 2>&1 | tail -20
    _konsist_rc="${PIPESTATUS[0]}"
  # #700: a pom.xml alone does NOT prove a runner exists. Require an executable
  # mvnw or a resolvable mvn, otherwise `mvn` exits 127 and a missing toolchain
  # would be reported as a failed test (FAIL) instead of an honest SKIP.
  elif [ -x "./mvnw" ] || command -v mvn >/dev/null 2>&1; then
    _konsist_ran=1
    local _kmvn="mvn"
    [ -x "./mvnw" ] && _kmvn="./mvnw"
    "$_kmvn" -q test -Dtest='*Architecture*' 2>&1 | tail -20
    _konsist_rc="${PIPESTATUS[0]}"
  fi
  if [ "$_konsist_ran" -eq 0 ]; then
    GATE6_KOTLIN_REASON="architecture_tool_missing"
    echo "     ⚠️  Konsist declared but no build runner (gradlew/gradle/mvn) available"
    return 0
  fi
  if [ "$_konsist_rc" -ne 0 ]; then
    GATE6_KOTLIN_VERDICT="FAIL"
    GATE6_KOTLIN_REASON="architecture_tests_failed"
    echo "❌ BLOCKED - Kotlin architecture (Konsist) test(s) failed (exit $_konsist_rc)"
    return 0
  fi
  GATE6_KOTLIN_VERDICT="PASS"
  echo "     ✅ Kotlin architecture validation completed (Konsist)."
}

# ARCH-06 (#693): compute the ArchUnit 33-rule coverage matrix from the project's
# test sources. The coverage module is the single source of truth and returns a
# four-state verdict (PASS/DEBT/SKIP/FAIL) aligned with gate-coverage (#636).
# Sets GATE_6_COV_STATUS / GATE_6_COV_REASON / GATE_6_ARCH_COVERAGE_JSON globals.
# shellcheck disable=SC2329
_gate6_arch_coverage() {
  GATE_6_COV_STATUS=""
  GATE_6_COV_REASON=""
  GATE_6_ARCH_COVERAGE_JSON=""
  local _mod="${XP_GATE_ARCH_COVERAGE_MODULE:-}"
  if [ -z "$_mod" ]; then
    _mod="${BASH_SOURCE[0]%/*}/../../src/npm-package/lib/arch-coverage.js"
    [ -f "$_mod" ] || _mod="${BASH_SOURCE[0]%/*}/../../lib/arch-coverage.js"
  fi
  [ -f "$_mod" ] || {
    # FC-02: no coverage module means coverage was NOT measured — fail closed.
    GATE_6_COV_STATUS="SKIP"
    GATE_6_COV_REASON="architecture_coverage_unavailable"
    return 0
  }
  local _json
  _json=$(node -e '
    const { computeArchCoverage, toJson } = require(process.argv[1]);
    process.stdout.write(JSON.stringify(toJson(computeArchCoverage(process.argv[2]))));
  ' "$_mod" "." 2>/dev/null) || {
    GATE_6_COV_STATUS="SKIP"
    GATE_6_COV_REASON="architecture_coverage_unavailable"
    return 0
  }
  [ -n "$_json" ] || {
    GATE_6_COV_STATUS="SKIP"
    GATE_6_COV_REASON="architecture_coverage_unavailable"
    return 0
  }
  GATE_6_ARCH_COVERAGE_JSON="$_json"
  printf '%s' "$_json" | node -e '
    const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
    console.log("     java architecture rules: " + d.covered + "/" + d.total + " covered (error " + d.errorCovered + "/" + d.errorTotal + ")");
    if ((d.missing || []).length) console.log("       missing: " + d.missing.join(" "));
    if ((d.errorMissing || []).length) console.log("       uncovered ERROR: " + d.errorMissing.join(" "));
    if (d.status === "DEBT") console.log("       exemption: .architecture-skip present");
    if (!d.hasTests) console.log("       no ArchUnit tests found (SKIP — not a pass)");
  ' 2>/dev/null || true
  GATE_6_COV_STATUS=$(printf '%s' "$_json" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).status)' 2>/dev/null)
  GATE_6_COV_REASON=$(printf '%s' "$_json" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).reason || "")' 2>/dev/null)
  # FC-05: validate the parsed status; anything other than the four known
  # states is a computation failure and must not read as a clean pass.
  case "${GATE_6_COV_STATUS:-}" in
    PASS|DEBT|SKIP|FAIL) ;;
    *)
      GATE_6_COV_STATUS="SKIP"
      GATE_6_COV_REASON="architecture_coverage_unavailable"
      ;;
  esac
}
# ============================================================================
# gate-6 entry — extracted from pre-commit by scripts/extract-gates.cjs
#
# WHY THIS FILE EXISTS (#798)
#   The gate order used to BE the physical order of blocks in a 6341-line
#   hook, so changing the order meant moving thousands of lines. An attempt at
#   that also moved the hook epilogue, after which every gate past Gate 13
#   silently stopped running while `bash -n`, a line count and five ordering
#   tests all passed. Gate 5a stopped blocking and only a behavioural test
#   noticed. With one file per gate, order is a list of names in
#   pre-commit's GATE_ORDER and cannot detach a body from its position.
#
# THE BODY BELOW IS A BYTE-EXACT SLICE of the original block. It is wrapped
# in a function so the gate keeps its own variable scope, and is called from
# pre-commit at the point the driver reaches it. Edit the gate here from now
# on - there is no copy left in the hook.
# ============================================================================

# ============================================================================
# GATE 6: Architecture & Tech Debt (Combines Old Gate 8 - Boy Scout and Gate 9 - Architecture)
# ============================================================================
# Gate body. `return` is used instead of `exit` so the driver decides to
# stop: see scripts/wrap-gate-entries.cjs for why the two are equivalent
# here, and why sub-shell exits are deliberately left as `exit`.
# Locate gate-6-layers.sh, falling through per FILE rather than per directory.
#
# WHY THIS IS NOT A TWO-BRANCH if (#819)
#   The old lookup tried `$GATE_DIR/gate-6-layers.sh` and then the repo root, and
#   stopped. `GATE_DIR` is resolved PROJECT-FIRST on purpose (a vendored copy must
#   be able to win), but "this directory exists" does not mean "this one file is in
#   it". A consumer repo that vendors a handful of gate scripts -- but not the layer
#   checker -- made GATE_DIR point at that partial directory, and a complete global
#   install was then invisible: the gate printed
#
#       WARN:LAYER_CHECKER_MISSING ... layer boundaries NOT checked
#
#   with `architecture.yaml` sitting in the repo root declaring layers.
#
#   Each candidate is probed for THAT FILE, so a directory can win the gate suite
#   and still lose this one file. Order: the project/vendored dir, the global
#   adapter dir (or the installed package's own copy), then the repo root, then
#   the hook's own directory -- the same tier order `hook-module-resolution.js`
#   publishes for every other module.
#
# @returns the path on stdout, or nothing when no tier carries it.
_g6_find_layer_checker() {
  local _repo_root _hook_dir _cand
  _repo_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  _hook_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
  for _cand in \
    "${GATE_DIR:-}/gate-6-layers.sh" \
    "${ADAPTER_DIR:-}/gate-6-layers.sh" \
    "${GLOBAL_ADAPTER_DIR:-}/gate-6-layers.sh" \
    "${_repo_root:+$_repo_root/githooks/gate-6-layers.sh}" \
    "${_hook_dir:+$_hook_dir/gate-6-layers.sh}" \
    "${_hook_dir:+$_hook_dir/../gate-6-layers.sh}"; do
    [ -n "$_cand" ] || continue
    if [ -f "$_cand" ]; then
      printf '%s' "$_cand"
      return 0
    fi
  done
  return 0
}

# Did this project DECLARE a layer config?
#
# The same test `gate-6-layers.sh` uses to decide "nothing to check": the file at
# $XP_GATE_LAYER_CONFIG (default architecture.yaml) exists. Both sides must read
# the same knob, or the gate and the checker can disagree about whether layers
# were promised -- and the disagreement is exactly what #819 reported (the gate
# said "not configured" about a repo that had architecture.yaml).
#
# Existence is the right threshold here, not parseability: an UNPARSEABLE config
# is already exit 2 -> BLOCK from the checker, and that path is only reachable
# when the checker exists.
#
# @returns 0 when a layer config is declared
_g6_layers_declared() {
  local _cfg="${XP_GATE_LAYER_CONFIG:-architecture.yaml}"
  # Relative paths are resolved against the project, not the hook's CWD.
  case "$_cfg" in
    /*) [ -f "$_cfg" ] ;;
    *) [ -f "${PROJECT_ROOT:-.}/$_cfg" ] ;;
  esac
}

gate_6_run() {
# #852: reset the layer verdict channel. These are plain globals, not `local`,
# so a second invocation in the same shell inherits the first one's values --
# and the reason extraction below is a default (`${VAR:-...}`), which keeps a
# stale value instead of reading the fresh checker output. Every BATS case that
# reuses a fixture and any retry in the hook itself would report the previous
# run's reason. Clearing at entry makes each call's verdict its own.
GATE_6_LAYER_STATUS=""
GATE_6_LAYER_REASON=""
GATE_6_LAYER_CRASHED=0
GATE_6_LAYERS_WARNED=0
# Shared verdict rules: strongest verdict wins, details append.
_GATE_STATUS_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")/../lib" && pwd)/gate-status.sh"
if [ -r "$_GATE_STATUS_LIB" ]; then
  # shellcheck source=/dev/null
  . "$_GATE_STATUS_LIB"
fi
unset _GATE_STATUS_LIB

if ! gate_enabled 6; then
  # Recorded, not merely printed: this arm set the status and returned with no
  # journal line, so wherever XP_GATE_ONLY_GATE selects a subset, "deselected on
  # purpose" and "not part of this chain" were identical to every audit consumer.
  # The stamp is taken in the arm itself so the normal path's measured duration is
  # untouched -- a deselected gate genuinely does no work.
  echo "⏭️  SKIPPED - Gate 6: Architecture & tech debt (not selected by XP_GATE_ONLY_GATE)"
  GATE_6_STATUS="SKIP"
  GATE_6_DETAIL="not_selected"
  # GATE_6_DETAIL used to be assigned here and then dropped: record_gate_audit
  # was called with five arguments, so the reason never reached the journal and
  # the variable read as dead (shellcheck SC2034). Passing it is the fix; deleting
  # the assignment would have kept the audit line reasonless.
  record_gate_audit "gate-6" "architecture-boy-scout" "$GATE_6_STATUS" "0" "$(gate_start_ms)" "$GATE_6_DETAIL"
  return 0
fi

 2>&1 echo ""
 2>&1 echo "→ Gate 6: Architecture & tech debt..."
GATE_6_START=$(gate_start_ms)

# First Part: Architecture Validation (previously Gate 9)
# shellcheck disable=SC2153  # PROJECT_LANG is set by gate-0-entry.sh and reaches
# this file through the driver; shellcheck analyses one file at a time, so the
# note is a false positive. The variable is required.
# #974: a docs-only COMMIT must short-circuit here too, not only a docs-only
# PROJECT. Gate 2 already did this; Gate 6 did not, so a commit touching four .md
# files in a project whose package.json carries tsx/esbuild still reached the
# archlint branch -- which reported "archlint not installed" and RETURNED 1, stopping
# the chain there and leaving every gate after it unreached.
#
# DOCS_ONLY_COMMIT is computed once by Gate 0 from the change set (REQ-F2), which is
# exactly the "is there anything here to check?" question that must be answered
# before "is the tool installed?".
if [ "$PROJECT_LANG" = "documentation-only" ] || [ "${DOCS_ONLY_COMMIT:-false}" = true ]; then
  echo "     ✅ Skipped (documentation-only ${DOCS_ONLY_COMMIT:+commit})."
  GATE_6_STATUS="SKIP"
  GATE_6_DETAIL="docs_only_change"
  record_gate_audit "gate-6" "architecture-boy-scout" "$GATE_6_STATUS" "0" "$(gate_start_ms)" "$GATE_6_DETAIL"

elif { has_project_lang "powershell" 2>/dev/null || [ "$PROJECT_LANG" = "powershell" ]; } \
     && ! has_project_lang "typescript" 2>/dev/null \
     && ! has_project_lang "python" 2>/dev/null \
     && ! has_project_lang "go" 2>/dev/null \
     && ! has_project_lang "java" 2>/dev/null \
     && ! has_project_lang "kotlin" 2>/dev/null \
     && ! has_project_lang "csharp" 2>/dev/null; then
  echo "     ℹ️  No PowerShell architecture tooling available"
     echo "     ⏭️  SKIPPED - Architecture validation (no tool for PowerShell)"
  GATE_6_DETAIL="architecture_skipped: no PowerShell architecture tooling"

else
  run_archlint() (
    cd "$PROJECT_ROOT" || exit 1
    if [ "$ARCHLINT_KIND" = "npx" ]; then
      npx @archlinter/cli "$@"
    elif [ "${ARCHLINT_NODE:-0}" = "1" ]; then
      node "$ARCHLINT_BIN" "$@"
    else
      "$ARCHLINT_BIN" "$@"
    fi
  )

  # ---------------------------------------------------------------------------
  # Which tree does the verdict describe? The COMMIT, not the directory.
  #
  # `archlint diff <baseline>` makes its CURRENT argument default to "analyze the
  # current working tree", so the pass/fail verdict included every uncommitted
  # file in the checkout -- including files belonging to other work in progress.
  # Measured 2026-11-11 in this repo: a worktree carrying 7 unstaged files put 217
  # regressions / 122 files into the verdict, none of which the commit under
  # review had touched. Two things then went wrong at once:
  #
  #   1. the block was attributed to the wrong author (a commit is blocked by
  #      someone else's editor buffer), and
  #   2. the block message advised `archlint snapshot -o .architecture-baseline.json`
  #      -- correct for a genuine regression, but here it froze ANOTHER PERSON'S
  #      UNCOMMITTED WORK into the baseline as the accepted norm. Following the
  #      tool's own advice made the repo worse.
  #
  # A commit contains the index, so the index is the correct input. `git
  # write-tree` + `git commit-tree` cheaply produce a commit object holding
  # exactly the staged content; archlint accepts a git ref and analyzes a
  # temporary worktree of it. The object is unreachable (no ref, no reflog entry)
  # and is reclaimed by gc -- it never appears in the history being committed.
  #
  # Failure handling is deliberate: if the snapshot cannot be built, the gate
  # falls back to the old worktree scan and SAYS SO, rather than skipping. A
  # check that quietly stops checking is the #554/#562 lie; a wider-than-intended
  # scope at least still checks something.
  # ---------------------------------------------------------------------------
  GATE_6_STAGED_SNAPSHOT=""

  _gate6_snapshot() {
    local _tree _commit
    _tree=$(git -C "$PROJECT_ROOT" write-tree 2>/dev/null) || return 1
    [ -n "$_tree" ] || return 1
    # No parent: the content is all archlint reads, and a parentless commit
    # cannot be confused with a real one if the object ever surfaces.
    _commit=$(git -C "$PROJECT_ROOT" commit-tree "$_tree" -m "xp-gate: staged snapshot for Gate 6" 2>/dev/null) || return 1
    [ -n "$_commit" ] || return 1
    GATE_6_STAGED_SNAPSHOT="$_commit"
    return 0
  }

  # Check if architecture config exists (use $PROJECT_ROOT — hook may have cd'd to a subdir via ARCH-03)
  if [ -f "$PROJECT_ROOT/architecture.yaml" ] || [ -f "$PROJECT_ROOT/.architecturerc" ] || [ -f "$PROJECT_ROOT/.archlint.yaml" ]; then
    # #686: an `architecture.yaml` is NOT evidence that layer boundaries are
    # checked. Gate 6 only ever tested for the file's existence; archlint is
    # invoked without --config, and even with a config it cannot enforce layers:
    # @archlinter/cli 0.16.0 lists a `layer_violation` detector but produces no
    # results for it under any configuration (-A, -d layer_violation, enabled:
    # true, globs, exact paths — all exit 0 with zero layer findings). See
    # docs/plans/2026-11-02-arch-01-gate6-layers-not-enforced-design.md §2.2.
    #
    # So a repo that declares layers gets a generic-smell check and a green
    # verdict, which reads as "layers are clean". It is not: nothing looked.
    # This block records that fact as a per-language reason so the quality
    # report cannot score the dimension as covered, and emits a marker the
    # terminal output can be asserted against.
    #
    # Deliberately NOT a capability probe: archlint silently tolerates unknown
    # config keys, so "it did not complain" is a tautological guard — it would
    # return "supported" no matter what. File presence is the only honest input.
    GATE_6_LAYERS_UNCHECKED=0
    if [ -f "$PROJECT_ROOT/architecture.yaml" ] || [ -f "$PROJECT_ROOT/.architecturerc" ]; then
      # The declaration is now read by a checker of our own, so the warning
      # below is no longer "nothing looked at this" — it is "archlint did not".
      # The verdict on layer boundaries comes from gate-6-layers.sh; this flag
      # only records that archlint's generic-smell pass measured no layers.
      GATE_6_LAYERS_UNCHECKED=1
    fi

    # Layer-boundary enforcement (#686 / #691 / #728).
    # This runs in addition to archlint, not instead of it: archlint checks
    # generic smells (cycles, god modules, dead code) and its layer_violation
    # detector is a measured no-op, so the dependency direction has to be
    # checked directly. The checker always builds the whole-repo import graph —
    # a layer violation is an edge between two directories, so an incremental
    # per-directory scan structurally cannot see one.
    LAYER_CHECKER="$(_g6_find_layer_checker)"
    if [ -n "$LAYER_CHECKER" ]; then
      LAYER_OUT=$(cd "$PROJECT_ROOT" && bash "$LAYER_CHECKER" 2>&1)
      LAYER_RC=$?
      printf '%s\n' "$LAYER_OUT" | sed 's/^/  /'
      case "$LAYER_RC" in
        0)
          GATE_6_LAYER_STATUS="PASS"
          ;;
        1)
          GATE_6_LAYER_STATUS="FAIL"
          GATE_6_STATUS="FAIL"
          ;;
        2)
          # Config present but unusable: fail closed. Reporting PASS here is the
          # exact defect #686 documented, one level deeper.
          GATE_6_LAYER_STATUS="BLOCK"
          GATE_6_STATUS="FAIL"
          ;;
        3)
          # WARN (no layer config, or only baselined violations).
          GATE_6_LAYER_STATUS="WARN"
          ;;
        *)
          # Any other exit means the checker itself did not complete: 126/127
          # (not executable / not found), 137 (killed), or a bash error. Mapping
          # those to WARN would let a crashed checker pass as "not checked",
          # which is #686's defect one level deeper — the gate would look like it
          # covered layers while nothing ran. Fail closed.
          GATE_6_LAYER_STATUS="BLOCK"
          GATE_6_STATUS="FAIL"
          GATE_6_LAYER_REASON="layer_checker_crashed_rc_${LAYER_RC}"
          GATE_6_LAYER_CRASHED=1
          ;;
      esac
      # #852: capture the checker's OWN reason before falling back. The
      # `${VAR:-...}` form below is a default, not an assignment -- it keeps
      # whatever value the variable already held. gate_6_run() is a function and
      # these are not `local`, so on the SECOND call in one shell (every BATS
      # case that reuses the fixture, and the hook itself after any retry) the
      # reason from the previous run won, and a fresh BLOCK was reported under
      # the old reason. Clearing it first makes each call's reason its own.
      _g6_reason_from_out=$(printf '%s\n' "$LAYER_OUT" | sed -n 's/^ *reason: *//p' | head -1)
      if [ -n "$_g6_reason_from_out" ]; then
        GATE_6_LAYER_REASON="$_g6_reason_from_out"
      fi
      unset _g6_reason_from_out
    else
      # The checker is missing. Whether that is a WARN or a BLOCK depends on ONE
      # question: did the project DECLARE a layer config?
      #
      #   declared   the repo promised layers it must uphold, and nothing can
      #              measure them -> fail closed. Reporting SKIP here scored an
      #              unmeasured dimension as a measured one, and the reason string
      #              ("architecture_not_configured") was factually wrong about a
      #              repo that had an architecture.yaml (#819).
      #   not        nothing to check, so blocking every project that never
      #              configured layers would make the gate unusable -- the
      #              opposite error, and the one that teaches people to skip it.
      if _g6_layers_declared; then
        GATE_6_LAYER_STATUS="BLOCK"
        GATE_6_STATUS="FAIL"
        GATE_6_LAYER_REASON="layer_checker_missing_config_declared"
        echo "     ❌ [BLOCK:LAYER_CHECKER_MISSING] layer config declared, but gate-6-layers.sh was not found."
        echo "        Layers were NOT checked. A declared architecture has to be measured or refused."
      else
        GATE_6_LAYER_STATUS="WARN"
        GATE_6_LAYER_REASON="layer_checker_missing"
        echo "     ⚠️  [WARN:LAYER_CHECKER_MISSING] gate-6-layers.sh not found — layer boundaries NOT checked."
      fi
    fi
    # GATE_6_LAYER_STATUS is the layer dimension's own verdict, and until now
    # nothing read it. `grep -c GATE_6_LAYER_STATUS` found 6 assignments and 0
    # reads anywhere in the repository -- shellcheck SC2034 was reporting a real
    # defect, not a false positive, which is the more interesting half of this
    # find.
    #
    # Consequence: the FAIL and BLOCK cases set GATE_6_STATUS themselves, but the
    # WARN case ("the layer checker is missing, so layer boundaries are NOT
    # checked") set only this variable. It printed a warning line and the gate
    # could still finish PASS -- an unmeasured dimension scored as a measured one.
    #
    # The flag is consumed at the FINAL verdict (~line 634), not here: an earlier
    # attempt assigned GATE_6_STATUS at this point and was silently overwritten by
    # the `GATE_6_STATUS="PASS"` upgrade further down. Order matters, and reading
    # only the local block would not have shown it.
    if [ "$GATE_6_LAYER_STATUS" = "WARN" ]; then
      GATE_6_LAYERS_WARNED=1
    fi
    if [ "${GATE_6_LAYER_CRASHED:-0}" = "1" ]; then
      echo "     ❌ [BLOCK:LAYER_CHECKER_CRASHED] gate-6-layers.sh exited $LAYER_RC without a verdict."
      echo "        A checker that did not finish has not checked anything — fail closed."
    fi
    # #537: per-language reason bookkeeping. Gate 3/4 are single-language gates
    # and get away with one scalar reason; Gate 6 loops, so a scalar would lose
    # information ("TS passed, PS has no detector" cannot be one string).
    # Bash 4 associative array, with a scalar aggregate for the legacy field.
    GATE_6_REASON=""
    GATE_6_LANG_REASONS=""
    if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
      declare -A GATE_6_REASON_BY_LANG=()
    fi
    # Different architecture tools per language
    for CURRENT_LANG in $PROJECT_LANGS; do
    case "$CURRENT_LANG" in
      "typescript")
        # Prefer node on the package's own entry over the .bin shim: the shim's
        # exec bit and extension vary by platform and package manager (npm writes
        # archlint, archlint.cmd and archlint.ps1 on Windows), so `-x .bin/...`
        # is true here while the no-extension shim is what Git Bash would run.
        # `node <entry>` sidesteps all of that and also avoids npx's ~1.6 s
        # package resolution (measured: 1909 ms via npx vs 319 ms direct).
        if [ -f "$PROJECT_ROOT/node_modules/@archlinter/cli/bin/archlint.js" ] && command -v node >/dev/null 2>&1; then
          ARCHLINT_KIND="binary"
          ARCHLINT_BIN="$PROJECT_ROOT/node_modules/@archlinter/cli/bin/archlint.js"
          ARCHLINT_NODE=1
        elif [ -x "$PROJECT_ROOT/node_modules/.bin/archlint" ]; then
          ARCHLINT_KIND="binary"
          ARCHLINT_BIN="$PROJECT_ROOT/node_modules/.bin/archlint"
        elif command -v archlint >/dev/null 2>&1; then
          ARCHLINT_KIND="binary"
          ARCHLINT_BIN="$(command -v archlint)"
        elif probe_archlint_available "$PROJECT_ROOT"; then
          # The three branches above are what this helper checks locally; it only
          # reaches for npx when the probe is explicitly enabled
          # (XP_GATE_NPX_PROBE=1). The old form always did, so on a machine with
          # no archlint it downloaded the package, answered --version, and ran a
          # tool the project never depended on -- see
          # docs/incidents/2026-11-09-command-could-not-run-*.
          ARCHLINT_KIND="npx"
        else
          echo "     ❌ BLOCKED - archlint not installed"
          echo "     Install with: npm install --save-dev @archlinter/cli"
          GATE_6_STATUS="FAIL"
          return 1
        fi
         echo "     Running archlint for TypeScript..."
          # #640: archlint costs ~8s and scans the whole tree, but an architecture
          # violation cannot be introduced by a commit that touches no source file.
          # Gating on "did any source change" removes the single largest fixed cost
          # from docs/config-only commits without weakening the check at all.
          if ! printf '%s\n' "${XP_STAGED_ACM:-}" | grep -qE '\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|kts|rs|cpp|cc|cxx|c|h|hpp|swift|dart|cs|csx|fs|vb)$'; then
            echo "     ⏭️  SKIPPED - Architecture validation (no source files changed)"
            GATE_6_DETAIL="architecture_skipped: no source files changed"
            # Why this arm matters most: it is the one a docs/config commit
            # actually takes. Measured 2026-11-23 -- three consecutive commits to
            # THIS repo (touching .md/.sh/.cjs but never a .ts source) each spent
            # 5.5 s here and wrote a gate-6 SKIP row with NO detail, making it the
            # most expensive silent SKIP in a typical commit. The boy-scout arms
            # fixed above are reached LATER than this one, so fixing those never
            # helped this repository's own commits at all.
            ARCHLINT_OUTPUT=""
            ARCHLINT_EXIT=0
          elif [ -f "$PROJECT_ROOT/.architecture-baseline.json" ]; then
            # Scope the verdict to the COMMIT under review (see _gate6_snapshot).
            if _gate6_snapshot; then
              echo "     🔍 Scope: staged content (commit snapshot $(printf '%s' "$GATE_6_STAGED_SNAPSHOT" | cut -c1-8))"
              ARCHLINT_OUTPUT=$(run_archlint diff .architecture-baseline.json "$GATE_6_STAGED_SNAPSHOT" --fail-on high 2>&1)
              ARCHLINT_EXIT=$?
              # #822: a snapshot that CANNOT BE ANALYSED is not a verdict.
              #
              # archlint analyzes a ref by creating a temporary worktree, and that
              # step fails on its own: measured 2026-11-16, mid-commit, with other
              # git processes holding the repo --
              #     error: Git command error: Failed to create worktree:
              #     fatal: Unable to create 'C:/Users/think/AppData/Local/Tem...'
              # The exit code is non-zero for that, so the verdict branch below
              # read it as "architecture violations detected" and printed advice to
              # re-snapshot the baseline -- i.e. the tool never ran, and the gate
              # blamed the author's code for it.
              #
              # Degrade to the worktree scan, exactly like a snapshot that could not
              # be BUILT, and say so. Falling through to "violations" would be a
              # false accusation; skipping silently would be a false pass.
              #
              # Matched on the MESSAGE, not on the exit code: measured 2026-11-16,
              # archlint exits **1** for "Cannot resolve '<sha>'" and for
              # "Failed to create worktree" alike, which is the same code it uses
              # for real violations. There is no exit-code channel to tell "the
              # analysis never ran" from "the analysis found problems", so the
              # error text is the only usable signal. The project's exit>=2
              # convention would be the right shape here, but archlint does not
              # honour it and this gate cannot change that.
              if printf '%s' "$ARCHLINT_OUTPUT" | grep -qE 'Failed to create worktree|Cannot resolve|Git command error'; then
                echo "     ⚠️  [WARN:SNAPSHOT_UNREADABLE] archlint could not materialise the snapshot worktree — retrying against the working tree."
                ARCHLINT_OUTPUT=$(run_archlint diff .architecture-baseline.json --fail-on high 2>&1)
                ARCHLINT_EXIT=$?
              fi
            else
              # Snapshot unavailable (e.g. no git, or a read-only index). Fall back
              # to the worktree scan rather than skipping: a wider scope still
              # checks something, whereas a silent skip checks nothing.
              echo "     ⚠️  [WARN:SCOPED_TO_WORKTREE] could not snapshot the index — the verdict below covers the working tree, including uncommitted files that are NOT part of this commit."
              ARCHLINT_OUTPUT=$(run_archlint diff .architecture-baseline.json --fail-on high 2>&1)
              ARCHLINT_EXIT=$?
            fi
          else
            ARCHLINT_OUTPUT=$(run_archlint scan . -f table --quiet 2>&1)
            ARCHLINT_EXIT=$?
          fi
         echo "$ARCHLINT_OUTPUT" | tail -30
         if [ "$ARCHLINT_EXIT" -ne 0 ]; then
           echo ""
           echo "❌ BLOCKED - Architecture violations detected"
             if [ -f "$PROJECT_ROOT/.architecture-baseline.json" ]; then
             echo "New architecture violations found (baseline ratchet mode)."
             echo "Fix the new violations above, or update the baseline with: npx @archlinter/cli snapshot -o .architecture-baseline.json"
           else
             echo "Fix the architecture violations above before committing."
             echo "Or generate a baseline for gradual adoption: npx @archlinter/cli snapshot -o .architecture-baseline.json"
           fi
           GATE_6_STATUS="FAIL"
           return 1
         fi
           if [ -f "$PROJECT_ROOT/.architecture-baseline.json" ]; then
           echo "     ✅ TypeScript architecture validation completed (baseline ratchet mode)."
         else
           echo "     ✅ TypeScript architecture validation completed (zero-tolerance mode). no baseline found."
         fi
         # #537: archlint actually ran here, so there is no skip reason. The
         # matrix reads an absent reason + PASS status as `covered`.
         ;;
      "python")
        # detect any import-linter carrier (incl. pyproject.toml [tool.importlinter])
        if [ -f "$PROJECT_ROOT/.import-linter.yml" ] || [ -f "$PROJECT_ROOT/import_linter_config.yml" ] || [ -f "$PROJECT_ROOT/.importlinter" ] || grep -q '^\[tool\.importlinter\]' "$PROJECT_ROOT/pyproject.toml" 2>/dev/null; then
          if require_tool "lint-imports" "Gate 6" "pip install import-linter"; then
            echo "     Running import-linter for Python..."
            # run at PROJECT_ROOT (hook may have cd'd); block on exit code
            LINT_IMPORTS_OUTPUT=$(cd "$PROJECT_ROOT" && lint-imports 2>&1)
            LINT_IMPORTS_EXIT=$?
            echo "$LINT_IMPORTS_OUTPUT" | head -30
            if [ "$LINT_IMPORTS_EXIT" -ne 0 ]; then
              echo ""
              echo "❌ BLOCKED - Python architecture contract violations (import-linter)"
              echo "Fix the broken contracts above before committing."
              GATE_6_STATUS="FAIL"
              return 1
            fi
            echo "     ✅ Python architecture validation completed."
          else
            echo "     ❌ BLOCKED - import-linter not installed"
            echo "     Install with: pip install import-linter"
            GATE_6_STATUS="FAIL"
            return 1
          fi
        else
          echo "     ℹ️  No import-linter config found (.import-linter.yml/.importlinter/[tool.importlinter]) - skipping"
          echo "     ⏭️  SKIPPED - Python architecture validation (no config)"
          # #537: no config means Python architecture was NOT measured. Without
          # this the matrix would call it `covered` simply because the branch
          # recorded nothing — the exact false-confidence the matrix prevents.
          if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
            GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_not_configured"
          fi
        fi
        ;;
      "go")
        if [ -f "arch-go.yaml" ] || [ -f "arch-go.yml" ]; then
          if require_tool "arch-go" "Gate 6" "go install github.com/arch-go/arch-go@latest"; then
            echo "     Running arch-go for Go..."
            # #630: #602 replaced the vacuous Java arm with a status-based verdict,
            # but the Go arm kept the identical fail-open shape: it piped arch-go
            # output into `head` and then printed "Go architecture validation
            # completed" unconditionally. A pipeline's status is `head`'s -- 0 for
            # ANY non-empty output -- so every arch-go result, contract violations
            # included, printed "completed" and the commit landed. A gate that
            # cannot fail is not a gate. Capture the checker's own status and
            # block on it, as the Python arm above and run_java_build_integrity do.
            arch-go check 2>&1 | head -20
            # The pipeline's own status is head's, so the checker's verdict has
            # to come from PIPESTATUS[0] (#630). This is the same reading #602
            # installed for Java via run_java_build_integrity.
            _go_arch_rc="${PIPESTATUS[0]}"
            if [ "$_go_arch_rc" -ne 0 ]; then
              echo ""
              echo "❌ BLOCKED - Go architecture contract violations (arch-go, exit $_go_arch_rc)"
              echo "Fix the layering violation(s) above before committing."
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_tests_failed"
              GATE_6_STATUS="FAIL"
              return 1
            fi
            echo "     ✅ Go architecture validation completed."
          else
            echo "     ❌ BLOCKED - arch-go not installed"
            echo "     Install with: go install github.com/arch-go/arch-go@latest"
            GATE_6_STATUS="FAIL"
            return 1
          fi
        else
          echo "     ℹ️  No arch-go.yaml found - skipping Go architecture"
          echo "     ⏭️  SKIPPED - Go architecture validation (no config)"
          # #537: same reasoning as the Python branch above.
          if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
            GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_not_configured"
          fi
        fi
        ;;
      "java")
        # #602: this branch used to be a guaranteed PASS no matter what happened.
        #   1) The test-dir probe hardcoded `src/test/java/architecture` at the
        #      repo root. A multi-module Maven repo (core/ + demo/) puts the arch
        #      tests under <module>/src/test/java/..., so the probe missed them
        #      and the gate took the SKIP path -- reporting architecture as
        #      "not configured" for a repo that HAS such tests.
        #   2) Even when it did run, `mvn ... | head -20` yields head's exit
        #      status (0) as the pipeline result, so the `||` fallback never
        #      fired and `echo "✅ ... completed"` printed unconditionally. A
        #      failing architecture test was reported as success. Verified:
        #      `false | head -20` exits 0; with `set -o pipefail` it exits 1.
        # Fix: discover the test source roots instead of guessing one path, and
        # judge the build by PIPESTATUS[0] (the pattern run_java_build_integrity
        # already uses), so the verdict comes from the build, not from `head`.
        _java_arch_roots=""
        if [ -f "pom.xml" ] || [ -x "./mvnw" ]; then
          # Any */src/test/java dir (module-relative root), including the repo
          # root itself, which find prints as ./src/test/java -> root ".".
          while IFS= read -r _root; do
            [ -n "$_root" ] && _java_arch_roots="${_java_arch_roots} ${_root}"
          done <<JAVAARCHROOTS
$(find . -path ./target -prune -o -type d -path '*/src/test/java' -print 2>/dev/null \
  | sed 's|^\./||; s|/src/test/java$||; s|^src/test/java$|.|')
JAVAARCHROOTS
        elif [ -f "build.gradle" ] || [ -f "build.gradle.kts" ]; then
          _java_arch_roots="."
        fi

        # Only the roots that actually contain an *Architecture* test count.
        _java_arch_hit=""
        for _r in $_java_arch_roots; do
          _probe_dir="$_r/src/test/java"
          [ "$_r" = "." ] && _probe_dir="src/test/java"
          if find "$_probe_dir" -name '*Architecture*' -type f 2>/dev/null | head -1 | grep -q .; then
            _java_arch_hit="${_java_arch_hit} ${_r}"
          fi
        done

        if [ -n "$_java_arch_hit" ]; then
          echo "     Running Java architecture tests (roots:$_java_arch_hit)..."
          _java_arch_rc=0
          if [ -f "pom.xml" ] || [ -x "./mvnw" ]; then
            _mvn_bin="mvn"
            [ -x "./mvnw" ] && _mvn_bin="./mvnw"
            # -pl <module> -am runs only the module that holds the tests (plus
            # what it needs); quoting the whole root list into one -Dtest works
            # for Surefire because it accepts comma-separated patterns.
            for _r in $_java_arch_hit; do
              if [ "$_r" = "." ]; then
                "$_mvn_bin" -q test -Dtest='*Architecture*' 2>&1 | tail -20
              else
                "$_mvn_bin" -q -pl "$_r" -am test -Dtest='*Architecture*' 2>&1 | tail -20
              fi
              _rc="${PIPESTATUS[0]}"
              [ "$_rc" -ne 0 ] && _java_arch_rc="$_rc"
            done
          elif [ -x "./gradlew" ]; then
            ./gradlew test --tests '*Architecture*' 2>&1 | tail -20
            _java_arch_rc="${PIPESTATUS[0]}"
          fi

          if [ "$_java_arch_rc" -ne 0 ]; then
            echo ""
            echo "❌ BLOCKED - Java architecture test(s) failed (exit $_java_arch_rc)"
            echo "Fix the layering violation(s) above before committing."
            GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_tests_failed"
            GATE_6_STATUS="FAIL"
            return 1
          fi
          echo "     ✅ Java architecture validation completed."
          # ARCH-06 (#693): measure the 33-rule coverage matrix. Uncovered ERROR
          # rules must not read as a clean pass.
          _gate6_arch_coverage
          case "${GATE_6_COV_STATUS:-}" in
            FAIL)
              echo "❌ BLOCKED - Java architecture rules incomplete (uncovered ERROR rules)"
              echo "   ${GATE_6_COV_REASON:-architecture_rules_uncovered}"
              if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
                GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE_6_COV_REASON:-architecture_rules_uncovered}"
              fi
              GATE_6_DETAIL="$GATE_6_ARCH_COVERAGE_JSON"
              GATE_6_STATUS="FAIL"
              return 1
              ;;
            DEBT)
              # .architecture-skip exemption: recorded as DEBT, never a silent pass.
              echo "     ⚠️  Architecture coverage incomplete — DEBT (.architecture-skip exemption)"
              if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
                GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE_6_COV_REASON:-architecture_skip_exemption}"
              fi
              GATE_6_DETAIL="$GATE_6_ARCH_COVERAGE_JSON"
              ;;
            SKIP)
              # FC-02: coverage could not be computed (module missing / node
              # failure). This must never read as a clean pass — record the
              # reason so Gate 6 stays non-PASS.
              echo "     ⚠️  Architecture coverage unavailable — not a clean pass"
              if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
                GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE_6_COV_REASON:-architecture_coverage_unavailable}"
              fi
              GATE_6_DETAIL="$GATE_6_ARCH_COVERAGE_JSON"
              ;;
            PASS)
              GATE_6_DETAIL="$GATE_6_ARCH_COVERAGE_JSON"
              ;;
            *)
              # FC-05: unknown status — fail closed, never a clean pass.
              echo "     ⚠️  Architecture coverage status unrecognized — not a clean pass"
              if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
                GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_coverage_unavailable"
              fi
              GATE_6_DETAIL="$GATE_6_ARCH_COVERAGE_JSON"
              ;;
          esac
        else
          echo "     ℹ️  No *Architecture* test sources found under */src/test/java - skipping"
          echo "     ⏭️  SKIPPED - Architecture validation (no tests)"
          # AC-5: no tests is NOT a pass — measure coverage (returns SKIP) so the
          # matrix and reason are recorded rather than silently green.
          _gate6_arch_coverage
          GATE_6_DETAIL="$GATE_6_ARCH_COVERAGE_JSON"
          # #537: no test files means Java architecture was NOT measured.
          if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
            GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE_6_COV_REASON:-architecture_not_configured}"
          fi
        fi
        ;;
      "csharp")
        # #717: C# had no arm at all, so it fell through to the `*)` default
        # below and was reported as "not configured for csharp" -- a language
        # the gate silently could not measure, with no way to configure it
        # either, because the config file was never looked for.
        #
        # Architecture for .NET is normally expressed as *tests* (NetArchTest,
        # ArchUnitNET, or a plain xUnit project asserting layering). There is no
        # universal CLI, so this arm keys off a config the project opts into,
        # exactly like the Go arm's arch-go.yaml.
        if [ -f "arch-csharp.yaml" ] || [ -f ".xp-gate/arch-csharp.yaml" ]; then
          _cs_arch_cfg="arch-csharp.yaml"
          [ -f "$_cs_arch_cfg" ] || _cs_arch_cfg=".xp-gate/arch-csharp.yaml"
          # Find an architecture test project: a .csproj whose name or contents
          # mention architecture tests. Guessing one fixed path is the #602
          # defect, which reported "not configured" for repos that had them.
          _cs_arch_proj=""
          while IFS= read -r _p; do
            [ -n "$_p" ] || continue
            if grep -qiE "architecture|archunit|netarchtest" "$_p" 2>/dev/null; then
              _cs_arch_proj="$_p"
              break
            fi
          done <<CSARCHPROJ
$(git ls-files '*.csproj' 2>/dev/null)
CSARCHPROJ

          if [ -z "$_cs_arch_proj" ]; then
            echo "     ℹ️  No architecture test project found - skipping C# architecture"
            echo "     ⏭️  SKIPPED - C# architecture validation (no arch test project)"
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_not_configured"
            fi
          elif ! command -v dotnet >/dev/null 2>&1; then
            echo "     ⏭️  SKIPPED - C# architecture validation (dotnet SDK not installed)"
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="tool_missing"
            fi
          else
            echo "     Running C# architecture tests ($_cs_arch_proj)..."
            # Same reading as the Go/Java arms (#630/#602): the checker's own
            # status decides the verdict. Piping into `tail` and printing
            # "completed" unconditionally is the fail-open shape those issues
            # removed; PIPESTATUS[0] is what keeps this arm from repeating it.
            dotnet test "$_cs_arch_proj" --nologo 2>&1 | tail -20
            _cs_arch_rc="${PIPESTATUS[0]}"
            if [ "$_cs_arch_rc" -ne 0 ]; then
              echo ""
              echo "❌ BLOCKED - C# architecture violations ($_cs_arch_proj, exit $_cs_arch_rc)"
              echo "Fix the layering violation(s) above before committing."
              if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
                GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_tests_failed"
              fi
              GATE_6_STATUS="FAIL"
              return 1
            fi
            echo "     ✅ C# architecture validation completed."
          fi
        else
          echo "     ℹ️  No arch-csharp.yaml found - skipping C# architecture"
          echo "     ⏭️  SKIPPED - C# architecture validation (no config)"
          if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
            GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_not_configured"
          fi
        fi
        ;;
      "powershell")
        # #1093 ARCH-15: PowerShell architecture via a repo-provided checker
        # (convention tools/Test-PowerShellArchitecture.ps1 or architecture.yaml
        # powershell.checker). Gate 6 runs it and judges by exit code.
        _ps_arch_checker=$(_gate6_powershell_arch_checker)
        if [ -n "$_ps_arch_checker" ]; then
          _ps_exe=""
          if command -v pwsh >/dev/null 2>&1; then
            _ps_exe="pwsh"
          elif command -v powershell.exe >/dev/null 2>&1; then
            _ps_exe="powershell.exe"
          elif command -v powershell >/dev/null 2>&1; then
            _ps_exe="powershell"
          fi
          if [ -z "$_ps_exe" ]; then
            echo "     ⚠️  PowerShell architecture checker found but no pwsh/powershell runtime available"
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_tool_missing"
            fi
            xp_gate_detail_append GATE_6_DETAIL "architecture_skipped: powershell checker found but no runtime"
          else
            echo "     Running PowerShell architecture checker: $_ps_arch_checker"
            "$_ps_exe" -NoProfile -File "$_ps_arch_checker" 2>&1 | tail -20
            _ps_arch_rc="${PIPESTATUS[0]}"
            if [ "$_ps_arch_rc" -ne 0 ]; then
              echo "❌ BLOCKED - PowerShell architecture check failed (exit $_ps_arch_rc)"
              if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
                GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_tests_failed"
              fi
              GATE_6_STATUS="FAIL"
              GATE_6_DETAIL="powershell architecture checker failed"
              return 1
            fi
            echo "     ✅ PowerShell architecture validation completed."
            GATE_6_DETAIL="powershell architecture checker passed"
          fi
        else
          echo "     ⏭️  SKIPPED - PowerShell architecture (no checker configured)"
          if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
            GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="architecture_not_configured"
          fi
          xp_gate_detail_append GATE_6_DETAIL "architecture_skipped: powershell checker not configured"
        fi
        ;;
      "kotlin")
        # #700 ARCH-15: Kotlin architecture via Konsist. The verdict logic lives
        # in _gate6_kotlin_konsist_check (testable); this arm maps it to Gate 6.
        _gate6_kotlin_konsist_check
        case "$GATE6_KOTLIN_VERDICT" in
          FAIL)
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE6_KOTLIN_REASON:-architecture_tests_failed}"
            fi
            GATE_6_DETAIL="konsist: architecture tests failed"
            GATE_6_STATUS="FAIL"
            return 1
            ;;
          PASS)
            GATE_6_DETAIL="konsist: architecture tests passed"
            ;;
          SKIP)
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE6_KOTLIN_REASON:-architecture_not_configured}"
            fi
            xp_gate_detail_append GATE_6_DETAIL "architecture_skipped: kotlin ${GATE6_KOTLIN_REASON:-architecture_not_configured}"
            ;;
        esac
        ;;
      "rust")
        # #1189: run archunit-style tests/architecture.rs (or architecture.yaml
        # rust.checker). The verdict logic lives in _gate6_rust_arch_check.
        _gate6_rust_arch_check
        case "$GATE6_RUST_VERDICT" in
          FAIL)
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE6_RUST_REASON:-architecture_tests_failed}"
            fi
            GATE_6_DETAIL="rust: ${GATE6_RUST_REASON:-architecture_tests_failed}"
            GATE_6_STATUS="FAIL"
            return 1
            ;;
          PASS)
            GATE_6_DETAIL="rust: architecture tests passed"
            ;;
          SKIP)
            if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
              GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="${GATE6_RUST_REASON:-architecture_not_configured}"
            fi
            xp_gate_detail_append GATE_6_DETAIL "architecture_skipped: rust ${GATE6_RUST_REASON:-architecture_not_configured}"
            ;;
        esac
        ;;
      *)
        echo "     ⏭️  SKIPPED - Architecture validation (not configured for $CURRENT_LANG)"
        if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
          GATE_6_REASON_BY_LANG["$CURRENT_LANG"]="no_archlint_detector"
        fi
        # Append rather than overwrite: languages are walked in config order, so
        # the LAST language with no architecture detector used to replace the
        # reason of a language that HAD one. Measured 2026-11-24: all 14 gate-6
        # records in this repo said "not configured for iac", including runs where
        # archlint genuinely executed for TypeScript -- the iac arm simply ran
        # after it.
        xp_gate_detail_append GATE_6_DETAIL "architecture_skipped: not configured for ${CURRENT_LANG}"
        ;;
    esac
    done  # end for CURRENT_LANG (architecture)

    # #537: fold the per-language reasons into the legacy scalar. Homogeneous
    # reasons survive as-is; a genuine mix becomes the `mixed` sentinel, which
    # classify_coverage_reason() maps to `unknown` (fail closed) rather than
    # pretending one language's verdict covers all of them.
    #
    # `declare -A` inside a function is FUNCTION-LOCAL in bash, and the report
    # is written by generate_quality_report() — a different function. So the
    # assoc array is flattened into this global string, which the report parses.
    # (Found by running the hook: the matrix reported tool_missing for
    # typescript because the lookup saw an empty array.)
    GATE_6_LANG_REASONS=""
    _g6_seen=""
    _g6_mixed=0
    # #686: a language that archlint actually measured and passed still carries a
    # reason when the repo declared layer boundaries, because the layer dimension
    # itself was never measured. Only languages WITHOUT a reason get this stamp —
    # an existing reason (tool missing, tests failed, ...) is more specific and
    # must not be overwritten. The `-z` test is what keeps this honest: stamping
    # unconditionally would erase the real reason and make every language look
    # alike in the report.
    if [ "${GATE_6_LAYERS_UNCHECKED:-0}" = "1" ] && [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
      for _g6_lang in $PROJECT_LANGS; do
        if [ -z "${GATE_6_REASON_BY_LANG[$_g6_lang]:-}" ]; then
          GATE_6_REASON_BY_LANG["$_g6_lang"]="layers_config_not_enforced"
        fi
      done
    fi
    # #852: GATE_6_LAYERS_UNCHECKED means "archlint's generic pass measured no
    # layers", which is true whenever a config exists. It is NOT a statement
    # about whether OUR checker measured them -- and the stamp above lands
    # before this point, so a real, measured layer BLOCK was recorded as
    # "layers_config_not_enforced" (reason) while the status was FAIL. The
    # person reading the report then saw "unmeasured config" for a violation
    # that had just been detected and printed.
    #
    # The checker's own reason wins whenever there is one. Only the languages
    # still carrying the placeholder are rewritten; a more specific reason set
    # by a language arm (tool missing, tests failed) is left alone, which is the
    # same `-z` rule the block above uses.
    if [ -n "${GATE_6_LAYER_REASON:-}" ] && [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
      for _g6_lang in $PROJECT_LANGS; do
        if [ "${GATE_6_REASON_BY_LANG[$_g6_lang]:-}" = "layers_config_not_enforced" ]; then
          GATE_6_REASON_BY_LANG["$_g6_lang"]="$GATE_6_LAYER_REASON"
        fi
      done
    fi
    for _g6_lang in $PROJECT_LANGS; do
      _g6_r=""
      if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
        _g6_r="${GATE_6_REASON_BY_LANG[$_g6_lang]:-}"
      fi
      if [ -n "$_g6_r" ]; then
        GATE_6_LANG_REASONS="${GATE_6_LANG_REASONS:+$GATE_6_LANG_REASONS,}${_g6_lang}=${_g6_r}"
        if [ -z "$_g6_seen" ]; then
          _g6_seen="$_g6_r"
        elif [ "$_g6_seen" != "$_g6_r" ]; then
          _g6_mixed=1
        fi
      fi
    done
    if [ "$_g6_mixed" = "1" ]; then
      GATE_6_REASON="mixed"
    else
      GATE_6_REASON="$_g6_seen"
    fi

    # #602 (status): a language that was really measured and passed leaves NO skip
    # reason behind (see the #537 comment in the typescript arm: "archlint
    # actually ran here, so there is no skip reason"). The verdict was never
    # upgraded to match, so Gate 6 reported SKIP even when every language in
    # the project had been validated and passed -- a measured dimension
    # rendered as unmeasured. That is the mirror image of the bug #537 fixed,
    # and the report could not tell the two apart.
    #
    # Upgrade to PASS only when the measurement actually happened for EVERY
    # language: no language may carry a skip reason. A single skipped language
    # keeps the gate non-PASS, so "some languages measured" cannot be scored
    # as a full success.
    if [ -z "$GATE_6_LANG_REASONS" ] && [ -n "$PROJECT_LANGS" ]; then
      GATE_6_STATUS="PASS"
    fi
    # ...unless the layer dimension itself was unmeasured. This is where
    # GATE_6_LAYER_STATUS finally reaches a verdict; see the long note beside its
    # assignment. The upgrade above is the reason the flag exists instead of an
    # inline assignment: anything set earlier is overwritten here.
    if [ "${GATE_6_LAYERS_WARNED:-0}" = "1" ] && [ "$GATE_6_STATUS" = "PASS" ]; then
      GATE_6_STATUS="WARN"
      GATE_6_REASON="${GATE_6_REASON:-${GATE_6_LAYER_REASON:-layers_not_measured}}"
    fi
  else
    # Architecture config is REQUIRED — BLOCK if missing
    if [ -f "$PROJECT_ROOT/.architecture-skip" ]; then
      echo "     ⚠️  Architecture config missing but .architecture-skip present — allowed to skip"
      echo "     ⏭️  SKIPPED - Architecture validation (.architecture-skip exemption)"
      GATE_6_DETAIL="architecture_skipped: .architecture-skip exemption present"
      # #537: an explicit exemption is "not applicable", not "tool missing".
      GATE_6_REASON="architecture_skip_exemption"
    else
      echo ""
      echo "❌ ARCHITECTURE CONFIG MISSING - COMMIT BLOCKED"
      echo "   Required configuration file (.archlint.yaml / architecture.yaml) is NOT found."
      echo "   Architecture Quality Gate requires explicit architecture constraints."
      echo ""
      echo "   Quick fix: create .archlint.yaml with: npx archlint init --no-interactive"
      echo "   Or write one by hand — this is archlint's own config format, and the"
      echo "   only one it actually reads:"
      echo "     rules:"
      echo "       cyclic_dependency:"
      echo "         severity: high"
      echo "       god_module:"
      echo "         severity: high"
      echo ""
      # #686: this used to recommend a top-level `layers:` block. That format is
      # silently ignored by @archlinter/cli 0.16.0 (verified against a fixture
      # with a textbook domain->infra violation: the layer_violation detector is
      # listed by `archlint detectors list` but produces no results under any
      # configuration, including -A and an explicit -d layer_violation). The hint
      # therefore taught users to write a file that bought them nothing while
      # Gate 6 reported green — the worst possible combination.
      echo "   NOTE: layer-boundary rules are NOT enforced by archlint 0.16.0."
      echo "   Do not write a top-level 'layers:' block expecting it to be checked;"
      echo "   Gate 6 will tell you when that changes. See #686 / #690 / #692."
      echo ""
      echo "   After creating the config, retry the commit."
      echo "   (To skip with warning, create .architecture-skip file)"
      # The status must be set BEFORE returning.
      #
      # This branch printed "COMMIT BLOCKED" and returned 1, which does block the
      # commit -- but it never assigned GATE_6_STATUS, so the value stayed at the
      # "SKIP" it was initialised with. Measured 2026-11-19 on a Kotlin fixture
      # with XP_GATE_ONLY_GATE=6:
      #
      #     stdout : ARCHITECTURE CONFIG MISSING - COMMIT BLOCKED
      #     rc     : 1  (the commit really was refused)
      #     report : gate6_arch_boyscout.status = "SKIP", reason ""
      #              overall.gatesFailed = 0, failedGates = []
      #
      # Same shape as the Gate 9 defect fixed in e9cf2e23, one file over: the
      # behaviour was right and the record said something else. The reason string
      # is set too, because a SKIP with no reason is itself a defect here -- and a
      # FAIL with no reason is no better.
      GATE_6_STATUS="FAIL"
      GATE_6_REASON="architecture_config_missing"
      return 1
    fi
  fi
fi

# Second Part: Boy Scout Rule (previously Gate 8) - Unified Enforcement
2>&1 echo "   └─ Boy Scout Rule enforcement:"

if [ "$PROJECT_LANG" = "documentation-only" ]; then
  echo "     ✅ Skipped (documentation project)."
  
else
  # Check for Boy Scout script in installed modules first, then project src/
  BOY_SCOUT_SCRIPT=""
  if [ -f ".xp-gate/modules/principles/boy-scout.ts" ]; then
    BOY_SCOUT_SCRIPT=".xp-gate/modules/principles/boy-scout.ts"
  elif [ -f "src/principles/boy-scout.ts" ]; then
    BOY_SCOUT_SCRIPT="src/principles/boy-scout.ts"
  fi
  
  if [ -n "$BOY_SCOUT_SCRIPT" ]; then
    echo "     Checking Boy Scout Rule compliance..."
    
    # Separate new files and modified files.
    #
    # src/npm-package/** is a byte-identical MIRROR of canonical sources
    # (plugins/**, src/principles/**, githooks/**) produced by
    # sync-package-content.js at publish time. Checking it here double-counts
    # every warning: the mirror path enters the baseline instead of the source
    # path, so a violation gets recorded against a path nobody edits and the
    # real source path stays unbudgeted. Exclude it and let the mirroring be
    # governed by Mirror Parity in CI, which compares content rather than
    # re-linting it. (See the same exclusion in adapters/powershell.sh.)
    MIRROR_EXCLUDE="$MIRROR_PATH_FILTER"
    # The mutation corpus is DEFECT DATA, not product code: every fixture under
    # tests/meta-gate/corpus/ carries the violation a gate is being asked to catch.
    # Boy Scout requires zero warnings from new files, which those files cannot
    # satisfy by construction -- a corpus with none would test nothing. Excluded here
    # as well as in the CI workflow so the two surfaces agree about the population.
    #
    # A SEPARATE variable, not appended to MIRROR_EXCLUDE: that name means "the
    # mirrored tree" everywhere else, and issue-510 pins it to exactly
    # $MIRROR_PATH_FILTER because two definitions of the mirror prefix is the defect
    # it was filed for. Adding a second concern to the same variable would have
    # re-opened that.
    CORPUS_EXCLUDE='^tests/meta-gate/corpus/'
    # filter_project_paths also removes dependencies and build output (#649):
    # a staged node_modules/ or dist/ file is not budgetable project code, and
    # entering it in the Boy Scout baseline would budget a path nobody edits.
    if ! declare -F gate_staged_filtered >/dev/null 2>&1; then
      # gate-context.sh is normally preloaded by pre-commit / the entry runner;
      # in standalone entry invocations resolve it from the repo root (or the
      # npm mirror layout) before giving up with an honest empty list.
      _g6_ctx=""
      for _c in "$(dirname "${BASH_SOURCE[0]}")/../../githooks/lib/gate-context.sh" \
                "$(dirname "${BASH_SOURCE[0]}")/../../../githooks/lib/gate-context.sh" \
                "$(dirname "${BASH_SOURCE[0]}")/../../lib/gate-context.sh" \
                "$(dirname "${BASH_SOURCE[0]}")/../lib/gate-context.sh" \
                "$(dirname "${BASH_SOURCE[0]}")/../../../hooks/lib/gate-context.sh" \
                "$(dirname "${BASH_SOURCE[0]}")/../../hooks/lib/gate-context.sh"; do
        [ -f "$_c" ] && { _g6_ctx="$_c"; break; }
      done
      if [ -n "$_g6_ctx" ]; then . "$_g6_ctx" 2>/dev/null || true; fi
      if ! declare -F gate_staged_filtered >/dev/null 2>&1; then
        echo "⚠️  gate-6: gate-context.sh not found — change lists fall back to inline rule" >&2
        # Same empty-vs-unset / scenario rule as gate-context.sh (review MC-01).
        gate_staged_filtered() {
          local _letter="$1" _var="XP_GATE_STAGED_$1"
          [ "$_letter" = "ACM" ] && _var="XP_STAGED_ACM"
          if [ -n "${!_var:-}" ]; then
            printf '%s\n' "${!_var}"
          elif [ -n "${!_var+x}" ]; then
            :
          else
            git diff --cached --name-only --diff-filter="$_letter" 2>/dev/null
          fi
        }
      fi
    fi
    NEW_FILES=$(gate_staged_filtered A | filter_project_paths | grep -v "$MIRROR_EXCLUDE" | grep -v "$DASHBOARD_PATH_FILTER" | grep -Ev "$CORPUS_EXCLUDE" | tr '\n' ' ')
    MODIFIED_FILES=$(gate_staged_filtered M | filter_project_paths | grep -v "$MIRROR_EXCLUDE" | grep -v "$DASHBOARD_PATH_FILTER" | grep -Ev "$CORPUS_EXCLUDE" | tr '\n' ' ')
    
    if [ -z "$NEW_FILES" ] && [ -z "$MODIFIED_FILES" ]; then
      echo "     ✅ No new or modified files to check."
    else
      # Run Boy Scout Rule enforcement
      if command -v npx &> /dev/null || [ -f "${PROJECT_ROOT:-$(pwd)}/node_modules/tsx/dist/cli.mjs" ]; then
        # Skip if no files to check
        if [ -z "$(echo "$NEW_FILES" | tr -d ' ')" ] && [ -z "$(echo "$MODIFIED_FILES" | tr -d ' ')" ]; then
          echo "     ✅ No new or modified source files for Boy Scout check."
        else
          BOY_SCOUT_OUTPUT=$(run_tsx "$BOY_SCOUT_SCRIPT" \
            --new-files "$(echo "$NEW_FILES" | tr ' ' ',')" \
            --modified-files "$(echo "$MODIFIED_FILES" | tr ' ' ',')" \
            --baseline ".warnings-baseline.json" 2>&1)
        
        BOY_SCOUT_EXIT=$?
        
        if [ "$BOY_SCOUT_EXIT" -ne 0 ]; then
          echo "$BOY_SCOUT_OUTPUT"
          echo ""
          echo "❌ BLOCKED - Boy Scout Rule violation"
          echo "Requirements:"
          echo "  - NEW files: must have zero warnings"
          echo "  - MODIFIED files: cannot increase warnings from baseline"
          echo "  - Files with ≤5 warnings: must clear to zero"
          GATE_6_STATUS="FAIL"
          return 1
        fi
        
        # Check output for violations
        VIOLATION_COUNT=$(echo "$BOY_SCOUT_OUTPUT" | grep -c '"enforcement": "BLOCK"' 2>/dev/null || true)
        VIOLATION_COUNT=${VIOLATION_COUNT:-0}
        if [ "$VIOLATION_COUNT" -gt 0 ]; then
          echo "$BOY_SCOUT_OUTPUT"
          echo ""
          echo "❌ BLOCKED - Boy Scout Rule violations detected ($VIOLATION_COUNT)"
          GATE_6_STATUS="FAIL"
          return 1
        fi

        # REQ-4 (#452): the auto-init rewrites a committed file, which used to
        # surface as an unexplained dirty ` M .warnings-baseline.json` after
        # every commit that touched a first-time-modified file. Stage it so the
        # budget update travels with the commit that caused it; when the
        # baseline is unchanged (the common case) this is a no-op.
        if [ -n "$(git status --porcelain -- .warnings-baseline.json 2>/dev/null)" ]; then
          git add .warnings-baseline.json 2>/dev/null || true
          echo "     ℹ️  .warnings-baseline.json auto-updated and staged with this commit."
        fi

        echo "     ✅ PASSED - Boy Scout Rule compliance."
        fi
      else
        echo "     ℹ️  npx/tsx not available - skipping Boy Scout Rule"
        echo "     ⏭️  SKIPPED - Boy Scout Rule (Node.js/tsx not available)"
        # The reason was printed and never recorded. Measured 2026-11-23: all 150
        # gate-6 SKIP rows in .xp-gate/audit.jsonl had NO detail field at all, so
        # the journal could not say whether the boy-scout script was absent, or the
        # toolchain was, or the gate never ran. Prose reaches the person watching
        # the commit; only the record reaches anyone asking later.
        GATE_6_DETAIL="boy_scout_skipped: node/tsx toolchain not available"
      fi
    fi
  else
    echo "     ℹ️  Boy scout rule not available in project - skipping"
    echo "     ⏭️  SKIPPED - Boy Scout Rule (not available in project)"
    GATE_6_DETAIL="boy_scout_skipped: script not present in this project"
  fi
fi
# A PASS here must mean 'the checks ran and found nothing'. The two
# branches above print 'SKIPPED - not configured/available'; stamping PASS
# after them turned 'nothing was checked' into a scored success.
if [ -n "${GATE_6_STATUS:-}" ]; then
  : # a branch that really ran already decided the verdict
else
  GATE_6_STATUS="SKIP"
fi
record_gate_audit "gate-6" "architecture-boy-scout" "$GATE_6_STATUS" "${BS_BLOCKED:-0}" "$GATE_6_START" "${GATE_6_DETAIL:-${GATE_6_REASON:-}}"

# ============================================================================
# THE RETURN VALUE MUST AGREE WITH THE VERDICT (#852)
#
# This function used to end with an unconditional `return 0`. The driver blocks
# on the RETURN, not on GATE_6_STATUS, so every FAIL decided by an inner branch
# was recorded correctly and then discarded:
#
#     measured 2026-11-29, forbiddenImports violation, XP_GATE_ONLY_GATE=6
#       stdout : ❌ BLOCKED - 1 new layer violation(s) (of 1 total)
#       report : Gate 6: Architecture + Boy Scout   FAIL
#       rc     : 0      <- the commit was CREATED
#
# The layer case is the one that reached the journal in a reportable shape, but
# the bug is not specific to layers: any `GATE_6_STATUS="FAIL"` set by any arm
# was overridden by this single line. Deriving the return from the status is the
# only form that cannot be bypassed by adding a new arm.
#
# WARN and SKIP still return 0 -- they are not blocks, and returning non-zero
# would stop the chain for a gate that merely declined to measure something.
# The mapping lives here, once, instead of being restated per arm.
# The blocking states are ENUMERATED. Delphi round-1 (two experts) flagged that
# `*) return 0` made every FUTURE status non-blocking by default: a new status
# that should block, or a typo in an existing assignment, would silently reopen
# the fail-open this change closed. Enumerating means adding a status cannot pass
# silently -- the unrecognised arm below BLOCKS instead of assuming safety.
case "$GATE_6_STATUS" in
  FAIL) return 1 ;;
  PASS|WARN|SKIP) return 0 ;;
  # FAIL CLOSED. Two of three seats in Delphi payload-A round 5 argued this
  # independently, and they were right: the four statuses this file can produce are
  # enumerated above, so an unrecognised value means the verdict channel and the
  # mapping have DIVERGED. Waving that through with a warning restores the very
  # fail-open #852 closed, for every status somebody adds later.
  #
  # The warning that returned 0 was the dangerous shape: it reads as diligence and
  # behaves as a pass.
  *) echo "     ❌ [BLOCK:UNRECOGNISED_STATUS] Gate 6 produced status '${GATE_6_STATUS}' — not a known verdict."
     echo "        The gate and its status mapping have diverged; refusing to score this run as clean."
     return 1 ;;
esac
}



# Called by pre-commit's ordered driver.
