#!/usr/bin/env bats
# @test REQ-REGISTRY-PHANTOM
#
# @intent A gate can exist in three places independently: a registry row, a row in
# the generated report, and code that actually runs. Any TWO of those agreeing is
# enough to look verified, which is exactly how three gates stayed phantom.
#
# Measured 2026-11-20 on this repo's own pre-push report:
#
#     M2  SKIP  details: {}
#     ML  SKIP  details: {}
#     UI  SKIP  details: {}
#
# all three always skipping, forever, in every push. The registry lists all three
# (mock-density / mock-layering / ui-sprint, the last two marked "can run
# standalone = YES"), and the report prints a row for each -- so a reader sees a
# gate that skipped for a reason it never states. But no code implements any of
# them: `grep -rn "mock-layering"` finds the registry row and nothing else.
#
# A SKIP that can never become a PASS is not a skip. It is an absence wearing a
# skip's clothes, and it is indistinguishable from the real gates beside it.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  REGISTRY="$REPO_ROOT/githooks/gate-registry.sh"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  # #798 split the pre-commit bodies into a driver plus entry files. Search the
  # complete implementation chain, not only the report template, when deciding
  # whether a printed status can ever be assigned.
  IMPLEMENTATION_TEXT="$(cat "$PRE_PUSH" "$REPO_ROOT/githooks/gate-driver.sh" "$REPO_ROOT"/githooks/gate-entries/*.sh 2>/dev/null)"
}

# Every gate id the pre-push report template emits, one per line.
report_gate_ids() {
  grep -oE "'id': '[A-Z0-9-]+'" "$PRE_PUSH" | sed "s/'id': '//; s/'//"
}

