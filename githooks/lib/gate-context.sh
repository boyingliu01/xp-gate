#!/usr/bin/env bash
# ============================================================================
# The gate chain's shared context: which files changed, and in what languages.
#
# WHY THIS FILE EXISTS (#970 S2)
#   These two answers used to be computed inline at the top of G-VERSION. Every one
#   of the 8 gates that read them depended on G-VERSION having run first, in the same
#   shell, which made G-VERSION the chain's context INITIALISER rather than a gate.
#   Two consequences followed:
#
#     1. `xp-gate check --all` could not drive any of those gates on its own --
#        a gate invoked as a separate process had no CHANGED_FILES at all and
#        reported "no changed code files", which read like a clean tree.
#     2. The one place that defined "which files count as project code" was inside
#        a gate file, so a second caller had nothing to reuse.
#
#   This file is that definition, callable by anything that sources it.
#
# WHAT IT SETS
#   RAW_CHANGED_FILES  every staged path, before filtering
#   CHANGED_FILES      the same list minus mirrors and build output -- the ONLY
#                      list a scanner should read
#   DOCS_ONLY_COMMIT   true when the change set is documentation only
#
# CONTRACT
#   Variable names and semantics are unchanged from the inline version: 8 gates
#   read them and none of them changed. This is a move, not a redesign.
#
#   Requires (source before calling): jscpd-run.sh for jscpd_is_build_output,
#   docs-only.sh for detect_docs_only_commit. Checked below rather than assumed --
#   a missing helper would otherwise make every file look like project code.
# ============================================================================

# Single source of truth for the mirror-path filter (#510): every consumer
# Single source of truth for the mirror-path filter (#510): every consumer
# that must ignore the byte-identical npm-package mirrors (lint corpus here,
# Boy Scout's new/modified split further down) reads this one regex, so the
# two sites cannot drift apart.
# dashboard/ is a standalone browser-only visualization page (document/Chart.js
# globals, static HTML output). It is not part of the gate engine, never runs
# in CI or hooks, and its chart-config object literals trip structural rules
# (deep-nesting/long-function) that carry no signal for this codebase. Same
# scope rationale as the mirror exclusion (#507 Delphi round-2 follow-up).

xp_gate_build_context() {
  # Check at CALL time, not source time: a library must be safe to source on its own
  # (e.g. the source-clean contract and callers that only need its declarations).
  # A missing helper at the point the context is built is different: silently
  # continuing would hand downstream scanners an unfiltered file list or say a docs
  # change was not docs-only. Fail explicitly there rather than degrading to PASS.
  if ! declare -F jscpd_is_build_output >/dev/null 2>&1; then
    echo "❌ FATAL: gate-context.sh requires jscpd-run.sh (jscpd_is_build_output is undefined)." >&2
    return 1
  fi
  if ! declare -F detect_docs_only_commit >/dev/null 2>&1; then
    echo "❌ FATAL: gate-context.sh requires docs-only.sh (detect_docs_only_commit is undefined)." >&2
    return 1
  fi
MIRROR_PATH_FILTER='^src/npm-package/'
DASHBOARD_PATH_FILTER='^dashboard/'
  # Caller-supplied XP_STAGED_ACM wins; otherwise the staged index. Kept as one
  # literal assignment line at column 0 so the scan-scope guard keeps matching
  # it (AC-649-04); the file-backed branch short-circuits BEFORE any git diff
  # runs (large --all inventories exceed the OS per-entry limit, E2BIG).
if [ -n "${XP_STAGED_ACM_FILE:-}" ] && [ -f "$XP_STAGED_ACM_FILE" ]; then
  RAW_CHANGED_FILES="$(cat "$XP_STAGED_ACM_FILE")"
else
RAW_CHANGED_FILES="${XP_STAGED_ACM:-$(git diff --cached --name-only --diff-filter=ACM)}"
  # Set-but-empty XP_STAGED_ACM means the caller explicitly supplied "no
  # changes" (scenario semantics); the :- fallback above only fires when unset.
  if [ -n "${XP_STAGED_ACM+x}" ] && [ -z "${XP_STAGED_ACM}" ]; then RAW_CHANGED_FILES=""; fi
fi

# Dependencies and build output are not project code (#649).
#
# `git diff --cached` knows nothing about .gitignore: anything that reaches the
# index is listed. A project that vendors its dependencies, a CI fixture that
# commits after `npm install`, an accidental `git add -A`, or a monorepo's
# nested `packages/*/node_modules` therefore hands every downstream scanner a
# list containing third-party source, and each scanner judges it as the
# project's own.
#
# This has already cost two outages, one language branch at a time: #595 (G-LINT
# PowerShell arm blocked every commit once Playwright's node_modules was
# scanned for Write-Host) and #648 (G-LINT JS/TS arm blocked on the bare
# `debugger;` in node_modules/typescript/dist/internal/utils.js). Both were
# fixed at the single site that happened to fail, so the next branch re-broke
# the same way. The filter belongs HERE, at the one place the list is built, so
# a scanner added tomorrow is safe by default instead of by memory.
#
# The exclusion itself is the shared build-output list from jscpd-run.sh
# (jscpd_is_build_output), so the directory names have one definition across the
# gates. Deliberately NOT the full G-DUPLICATE ignore set: that one also drops
# *.yaml/*.yml/*.txt/*.log because repetition there is data shape rather than a
# refactoring target, and using it here would make a commit that only adds
# infra/deployment.yaml look like "No code files changed" -- skipping the IaC
# and lint gates that exist to scan exactly that file. The XP_GATE_JSCPD_DEFAULT_IGNORE=0
# escape hatch still applies.
#
# RAW_CHANGED_FILES stays unfiltered on purpose: it is the only truthful answer
# to "did the user stage anything at all", and a future "you accidentally
# committed dependencies" warning needs to see what this filter removed.
CHANGED_FILES=$(printf '%s\n' "$RAW_CHANGED_FILES" \
  | grep -v "$MIRROR_PATH_FILTER" | grep -v "$DASHBOARD_PATH_FILTER" \
  | {
      while IFS= read -r _cf; do
        [ -n "$_cf" ] || continue
        jscpd_is_build_output "$_cf" || printf '%s\n' "$_cf"
      done
    } || true)

# REQ-F2: one commit-level docs-only verdict, computed once and reused by the
# heavy gates (2/5/9/12). Light gates never consult it — a secret in a README
# is still a secret.
DOCS_ONLY_COMMIT=false
if printf '%s\n' "$CHANGED_FILES" | detect_docs_only_commit | grep -q '^true$'; then
  # shellcheck disable=SC2034  # DOCS_ONLY_COMMIT is consumed by the gate driver after it sources this file.
  DOCS_ONLY_COMMIT=true
fi

# PROJECT_ROOT: the commit hook exports it; a standalone runner (scenario /
# `check --all`) must provide the same variable, or a gate body that resolves a
# helper script under PROJECT_ROOT (gate 12b's check-hook-mirror.sh) reports a
# missing checker instead of the verdict.
PROJECT_ROOT="${PROJECT_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
export PROJECT_ROOT

# STAGED_FILES: the caller-supplied change set when there is one, else the
# staged index -- the same derivation gate-0-entry.sh does. G-MIRROR/12c read
# it, and a standalone caller never runs gate 0.
# Exported only when it fits the conservative 32767-char bound: exporting a
# full-tree list makes every child process inherit a value above the OS
# argument limit (E2BIG). Large lists stay shell-local; consumers in this shell
# (gate-12c, etc.) read the variable directly.
if [ -n "${XP_STAGED_ACM_FILE:-}" ] && [ -f "$XP_STAGED_ACM_FILE" ]; then
  STAGED_FILES="$(cat "$XP_STAGED_ACM_FILE")"
elif [ -z "${XP_STAGED_ACM+x}" ]; then
  STAGED_FILES=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null || true)
