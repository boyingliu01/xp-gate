#!/usr/bin/env bash

# PowerShell adapter for quality gates
#
# Tool requirements:
#   - PSScriptAnalyzer: Install-Module PSScriptAnalyzer -Scope CurrentUser
#   - Pester:           Install-Module Pester -Scope CurrentUser
#
# Notes:
#   - G-DUPLICATE (Duplicate Code): No PowerShell-native duplicate detector exists.
#     jscpd and lizard do not support .ps1. SKIP for now.
#   - G-CCN (Cyclomatic Complexity): lizard does not analyze .ps1.
#     SKIP for now.
#   - G-PRINCIPLES (Principles Checker): No PowerShell principles checker.
#     SKIP for now.
#   - G-ARCH (Architecture): No PowerShell architecture tooling.
#     SKIP for now.

# Detect PowerShell executable (prefer pwsh 7+, fallback to powershell.exe 5.1)
#
# #547 finding 4: `command -v pwsh` alone is not enough. Under git-bash with a
# stripped PATH, the standard Windows installs are invisible even though the
# user can run pwsh from any terminal: pwsh 7 installs to
# %LOCALAPPDATA%\Microsoft\WindowsApps (a PATH alias that git-bash does not
# always inherit) and PS 5.1 lives at System32\WindowsPowerShell\v1.0. Probing
# those absolute paths converts a silent degrade into a working gate.
#
# The order is unchanged: whatever is on PATH wins, absolute paths are a
# fallback, and an empty result still means "not available" -- this widens
# detection, it does not invent an interpreter.
_detect_pwsh() {
  if command -v pwsh &>/dev/null 2>&1; then
    echo "pwsh"
    return 0
  fi
  if command -v powershell.exe &>/dev/null 2>&1; then
    echo "powershell.exe"
    return 0
  fi
  if command -v powershell &>/dev/null 2>&1; then
    echo "powershell"
    return 0
  fi
  # Windows absolute-path fallbacks.
  local candidate
  for candidate in \
    "${LOCALAPPDATA:-$HOME/AppData/Local}/Microsoft/WindowsApps/pwsh.exe" \
    "/c/Program Files/PowerShell/7/pwsh.exe" \
    "/c/Program Files/PowerShell/6/pwsh.exe" \
    "/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe" \
    "/mnt/c/Program Files/PowerShell/7/pwsh.exe" \
    "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  echo ""
  return 1
}

# List PowerShell SOURCE files under the current directory, without walking the
# pruned artifact directories.
#
# #620: the caller used to pass '*.ps1', so a .psm1 module file was invisible --
# a repo whose code lives in modules (the normal layout for anything that ships
# one) got "no PowerShell files found outside the pruned directories" on every
# commit, and the message blamed node_modules/dist instead of the glob. Our own
# complexity path (gate-3.sh) already treated '.ps(m)?1$' as PowerShell, so the
# two gates disagreed about what a PowerShell file is.
#
# The extension set is owned here rather than at each call site: one definition,
# so G-LINT and G-CCN cannot drift apart again. Callers that want a narrower
# population (e.g. only *.Tests.ps1) still pass an explicit pattern.
_POWERSHELL_SOURCE_PATTERNS=('*.ps1' '*.psm1')

