#!/usr/bin/env bash
# ============================================================================
# gate-MP entry — the pre-push gate-script mirror parity gate.
#
# Extracted from githooks/pre-push (the inline block "if _pp_gate_selected MP").
# The scenario runner calls it through gate-entry-runner.sh; push-only gates
# with an entry body run via runBashGate instead of the pre-push hook spawn.
# ============================================================================
gate_MP_run() {
if ! gate_enabled MP; then
  GATE_MP_STATUS="SKIP"
  GATE_MP_SKIP_REASON="not_selected"
  return 0
fi
# GATE MP: GATE-SCRIPT MIRROR PARITY (#532 / REQ-A-02 / AC-A-02-04)
# ============================================================================
# The npm package ships byte mirrors of every gate script (package root,
# hooks/, adapters/). A canonical edit without `sync-package-content.js --fix`
# ships stale copies silently — the #532 SAST verdict fix almost shipped that
# way (the fix landed on gate-10.sh while three fallback copies kept the
# #518 defects). Push is the moment code leaves the machine, so the parity
# guard runs here (fail-closed) and in CI's mirror-parity job. Read-only:
# compares bytes and git index modes; heals nothing.

# #798: duration is audited in MILLISECONDS end-to-end (#521 AC-2; the #524
# lesson: never mix a seconds timestamp into a ms budget).
#
# The clock is now the SHARED lib/now-ms.sh helper, not a private `date +%s%3N`.
# That difference mattered: on Windows Git Bash `date +%s%3N` prints the literal
# "...%3N" and exits 0, so the `|| true` fallback never fired and the value had
# to be discarded to 0 — every pre-push gate duration read as 0ms. now_ms()
# prefers node Date.now() and regex-validates its output on every platform.
#
# Resolution order mirrors pre-commit: beside the hook, then hooks/lib/ (older
# installs), then the repo source.
for _xp_now_ms_candidate in \
  "$(dirname "${BASH_SOURCE[0]}")/lib/now-ms.sh" \
  "$(dirname "${BASH_SOURCE[0]}")/hooks/lib/now-ms.sh" \
  "$(dirname "${BASH_SOURCE[0]}")/../githooks/lib/now-ms.sh"; do
  if [ -f "$_xp_now_ms_candidate" ]; then
    # shellcheck disable=SC1090  # sourcing the resolved lib is the contract here
    source "$_xp_now_ms_candidate"
    break
  fi
done
unset _xp_now_ms_candidate
# Without the helper timing is unmeasurable: emit nothing rather than
# substituting a different clock, so the report omits the field (#640's rule).
if ! command -v now_ms >/dev/null 2>&1; then
  now_ms() { printf ''; }
fi
_mp_now_ms() {
  local _t
  _t="$(now_ms 2>/dev/null || true)"
  case "$_t" in
    ''|*[!0-9]*) echo 0 ;;
    *) echo "$_t" ;;
  esac
}
# #798: run-level start, latched before ANY gate. Pre-push reports carried only
# per-gate timings (M, MP) and no total, so the chain as a whole was never
# measurable — the issue recorded "pre-push 报告里根本没有耗时字段".
PRE_PUSH_START_MS="$(now_ms 2>/dev/null || true)"
case "$PRE_PUSH_START_MS" in
  ''|*[!0-9]*) PRE_PUSH_START_MS="" ;;