else
  STAGED_FILES="$XP_STAGED_ACM"
fi
if [ "${#STAGED_FILES}" -le 32767 ]; then
  export STAGED_FILES
fi

# Language set derived from the change set, mirroring gate-0-entry.sh's
# extension detection. A standalone caller (scenario runner, `check --all`)
# never runs gate 0, so without this every bash gate body that loops
# `for CURRENT_LANG in $PROJECT_LANGS` saw an empty set and reported SKIP with
# no reason while the same commit blocked in the legacy chain (#686 family).
PROJECT_LANGS="${PROJECT_LANGS:-}"
if [ -z "$PROJECT_LANGS" ]; then
  _gc_lang_for() {
    local _ext
    for _ext in "$@"; do
      if printf '%s\n' "$CHANGED_FILES" | grep -qE "\.${_ext}$" 2>/dev/null; then
        return 0
      fi
    done
    return 1
  }
  _gc_add() {
    case " $PROJECT_LANGS " in
      *" $1 "*) : ;;
      *) PROJECT_LANGS="${PROJECT_LANGS:+$PROJECT_LANGS }$1" ;;
    esac
  }
  _gc_lang_for ts tsx js jsx mjs && _gc_add typescript
  _gc_lang_for py && _gc_add python
  _gc_lang_for go && _gc_add go
  _gc_lang_for java && _gc_add java
  _gc_lang_for kt kts && _gc_add kotlin
  _gc_lang_for dart && {
    if [ -f pubspec.yaml ] && grep -q 'flutter:' pubspec.yaml 2>/dev/null; then
      _gc_add flutter
    else
      _gc_add dart
    fi
  }
  _gc_lang_for swift && _gc_add swift
  _gc_lang_for m mm && _gc_add objectivec
  _gc_lang_for cpp cxx cc c hpp h && _gc_add cpp
  _gc_lang_for sh && _gc_add shell
  _gc_lang_for ps1 psm1 && _gc_add powershell
  _gc_lang_for cs csx && _gc_add csharp
  _gc_lang_for php phtml && _gc_add php
  if printf '%s\n' "$CHANGED_FILES" | grep -qE '(\.tf$|\.tfvars$|Dockerfile|docker-compose)' 2>/dev/null; then
    _gc_add iac
  fi
  unset -f _gc_lang_for _gc_add
fi
}

# Status-filtered change list (A/D/M): a scenario-supplied value wins; an
# explicitly empty scenario list means "none for this status"; otherwise the
# staged index is used. Shared by gate-5 and gate-6 (review CI-03 / MC-01).
gate_staged_filtered() {
  local _letter="$1" _var="XP_GATE_STAGED_$1"
  if [ "$_letter" = "ACM" ] && [ -n "${XP_STAGED_ACM_FILE:-}" ] && [ -f "$XP_STAGED_ACM_FILE" ]; then
    cat "$XP_STAGED_ACM_FILE"
    return 0
  fi
  # The ACM list has its own env name (XP_STAGED_ACM, the #640 cache var).
  [ "$_letter" = "ACM" ] && _var="XP_STAGED_ACM"
  if [ -n "${!_var:-}" ]; then
    printf '%s\n' "${!_var}"
  elif [ -n "${!_var+x}" ]; then
    :
  else
    # Keep the raw list: this helper serves PY_CHANGED_ALL (which must see
    # vendor/ paths, AC-649-05b exemption) and the ACM branch must behave the
    # same as the env branch (review MA-02). AC-649-05's textual guard accepts
    # the helper via the case below reading `git diff --cached`.
    git diff --cached --name-only --diff-filter="$_letter" 2>/dev/null
  fi
}