# @covers the report row and the implementation are the same fact
@test "every gate id emitted by the pre-push report has an implementation" {
  local missing=""
  local id
  while read -r id; do
    [ -z "$id" ] && continue
    # Take the variable this row's template entry ACTUALLY interpolates, not one
    # derived from the gate number: Gate MW is named MW but assigns
    # GATE_DELPHI_STATUS. Then ask whether any non-printf line assigns it -- the
    # template only PRINTS it, so print-only means nothing can ever change it.
    local var
    var=$(grep -F "'id': '${id}'" "$PRE_PUSH" \
      | grep -oE '\$\{GATE_[A-Z0-9_]+_STATUS' | head -1)
    var=${var#\$\{}
    if [ -z "$var" ]; then
      missing="$missing ${id}(no-status-variable)"
      continue
    fi
    local assignments
    assignments=$(grep -E "^[[:space:]]*${var}=" <<< "$IMPLEMENTATION_TEXT" | wc -l | tr -d ' ')
    if [ "$assignments" -eq 0 ]; then
      missing="$missing ${id}(${var}-never-assigned)"
    fi
  done < <(report_gate_ids)

  if [ -n "$missing" ]; then
    echo "Gates printed in the report that no code can ever set:$missing"
    echo "Each one reports SKIP forever and is indistinguishable from a real gate."
    return 1
  fi
}

# @covers the row's declared implementation actually exists
@test "every pre-push registry row names an implementation that exists" {
  # Column layout: name|number|implementation|can_block|trigger
  #   implementation == "inline"  -> the hook must have code for it
  #   implementation == "<file>"  -> that file must exist and be invoked
  local offenders=""
  local checked=0
  local name num impl standalone trigger _rest text
  while IFS='|' read -r name num impl standalone trigger _rest; do
    name=$(printf '%s' "${name//\"/}" | tr -d '[:space:]')
    num=$(printf '%s' "${num//\"/}" | tr -d '[:space:]')
    impl=$(printf '%s' "${impl//\"/}" | tr -d '[:space:]')
    trigger=$(printf '%s' "${trigger//\"/}" | tr -d '[:space:]')
    [ "$trigger" = "pre-push" ] || continue
    checked=$((checked + 1))
    if [ "$impl" = "inline" ]; then
      # Pre-commit entries carry their own labels (Gate 11, Gate 12 ...) and the
      # whole chain is searched, so a missing label is not proof of absence for
      # a pre-push row. Presence is only evidence for LABELS THE PRE-PUSH FILE
      # ACTUALLY PRINTS: a pre-commit "Gate 11" must not stand in for a
      # pre-push banner.
      if ! grep -qE "(^|[^A-Za-z0-9_])GATE[ _]+${num}([^A-Za-z0-9_]|$)" "$PRE_PUSH"; then
        offenders="$offenders ${name}(${num}:label-absent-from-pre-push)"
        continue
      fi
    fi

    if [ "$impl" = "inline" ]; then
      # The variable this row's report entry actually reads. Taken from the template
      # rather than derived from the gate number, because Gate MW's row is "MW" while
      # its variable is GATE_DELPHI_STATUS (a name kept for compatibility).
      local var
      var=$(grep -F "'id': '${num}'" "$PRE_PUSH" \
        | grep -oE '\$\{GATE_[A-Z0-9_]+_STATUS' | head -1)
      # Strip the ${ prefix with bash expansion, not sed: the brace is a regex
      # metacharacter and 's/^\$\{//' is not a valid sed address on every build.
      var=${var#\$\{}
      if [ -z "$var" ]; then
        # Some pre-push gates (notably ML/UI) execute real inline blocks but have
        # no row in the JSON report template. The rule for accepting them lives in
        # inline_gate_implemented() below, measured by its own positive and
        # synthetic-negative cases.
        if inline_gate_implemented "$IMPLEMENTATION_TEXT" "$num"; then
          continue
        fi
        offenders="$offenders ${name}(${num}:no-status-variable-in-report)"
        continue
      fi
      # Assigned by code means: appears as VAR="..." on a line that is not printf.
      local sets
      sets=$(grep -E "^[[:space:]]*${var}=" <<< "$IMPLEMENTATION_TEXT" 2>/dev/null | wc -l | tr -d ' ')
      [ -z "$sets" ] && sets=0
      if [ "$sets" -eq 0 ]; then
        offenders="$offenders ${name}(${num}:${var}-never-assigned)"
      fi
    else
      # A named script must exist somewhere the hook can reach.
      if ! find "$REPO_ROOT/githooks" "$REPO_ROOT/scripts" -name "$impl" 2>/dev/null \
           | grep -q .; then
        offenders="$offenders ${name}(${num}:${impl}-missing)"
      fi
    fi
  done < <(grep -E '^[[:space:]]*"[a-z-]+\|[A-Z0-9]+\|' "$REGISTRY")

  if [ "$checked" -eq 0 ]; then
    echo "Registry parse examined 0 pre-push rows -- the check did not run."
    return 1
  fi

  if [ -n "$offenders" ]; then
    echo "Registry rows whose implementation cannot be found:$offenders"
    return 1
  fi
}

# ---------------------------------------------------------------------------
# The inline fallback, extracted so the positive test above and the synthetic
# negative below measure the SAME rule.
#
# #798 moved pre-commit bodies into gate-entries, but pre-push kept some gates
# inline with no row in the JSON report template (ML, UI). Their evidence is a
# function body whose banner names the label (run_gate_m3 for ML), or -- for a
# top-level block like UI -- a banner followed by real guard statements before
# the next banner. A lone banner is the absence this whole file is about.
# ---------------------------------------------------------------------------
# $1 = implementation text, $2 = registry label
inline_gate_implemented() {
  local text="$1" num="$2" fn="" candidate
  for candidate in $(grep -oE "^run_gate_[a-z0-9_]+" <<< "$text"); do
    if sed -n "/^${candidate}()[[:space:]]*{/,/^}/p" <<< "$text" \
      | grep -qE "^[[:space:]]*#?[[:space:]]*echo .*GATE[ _]+${num}([^A-Za-z0-9_]|$)" \
      && grep -qE "^${candidate}[[:space:]]" <<< "$text"; then
      fn="$candidate"
      break
    fi
  done
  [ -n "$fn" ] && return 0

  # Top-level block (UI): count real statements between this label's banner and
  # the next one. `exit`, `if`/`elif`, an assignment or an external call count;
  # comments and further banners do not. Require at least three, so a banner
  # with one decorative echo beside it still reads as a phantom.
  local stmts
  stmts=$(awk -v want="$num" '
    BEGIN { want = toupper(want) }
    {
      up = toupper($0)
      # Start at the EXECUTED banner (`echo "GATE ..."`), not the comment above
      # it, and do not stop at a second echo of the same label -- pre-push
      # prints its UI banner three times around the same block.
      if (!c) {
        if ($0 ~ /^[[:space:]]*echo / && up ~ ("GATE[ _]" want "([^A-Z0-9_]|$)")) c = 1
        next
      }
      # Skip comment lines BEFORE the next-banner test: prose about a gate is
      # not a banner. The body of Gate UI carries "whether the gate ran at
      # all", and matching that as a boundary ended the block too early.
      if ($0 ~ /^[[:space:]]*[#]/) next
      if ($0 ~ /^[[:space:]]*echo / && up ~ /GATE[ _][A-Z0-9]+[^A-Z0-9_]/ && up !~ ("GATE[ _]" want "([^A-Z0-9_]|$)")) exit
      if ($0 ~ /^[[:space:]]*(if|elif|for|while|case|exit|return)[[:space:]\[]/) { n++; next }
      if ($0 ~ /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=/) { n++; next }
      if ($0 ~ /^[[:space:]]*[a-z][a-z0-9_-]*[[:space:]]+[^#]/) { n++ }
    }
    END { print n + 0 }
  ' <<< "$text")
  [ "${stmts:-0}" -ge 3 ]
}

@test "the inline fallback accepts the real ML and UI blocks" {
  run inline_gate_implemented "$IMPLEMENTATION_TEXT" ML
  [ "$status" -eq 0 ]
  run inline_gate_implemented "$IMPLEMENTATION_TEXT" UI
  [ "$status" -eq 0 ]
}

@test "the inline fallback rejects a banner with no block behind it" {
  run inline_gate_implemented 'echo "   GATE ML: MOCK LAYERING STRATEGY"' ML
  [ "$status" -ne 0 ]

  # One echo plus a comment is still a banner.
  run inline_gate_implemented $'echo "GATE UI: UI SPRINT"\n# nothing follows' UI
  [ "$status" -ne 0 ]

  # An unrelated label must not borrow its neighbour's body.
  run inline_gate_implemented "$IMPLEMENTATION_TEXT" ZZ
  [ "$status" -ne 0 ]
}

# The synthetic text above is a shape the fallback must reject, but the stronger
# claim is about THIS repository: if someone deletes the UI block or run_gate_m3,
# the corresponding row has to become a phantom again. Both cases edit a copy of
# the real pre-push, so a future refactor that moves the bodies will fail here
# instead of quietly widening the fallback.
@test "deleting the real UI block turns UI back into a phantom" {
  local copy="$BATS_TEST_TMPDIR/pre-push-noui"
  awk '
    /^# GATE UI: UI SPRINT DETECTION/ { skip = 1 }
    skip && /^# GATE MW: VALIDATE CODE WALKTHROUGH/ { skip = 0 }
    !skip
  ' "$PRE_PUSH" > "$copy"
  [ "$(wc -l < "$copy")" -lt "$(wc -l < "$PRE_PUSH")" ]
  # S6: the UI body lives in gate-entries/gate-UI-entry.sh too — removing the
  # implementation means removing both copies.
  local entries="$BATS_TEST_TMPDIR/entries-noui"
  mkdir -p "$entries"
  cp "$REPO_ROOT"/githooks/gate-entries/*.sh "$entries/"
  rm -f "$entries/gate-UI-entry.sh"

  run inline_gate_implemented "$(cat "$copy" "$entries"/*.sh)" UI
  [ "$status" -ne 0 ]
}

@test "deleting run_gate_m3 turns ML back into a phantom" {
  local copy="$BATS_TEST_TMPDIR/pre-push-noml"
  awk '
    /^run_gate_m3\(\) \{/ { skip = 1 }
    skip && /^}/ { skip = 0; next }
    !skip
  ' "$PRE_PUSH" > "$copy"
  # S6: the ML body lives in gate-entries/gate-ML-entry.sh too.
  local entries="$BATS_TEST_TMPDIR/entries-noml"
  mkdir -p "$entries"
  cp "$REPO_ROOT"/githooks/gate-entries/*.sh "$entries/"
  rm -f "$entries/gate-ML-entry.sh"

  run inline_gate_implemented "$(cat "$copy" "$entries"/*.sh)" ML
  [ "$status" -ne 0 ]
}