esac
MP_START_MS="$(_mp_now_ms)"
MP_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || MP_ROOT=""
MP_ROOT=$(printf '%s' "$MP_ROOT" | tr -d '
'); [ -n "$MP_ROOT" ] || MP_ROOT="."
# Two different questions, and only the first one was being asked.
#
#   check-hook-mirror.sh compares the WORKING TREE. It catches "a mirror was never
#   regenerated". It cannot catch "a mirror was regenerated but never staged",
#   because the directory it reads is already correct by then.
#
# Measured on this repository: two commits edited githooks/gate-driver.sh and
# githooks/gate-7.sh, ran sync-mirrors, passed this gate, and pushed. The mirrors
# in those commits were still the pre-fix files:
#
#   git show HEAD:src/npm-package/hooks/gate-driver.sh | grep -c "NOT reached"  ->  0
#
# npm publishes src/npm-package/**, so every consumer received the unfixed gate
# while the repository looked repaired, and CI (which checks the committed tree)
# would have disagreed with local -- the direction AGENTS.md tells the reader to
# blame on a stale local install.
#
# So ask the change-set question too: for every staged canonical file that has a
# mirror, does the STAGED mirror equal the STAGED canonical?
_mp_staged_drift() {
  local _canon _mirror _pairs=0 _drift=""
  # Only paths staged in THIS commit, so an unrelated dirty file cannot block.
  while IFS= read -r _canon; do
    [ -n "$_canon" ] || continue
    case "$_canon" in
      githooks/*) _mirror="src/npm-package/${_canon#githooks/}" ;;
      src/principles/*) _mirror="src/npm-package/${_canon#src/}" ;;
      *) continue ;;
    esac
    # A pair exists only when the mirror is tracked; otherwise this file has no
    # mirror to fall out of step with.
    git -C "$MP_ROOT" ls-files --error-unmatch "$_mirror" >/dev/null 2>&1 || continue
    _pairs=$((_pairs + 1))
    local _c _m
    _c=$(git -C "$MP_ROOT" show ":$_canon" 2>/dev/null) || continue
    _m=$(git -C "$MP_ROOT" show ":$_mirror" 2>/dev/null) || continue
    [ "$_c" = "$_m" ] || _drift="$_drift $_canon<->$_mirror"
  done <<EOF
$(git -C "$MP_ROOT" diff --cached --name-only --diff-filter=d 2>/dev/null)
EOF
  if [ -n "$_drift" ]; then
    printf '%s\n' "$_drift"
    return 1
  fi
  MP_STAGED_PAIRS=$_pairs
  return 0
}

if [ -f "$MP_ROOT/scripts/check-hook-mirror.sh" ]; then
  if (cd "$MP_ROOT" && bash scripts/check-hook-mirror.sh); then
    if ! MP_STAGED_DRIFT="$(_mp_staged_drift)"; then
      GATE_MP_STATUS="FAIL"
      MP_DURATION_MS=$(( $(_mp_now_ms) - MP_START_MS ))
      [ "$MP_DURATION_MS" -lt 0 ] 2>/dev/null && MP_DURATION_MS=0
      echo ""
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "   ❌ GATE MP FAILED — PUSH BLOCKED"
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "The working tree is consistent, but the STAGED tree is not:"
      for _d in $MP_STAGED_DRIFT; do
        echo "   staged canonical and staged mirror differ: $_d"
      done
      echo ""
      echo "This is the case a working-tree comparison cannot see: the mirror was"
      echo "regenerated on disk (so check-hook-mirror.sh passes) but the"
      echo "regenerated file was never staged, so the commit carries the old one."
      echo "npm publishes src/npm-package/** -- shipping it would give every"
      echo "consumer the unfixed gate while the repository looks repaired."
      echo "Fix: git add src/npm-package/... for the files listed above, then push."
      return 1
    fi
    GATE_MP_STATUS="PASS"
    MP_DURATION_MS=$(( $(_mp_now_ms) - MP_START_MS ))
    [ "$MP_DURATION_MS" -lt 0 ] 2>/dev/null && MP_DURATION_MS=0
    echo "✅ G-MIRROR-HOOK: gate-script mirror parity OK (${MP_DURATION_MS}ms, working tree + ${MP_STAGED_PAIRS:-0} staged pairs)"
  else
    MP_DURATION_MS=0
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "   ❌ GATE MP FAILED — PUSH BLOCKED"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "A gate script changed without its npm-package mirrors being synced."
    echo "Fix locally: node src/npm-package/scripts/sync-package-content.js --fix"
    echo "Then commit the mirrors and push again."
    return 1
  fi
else
  echo "⚠️ G-MIRROR-HOOK: check-hook-mirror.sh not found. SKIP — G-MIRROR-HOOK."
  echo "   G-MIRROR-HOOK did not run; this push was not checked for mirror drift."
  # shellcheck disable=SC2034
  GATE_MP_STATUS="SKIP"
  # shellcheck disable=SC2034
  GATE_MP_SKIP_REASON="mirror_script_not_found"
  GATES_SKIPPED="${GATES_SKIPPED:-}G-MIRROR-HOOK (mirror parity: script not found)|"
  MP_DURATION_MS=0
fi
}