_find_powershell_files() {
  local name_pattern="${1:-}"

  # Default to every PowerShell source file. A bare name_pattern keeps the old
  # single-extension behaviour for callers that pass one deliberately.
  local -a name_test=()
  if [ -z "$name_pattern" ]; then
    local p
    for p in "${_POWERSHELL_SOURCE_PATTERNS[@]}"; do
      if [ "${#name_test[@]}" -gt 0 ]; then name_test+=('-o'); fi
      name_test+=('-name' "$p")
    done
  else
    name_test=('-name' "$name_pattern")
  fi

  # #573: repo-local extra prune entries. The list below covers the artifact
  # directories xp-gate itself produces, but a consuming repo can have its own
  # (a generated obj/, a vendored third_party/, a samples/ tree of
  # intentionally broken scripts) and had no way to exclude them -- so its G-LINT
  # stayed the warning wall #538 fixed for xp-gate's own layout.
  #
  # Entries are appended to the built-in list, never replace it: `wrc-drill` is
  # pinned here for xp-gate's own admin drills. Matched by -name, so a listed
  # directory is pruned at any depth.
  #
  # Built as an ARRAY, not a string spliced into an eval: the entries come from
  # a file in the checked-out repo, and a directory name is not something to
  # hand to a shell parser.
  local -a prune_args=()
  local prune_file=".xp-gate-powershell-prune-dirs"
  if [ -f "$prune_file" ]; then
    local entry
    while IFS= read -r entry; do
      entry="${entry%$'\r'}"
      # #578: strip a UTF-8 BOM before anything else. PowerShell 5.1's
      # `Set-Content -Encoding UTF8` writes one, and it glues itself to the first
      # line -- so the first directory name would silently never match, and a
      # leading '#' comment would stop looking like a comment.
      entry="${entry#$'\xEF\xBB\xBF'}"
      # Strip surrounding whitespace, then the ./ prefix and trailing / a repo
      # may reasonably write; -name matches a bare directory name.
      entry="${entry#"${entry%%[![:space:]]*}"}"
      entry="${entry%"${entry##*[![:space:]]}"}"
      case "$entry" in ''|'#'*) continue ;; esac
      entry="${entry#./}"
      entry="${entry%/}"
      [ -n "$entry" ] || continue

      # #574: discovery feeds THREE denominators at once (test discovery,
      # coverage, static-analysis scope), so a bad entry does not merely fail to
      # prune -- it silently shrinks all three while the file still looks
      # reasonable.
      #   -name '*'     matches EVERY directory -> prunes the whole tree -> the
      #                 gate analyses nothing and still exits 0.
      #   -name 'a/b'   matches nothing (names have no separators) -> a silent
      #                 no-op that reads as working config.
      # Only bare directory NAMES are honoured; anything else is reported and
      # ignored. Reported, not silently dropped: an ignored entry is a config
      # error the operator has to see.
      case "$entry" in
        */*|*\\*|*'*'*|*'?'*|*'['*)
          echo "  ⚠️  $prune_file: ignoring invalid entry '$entry' (must be a bare directory name, no separators or glob metacharacters)" >&2
          continue
          ;;
        .|..)
          echo "  ⚠️  $prune_file: ignoring invalid entry '$entry'" >&2
          continue
          ;;
      esac

      echo "  ℹ️  pruning directory name '$entry' (from $prune_file)" >&2
      prune_args[${#prune_args[@]}]=-o
      prune_args[${#prune_args[@]}]=-name
      prune_args[${#prune_args[@]}]="$entry"
    done < "$prune_file"
  fi

  # #538: gitignored drill/review artifact dirs hold hundreds of non-product
  # .ps1 files (admin drills, Delphi review copies). Collecting them turned
  # G-LINT into an 800+ warning wall and made the pwsh gates unusable.
  find . \
    \( -type d \( \
      -name .git -o \
      -name node_modules -o \
      -name dist -o \
      -name coverage -o \
      -name .worktrees -o \
      -name .delphi-work -o \
      -name .workbuddy -o \
      -name .sprint-state -o \
      -name wrc-drill -o \
      -name .xp-gate -o \
      -name .vscode -o \
      -name .idea -o \
      -name .qoder -o \
      -path './plugins/claude-code/skills' -o \
      -path './plugins/opencode/skills' -o \
      -path './plugins/qoder/skills' -o \
      -path './src/npm-package/skills' -o \
      -path './src/npm-package/plugins' \
      "${prune_args[@]+"${prune_args[@]}"}" \
    \) -prune \) -o \
    \( -type f \( "${name_test[@]}" \) -print \) 2>/dev/null
}

_powershell_invocation() {
  local executable="$1"
  POWERSHELL_ARGS=(-NoProfile)
  case "${executable##*/}" in
    powershell.exe|powershell)
      POWERSHELL_ARGS[${#POWERSHELL_ARGS[@]}]=-ExecutionPolicy
      POWERSHELL_ARGS[${#POWERSHELL_ARGS[@]}]=Bypass
      ;;
  esac
  POWERSHELL_ARGS[${#POWERSHELL_ARGS[@]}]=-Command
}

_powershell_path_array() {
  local path
  local separator=""
  printf '@('
  for path in "$@"; do
    path=${path//\'/\'\'}
    printf "%s'%s'" "$separator" "$path"
    separator=","
  done
  printf ')'
}

run_static_analysis() {
  local PWSH
  PWSH=$(_detect_pwsh)
  if [ -n "$PWSH" ]; then
    local POWERSHELL_ARGS
    _powershell_invocation "$PWSH"
    echo "Running PSScriptAnalyzer static analysis on PowerShell scripts..."
    # Exit with non-zero if Error or Warning severity issues found
    local PSSA_RC=0
    local PSSA_OUT
    local scope_file=".xp-gate-powershell-analysis-paths"
    local analysis_targets=()
    local scope_missing=0

    # #571: repo-local analysis scope. Pester test files legitimately trip
    # dozens of rule warnings under the Pester execution model, so a whole-repo
    # scan either blocks every PowerShell commit or forces the rule set open —
    # both end in PowerShell not being gated at all. A repo may list its PRODUCT
    # scope (directories and/or single files, one per line, `#` comments) and
    # the SAME rules then apply to just that code.
    #
    # The load-bearing half is staleness: a listed path that no longer exists
    # means product code ESCAPED the gate (renamed, moved, or a new script added
    # without updating the file). That emits a reason so the pre-commit arm maps
    # it to WARN inside the scoring denominator, instead of silently analysing
    # less and reporting PASS. Same for a scope file with no usable entries.
    # Without the file the legacy whole-repo behavior is kept, so existing repos
    # are unaffected.
    if [ -f "$scope_file" ]; then
      local target_line
      local declared=0
      while IFS= read -r target_line; do
        target_line="${target_line%$'\r'}"
        # #578: a UTF-8 BOM (PowerShell 5.1's `Set-Content -Encoding UTF8` writes
        # one) glues itself to the FIRST line. On a path that manufactures a
        # nonexistent entry -- and since #576 that returns 3, so a perfectly valid
        # scope file would fail closed on every commit. On the '#' header it turns
        # a comment into a phantom path. Strip it before classifying.
        target_line="${target_line#$'\xEF\xBB\xBF'}"
        # Strip surrounding whitespace before classifying: a line of spaces is
        # not a path, and `case` alone would treat it as one — measured, a
        # whitespace-only line became an "analysis path not found" entry.
        target_line="${target_line#"${target_line%%[![:space:]]*}"}"
        target_line="${target_line%"${target_line##*[![:space:]]}"}"
        case "$target_line" in ''|'#'*) continue ;; esac
        declared=$((declared + 1))
        if [ -e "$target_line" ]; then
          # shellcheck disable=SC2004  # explicit index arithmetic on an array
          analysis_targets[${#analysis_targets[@]}]="$target_line"
        else
          scope_missing=$((scope_missing + 1))
          echo "  ℹ️  analysis path not found (skipped): $target_line"
          echo "XP_G1_REASON: analysis-path-missing:$target_line"
        fi
      done < "$scope_file"
      if [ "$declared" -eq 0 ]; then
        # The file exists but declares nothing: analysing zero paths would exit 0
        # and read as a clean PASS. A file whose entries are all MISSING takes
        # the per-entry branch above instead, so the two causes stay distinct.
        echo "XP_G1_REASON: analysis-paths-empty"
        echo "  ℹ️  $scope_file present but declares no paths - skipping analysis"
        return 3
      fi
    fi
    # Downstream hardening (ported): a scope file narrows the gate to product
    # code, but it must be analysed under a DECLARED rule set. With no
    # PSScriptAnalyzerSettings.psd1 the -Settings binding falls back to defaults,
    # so a repo that declared its scope silently swapped rule sets. Refuse the
    # run rather than grade against an unknown rule set.
    #
    # Mirrors the missing-module semantics (return 3 = fail closed upstream).
    if [ "${#analysis_targets[@]}" -gt 0 ] && [ ! -f "PSScriptAnalyzerSettings.psd1" ]; then
      echo "XP_G1_REASON: analysis-settings-missing:PSScriptAnalyzerSettings.psd1"
      echo "  ⚠️  $scope_file is in use but PSScriptAnalyzerSettings.psd1 is absent - refusing to analyse with an unknown rule set"
      return 3
    fi


    if [ "${#analysis_targets[@]}" -gt 0 ]; then
      # Scoped per-path run. -Path binds ONE string only (an array argument
      # throws "Cannot convert 'System.Object[]'..."), so each target is
      # analyzed separately and findings are aggregated.
      local target_array
      target_array=$(_powershell_path_array "${analysis_targets[@]}")
      PSSA_OUT=$("$PWSH" "${POWERSHELL_ARGS[@]}" "
        if (-not (Get-Module -ListAvailable -Name PSScriptAnalyzer)) {
          Write-Output 'PSSA_MODULE_MISSING'
          exit 0
        }
        # Non-terminating errors must become terminating: otherwise a broken
        # settings file or unreadable path yields an empty result set that LOOKS
        # like a clean pass.
        \$ErrorActionPreference = 'Stop'
        try { Import-Module PSScriptAnalyzer -ErrorAction Stop | Out-Null } catch { exit 3 }
        \$settings = Join-Path (Get-Location) 'PSScriptAnalyzerSettings.psd1'
        \$all = @()
        try {
          foreach (\$p in $target_array) {
            \$recurse = [System.IO.Directory]::Exists(\$p)
            if (Test-Path -LiteralPath \$settings) {
              \$all += @(Invoke-ScriptAnalyzer -Path \$p -Recurse:\$recurse -Severity Error,Warning -Settings \$settings -ErrorAction Stop)
            } else {
              \$all += @(Invoke-ScriptAnalyzer -Path \$p -Recurse:\$recurse -Severity Error,Warning -ErrorAction Stop)
            }
          }
        } catch {
          Write-Output ('PSSA_RUN_ERROR: ' + \$_.Exception.Message)
          exit 3
        }
        if (\$all) {
          \$all | Format-Table -AutoSize
          exit 1
        }
        exit 0
      " 2>&1) || PSSA_RC=$?
    else
      # #595: the unscoped path used to be a bare `-Path . -Recurse`, which walks
      # node_modules. In a repo with Playwright installed that analyses
      # playwright-core/bin/*.ps1 -- vendored files that use Write-Host and WMI
      # cmdlets by design, that `npm ci` overwrites, and that the author cannot
      # edit. G-LINT then blocked EVERY commit, permanently. A gate that can never
      # pass is not strict; it is one people learn to bypass.
      #
      # The adapter already had the right discovery: _find_powershell_files prunes
      # .git, node_modules, dist, coverage and the rest. The two paths disagreed
      # only because this one never called it. Now both use it, so "what this
      # adapter refuses to analyse" has one definition.
      # #620: no pattern means "every PowerShell source file", so .psm1 modules
      # are analysed too. This used to pass '*.ps1', which made a module-only repo
      # look empty and reported the emptiness as a pruning problem.
      #
      # Read into an ARRAY, one path per line. The previous shape captured the
      # list into a string and let word splitting expand it again, which silently
      # split any path containing a space. Reading line by line keeps the paths
      # intact; `mapfile` would do the same but is not guaranteed by the bash
      # versions this hook supports.
      local -a legacy_files=()
      while IFS= read -r _ps_file; do
        [ -n "$_ps_file" ] && legacy_files+=("$_ps_file")
      done < <(_find_powershell_files)
      if [ "${#legacy_files[@]}" -eq 0 ]; then
        # Nothing to analyse is NOT a pass: say so via the reason protocol the
        # module-missing branch uses, so it stays visible in the gate output.
        echo "XP_G1_REASON: no PowerShell files found outside the pruned directories"
        return 3
      fi
      local legacy_array
      legacy_array=$(_powershell_path_array "${legacy_files[@]}")
      PSSA_OUT=$("$PWSH" "${POWERSHELL_ARGS[@]}" "
        if (-not (Get-Module -ListAvailable -Name PSScriptAnalyzer)) {
          Write-Output 'PSSA_MODULE_MISSING'
          exit 0
        }
        \$ErrorActionPreference = 'Stop'
        try { Import-Module PSScriptAnalyzer -ErrorAction Stop | Out-Null } catch { exit 3 }
        \$settings = Join-Path (Get-Location) 'PSScriptAnalyzerSettings.psd1'
        \$results = @()
        try {
          foreach (\$p in $legacy_array) {
            if (Test-Path -LiteralPath \$settings) {
              \$results += @(Invoke-ScriptAnalyzer -Path \$p -Severity Error,Warning -Settings \$settings -ErrorAction Stop)
            } else {
              \$results += @(Invoke-ScriptAnalyzer -Path \$p -Severity Error,Warning -ErrorAction Stop)
            }
          }
        } catch {
          Write-Output ('PSSA_RUN_ERROR: ' + \$_.Exception.Message)
          exit 3
        }
        if (\$results) {
          \$results | Format-Table -AutoSize
          exit 1
        }
        exit 0
      " 2>&1) || PSSA_RC=$?
    fi

    printf '%s\n' "$PSSA_OUT"
    case "$PSSA_RC" in
      0)
        if printf '%s\n' "$PSSA_OUT" | grep -q 'PSSA_MODULE_MISSING'; then
          # #547 finding 2: the engine exists but its module does not. That is
          # NOT a pass -- nothing was analysed. The XP_G1_REASON protocol (the
          # one the java branch uses) turns this into a WARN that stays in the
          # scoring denominator instead of vanishing.
          echo "XP_G1_REASON: PSScriptAnalyzer module not installed (Install-Module PSScriptAnalyzer)"
          return 3
        fi
        # #576: a scope entry that vanished means product code may have ESCAPED
        # the gate. The reason line was emitted above, but pre-commit switches on
        # the RETURN CODE and only uses the reason for the message text -- so
        # returning 0 here made the reason dead weight and G-LINT printed
        # PASSED. Measured before this fix: "RETURN CODE = 0". The scan being
        # clean does not make an incomplete scope a pass.
        if [ "$scope_missing" -gt 0 ]; then
          echo "  ⚠️  $scope_missing scope entry(ies) did not exist - product code may have escaped the gate"
          return 3
        fi
        return 0
        ;;
      1)
        return 1   # real findings -> BLOCK upstream
        ;;
      3)
        # #576: the PowerShell fragment exits 3 when the scan itself raised. That
        # is "could not verify", not "found violations" -- pwsh would exit 1 for
        # findings, so mapping this to 1 would report an analysis crash as lint
        # errors. Surface the actual exception where the fragment captured one.
        echo "XP_G1_REASON: PSScriptAnalyzer raised an error during the run"
        printf '%s\n' "$PSSA_OUT" | grep '^PSSA_RUN_ERROR: ' | sed 's/^PSSA_RUN_ERROR: //' | head -3 | while IFS= read -r _ps_err; do
          echo "  ⚠️  $_ps_err"
        done
        return 2   # unusable -> fail closed upstream
        ;;
      *)
        echo "XP_G1_REASON: PSScriptAnalyzer run failed (exit $PSSA_RC)"
        return 2   # unusable -> fail closed upstream
        ;;
    esac
  else
    # #547 finding 4: previously `return 0`, i.e. "no PowerShell available"
    # was indistinguishable from "PowerShell is clean" -- a silent false pass on
    # a PowerShell commit. Return the not-available verdict so the caller can
    # WARN and record a reason.
    echo "PowerShell executable not found (probe: pwsh, powershell.exe, and the standard Windows install paths)"
    echo "XP_G1_REASON: pwsh not available (install PowerShell 7: https://aka.ms/powershell)"
    return 3
  fi
}

run_lint() {
  # PSScriptAnalyzer covers both static analysis and linting
  run_static_analysis
}

# Timeout guard for Pester runs.
# A hanging Pester test (e.g. a test that dot-sources a script whose body performs
# WMI/registry/scheduled-task scans) would otherwise block `git commit` forever.
# Default 300s, override via XP_GATE_POWERSHELL_TEST_TIMEOUT_S.
# #599: ONE helper, TWO budgets. The instrumented coverage run enables
# CodeCoverage, so instrumentation alone costs more than a plain run: a shared
# 300s budget is not the same headroom for both. The caller passes its default
# explicitly and the timeout message names the variable that actually governs it,
# otherwise a budget shortfall gets reported as "a test is hanging" and the
# reader is sent to the wrong place.
_pester_timeout() {
  local budget_var="$1"
  local default_s="${2:-300}"
  local effective_s
  if [ "$budget_var" = "XP_GATE_POWERSHELL_COVERAGE_TIMEOUT_S" ]; then
    effective_s="${XP_GATE_POWERSHELL_COVERAGE_TIMEOUT_S:-$default_s}"
  else
    effective_s="${XP_GATE_POWERSHELL_TEST_TIMEOUT_S:-$default_s}"
  fi
  # Prefer GNU timeout (Git Bash / Linux). On Windows where `timeout` resolves to
  # the native timeout.exe, fall back to running without a hard timeout.
  if command -v timeout >/dev/null 2>&1 && timeout --version 2>/dev/null | grep -qi "coreutils"; then
    timeout "${effective_s}s" "${@:3}"
  else
    "${@:3}"
  fi
}

run_tests() {
  local PWSH
  PWSH=$(_detect_pwsh)
  if [ -z "$PWSH" ]; then
    echo "PowerShell not available, skipping PowerShell tests"
    echo "XP_GATE_TESTS_SKIPPED"
    return 0
  fi

  local POWERSHELL_ARGS
  _powershell_invocation "$PWSH"

  local test_files=()
  local discovery_file
  local path
  local test_paths
  discovery_file=$(mktemp)
  _find_powershell_files "*.Tests.ps1" > "$discovery_file"
  while IFS= read -r path; do
    test_files[${#test_files[@]}]="$path"
  done < "$discovery_file"
  rm -f "$discovery_file"
  if [ "${#test_files[@]}" -gt 0 ]; then
    test_paths=$(_powershell_path_array "${test_files[@]}")
    echo "Running Pester tests..."
_pester_timeout "XP_GATE_POWERSHELL_TEST_TIMEOUT_S" "${XP_GATE_POWERSHELL_TEST_TIMEOUT_S:-300}" "$PWSH" "${POWERSHELL_ARGS[@]}" "
      \$results = Invoke-Pester -Path $test_paths -PassThru
      if (\$results.FailedCount -gt 0) {
        Write-Host \"FAILED: \$(\$results.FailedCount) test(s)\"
        exit 1
      }
      Write-Host \"PASSED: \$(\$results.PassedCount) test(s)\"
      exit 0
    "
    local run_exit=$?
    if [ "$run_exit" = "124" ]; then
  echo "⚠️  Pester tests TIMED OUT after ${XP_GATE_POWERSHELL_TEST_TIMEOUT_S:-300}s (XP_GATE_POWERSHELL_TEST_TIMEOUT_S; may be hanging)."
      echo "    A test may be blocking on a system call (WMI/registry/scheduled-task)."
      echo "    Fix the hanging test, or set XP_GATE_POWERSHELL_TEST_TIMEOUT_S to a higher value."
      return 1
    fi
    return $run_exit
  else
    echo "No Pester tests found"
    echo "XP_GATE_TESTS_SKIPPED"
    return 0
  fi
}

run_coverage() {
  local PWSH
  PWSH=$(_detect_pwsh)
  if [ -z "$PWSH" ]; then
    echo "PowerShell not available, skipping PowerShell coverage"
    return 0
  fi

  local POWERSHELL_ARGS
  _powershell_invocation "$PWSH"

  local test_files=()
  local source_files=()
  local discovery_file
  local path
  local test_paths
  local coverage_paths
  discovery_file=$(mktemp)
  _find_powershell_files "*.Tests.ps1" > "$discovery_file"
  # Discovery is line-delimited; filenames containing newlines are unsupported.
  while IFS= read -r path; do
    test_files[${#test_files[@]}]="$path"
  done < "$discovery_file"
  if [ "${#test_files[@]}" -gt 0 ]; then
    _find_powershell_files "*.ps1" | grep -v '\.Tests\.ps1$' > "$discovery_file"
    while IFS= read -r path; do
      source_files[${#source_files[@]}]="$path"
    done < "$discovery_file"
    rm -f "$discovery_file"

    # Optional project-level exclusions. Some scripts cannot be instrumented or
    # exercised by a unit-test runner at all (e.g. a bootstrap script whose Main
    # ends in `exit`, which terminates the Pester host when invoked in-process).
    # Counting them as 0% coverage permanently caps the achievable percentage and
    # makes the threshold unsatisfiable no matter how good the suite is.
    # Format: one glob per line in .xp-gate-powershell-coverage-ignore
    local ignore_file=".xp-gate-powershell-coverage-ignore"
    if [ -f "$ignore_file" ]; then
      local filtered=()
      local src
      for src in "${source_files[@]}"; do
        local skip=0
        local pat
        # Discovery yields paths like "./setup.ps1"; match the pattern against the
        # raw path AND the "./"-stripped form so a plain "setup.ps1" glob works.
        local src_norm="${src#./}"
        while IFS= read -r pat; do
          # skip blanks and comments
          case "$pat" in ''|'#'*) continue ;; esac
          local pat_norm="${pat#./}"
          # shellcheck disable=SC2254
          case "$src" in $pat|$pat_norm) skip=1; break ;; esac
          # shellcheck disable=SC2254
          case "$src_norm" in $pat_norm) skip=1; break ;; esac
        done < "$ignore_file"
        if [ "$skip" -eq 0 ]; then
          filtered[${#filtered[@]}]="$src"
        else
          echo "  ℹ️  Coverage exclusion matched: $src"
        fi
      done
      # Assign back unconditionally: when EVERY source file matched an
      # exclusion, `filtered` is empty and the check below must see 0 to skip
      # coverage. Only assigning on >0 silently ignored a full exclusion.
      # (Empty-array guards keep this bash-3.2 / `set -u` safe.)
      if [ "${#filtered[@]}" -gt 0 ]; then
        source_files=("${filtered[@]}")
      else
        source_files=()
      fi
    fi

    if [ "${#source_files[@]}" -eq 0 ]; then
      echo "No PowerShell source files left after exclusions, skipping coverage"
      return 0
    fi

    test_paths=$(_powershell_path_array "${test_files[@]}")
    coverage_paths=$(_powershell_path_array "${source_files[@]}")
    echo "Running Pester with code coverage..."
    # Pester 5 requires the modern configuration object: `-Path ... -CodeCoverage ...`
    # is the deprecated Pester 4 parameter set and fails outright on Pester 5.x
    # ("cannot resolve parameter set"). Using it silently produced no coverage.xml,
    # which the pre-commit hook then reported as an unparseable/zero result.
_pester_timeout "XP_GATE_POWERSHELL_COVERAGE_TIMEOUT_S" "${XP_GATE_POWERSHELL_COVERAGE_TIMEOUT_S:-900}" "$PWSH" "${POWERSHELL_ARGS[@]}" "
      \$cfg = New-PesterConfiguration
      \$cfg.Run.Path = $test_paths
      \$cfg.CodeCoverage.Enabled = \$true
      \$cfg.CodeCoverage.Path = $coverage_paths
      \$cfg.CodeCoverage.OutputFormat = 'JaCoCo'
      \$cfg.CodeCoverage.OutputPath = (Join-Path (Get-Location) 'coverage.xml')
      \$cfg.Run.PassThru = \$true
      \$results = Invoke-Pester -Configuration \$cfg
      \$pct = [math]::Round(\$results.CodeCoverage.CoveragePercent, 1)
      Write-Host \"Coverage: \$pct%\"
      exit 0
    " 2>&1
    local cov_exit=$?
    if [ "$cov_exit" = "124" ]; then
  echo "⚠️  Pester coverage TIMED OUT after ${XP_GATE_POWERSHELL_COVERAGE_TIMEOUT_S:-900}s (XP_GATE_POWERSHELL_COVERAGE_TIMEOUT_S; instrumentation costs more than a plain run - raise this rather than suspecting a hang)."
      return 1
    fi
    return $cov_exit
  else
    rm -f "$discovery_file"
    echo "No Pester tests found for coverage measurement"
    return 0
  fi
}
