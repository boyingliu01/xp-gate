#!/usr/bin/env bash

# Gate 1 TypeScript static analysis — the single place that decides HOW a project
# is type-checked (#436).
#
# NOT incremental (deliberately, #534): TypeScript type-checking cannot be
# reduced to "staged files only". `tsc` has no single-file check mode — it must
# resolve the whole module graph to report a file's real type errors, so
# type-checking only the changed files would silently miss "changing B.ts breaks
# an unchanged caller in A.ts". Pre-commit therefore runs the project's full
# typecheck (`npm run typecheck` / `npx tsc --noEmit`) every commit. This is the
# CORRECTNESS-preserving exception to xp-gate's incremental rule: lint (ESLint /
# Biome) IS incremental (staged files / --staged), but type-check stays full
# because incremental type-checking would be wrong, not just slower.
#
# Before this file, `githooks/pre-commit` and `githooks/adapters/typescript.sh` each
# hardcoded `npx tsc --noEmit`. Plain tsc cannot resolve `.vue` single-file
# components, so every `import X from './Foo.vue'` became a TS2307 and a Vue project
# whose own `vue-tsc --noEmit` run is clean was blocked on every commit. Because
# pre-commit runs under `set -o pipefail`, those false findings really did block.
#
# Resolution order:
#   1. GATE_TS_TYPECHECK_CMD        explicit override, same precedent as SKIP_VERSION_CHECK
#   2. package.json scripts.typecheck
#   3. package.json scripts.type-check (the name create-vue generates)
#   4. `npx tsc --noEmit --skipLibCheck` — the pre-#436 behavior, unchanged
#
# Return codes follow the gate exit-code contract: 0 clean, 1 findings, 2 checker
# unavailable (a tool failure must never be read as "no type errors").

resolve_typecheck_command() {
  if [ -n "${GATE_TS_TYPECHECK_CMD:-}" ]; then
    printf '%s' "$GATE_TS_TYPECHECK_CMD"
    return 0
  fi

  [ -f "package.json" ] || return 1
  command -v node >/dev/null 2>&1 || return 1

  local declared_script
  declared_script=$(node -e '
    let pkg;
    try {
      pkg = JSON.parse(require("fs").readFileSync("package.json", "utf8"));
    } catch {
      process.exit(0);
    }
    const scripts = (pkg && pkg.scripts) || {};
    if (scripts.typecheck) process.stdout.write("typecheck");
    else if (scripts["type-check"]) process.stdout.write("type-check");
  ' 2>/dev/null) || return 1

  [ -n "$declared_script" ] || return 1

  printf 'npm run %s' "$declared_script"
  return 0
}

# Runs tsc, preferring the locally installed compiler over npx.
#
# `npx tsc --version` measured 1941 ms here against 234 ms for
# `node node_modules/typescript/bin/tsc --version` -- identical output, 1.7 s of
# package resolution in between. typecheck.sh called `npx tsc` at five sites and
# a single commit reaches several of them, so the whole typecheck half of Gate 1
# paid that toll repeatedly. pre-commit:4324-4345 already made exactly this
# change for archlint ("measured: 1909 ms via npx vs 319 ms direct"); typecheck
# never got it.
#
# npx stays as the fallback so a consumer repo with no local install behaves
# exactly as before. Nothing is cached: resolving a path is a couple of `test -f`
# calls, and a cache would have to be invalidated whenever node_modules changes.
_tsc_command() {
  if [ -f "node_modules/typescript/bin/tsc" ] && command -v node >/dev/null 2>&1; then
    node "node_modules/typescript/bin/tsc" "$@"
    return $?
  fi
  # The fallback stays a real `npx` call. Rewording this line into a recursive
  # _tsc_command call is a stack overflow, not a fallback.
  npx tsc "$@"
}

# True when the project's resolved tsconfig already puts a test file in the
# program, so the #293 extra pass has nothing left to add.
#
# This used to be `_tsc_command --noEmit --skipLibCheck --listFiles | grep ...`,
# which is a FULL second compile of the project — measured 4.07 / 4.87 / 8.93 s
# across three samples on a 688-file project — spent only to learn a fact about
# the config file. `--showConfig` prints the resolved `files` list from the config
# alone: 0.09 / 0.15 / 0.09 s in the same three samples, same answer.
#
# ONLY the `files` array may be searched. `--showConfig` echoes `include` AND
# `exclude` as well, and `exclude` is where the standard
# `"exclude": ["src/**/__tests__/**"]` lives — so a grep over the whole document
# finds the word `__tests__` in the very config that EXCLUDES test files, answers
# "already covered", and silently skips the #293 pass. Measured 2026-12-16: that
# is exactly how gate-1-tsc-test-files' two adapter cases went red, and it is the
# probe-false-positive failure this repository keeps cataloguing — the check
# "passed" while inspecting the opposite of what it claimed.
#
# The awk range stops at the array's closing bracket, so an empty `"files": []`
# (one line) yields no paths and the extra pass still runs. That is the safe
# direction: a config tsc cannot describe keeps the check, it does not skip it.
#
# Pipefail, measured 2026-12-17: pre-commit runs with `set -o pipefail`, and
# the original shape ended in `grep -q` — which exits on the FIRST match and
# closes the pipe while awk is still writing. awk takes SIGPIPE, pipefail
# reports 141, and run_test_file_pass reads any non-zero as "tests NOT
# covered". The redundant temp pass then ran, DELETED the project's `exclude`,
# and compiled generated copies the project deliberately excludes — every
# commit touching a TS/JS file was blocked with type errors that existed only
# in the generated `src/npm-package/plugins/dsh/` mirror (no node_modules
# there), while the project's own typecheck was green. The probe answered for a
# reason unrelated to what it claims, which is the failure family this
# repository catalogues; the pipeline below therefore has no early-exit
# consumer left to break — capture first, let awk consume ALL of it, and put
# the verdict in awk's END block. Pinned by gate-1-tsc-test-files'
# "_tsconfig_covers_test_files answers 0 under pipefail" case, whose
# 2000-file fixture exists to keep the race honest.
_tsconfig_covers_test_files() {
  local shown
  shown=$(_tsc_command --noEmit --skipLibCheck --showConfig 2>/dev/null) || return 1
  # The END verdict assumes showConfig's document carries ONE "files" array:
  # the scan opens at that key and closes at its first `]`, and `found` stays
  # sticky afterwards. A path containing `]` would close the range early --
  # that misses a covered test file and falls into the "not covered" branch.
  # That branch is safe only RELATIVE to a silent PASS: it runs the redundant
  # extra pass, and before the pipefail fix this was exactly the mis-answer
  # whose temp config deleted `exclude` and false-blocked on the generated
  # mirror (see the header; walkthrough R4-FC-10 corrects an earlier comment
  # that called this merely "safe").
  #
  # The pipe itself remains, and its safety rests on awk DRAINING its input
  # before the END block runs: a future early `exit` in this awk, or a
  # re-added `grep -q`, would put SIGPIPE/141 back under pipefail. The bats
  # case in gate-1-tsc-test-files pins today's behaviour; change this pipeline
  # and that case is the contract you must keep green (walkthrough R2-C3).
  printf '%s\n' "$shown" | awk '
    /^[[:space:]]*"files"[[:space:]]*:/ { inside = 1 }
    inside && /__tests__\/|\.test\.ts|\.spec\.ts/ { found = 1 }
    inside && /\]/ { inside = 0 }
    END { exit found ? 0 : 1 }'
}

# The #293 extra pass: projects commonly exclude test files from tsconfig.json, so
# their type errors accumulate silently. Only meaningful for the tsc fallback —
# a project checker covers the files its own config declares.
run_test_file_pass() {
  if _tsconfig_covers_test_files; then
    return 0
  fi

  local test_pass_exit=0
  if [ -f "tsconfig.tests.json" ]; then
    echo "Checking test files with tsconfig.tests.json..."
    _tsc_command --noEmit --project tsconfig.tests.json 2>&1 | head -30
    test_pass_exit=${PIPESTATUS[0]}
  else
    echo "Checking test files for type errors..."
    local temp_tsconfig=".tsconfig.withtests.json"
    # `exclude` and `include` do NOT accept the same globs. TypeScript allows a
    # trailing `**` in `exclude` but rejects it in `include` with TS5010
    # ("File specification cannot end in a recursive directory wildcard").
    #
    # This block used to push `src/**/__tests__/**` -- copied from the exclude
    # list, where it is legal and common -- into `include`. The generated config
    # was therefore ALWAYS invalid, and tsc aborted before checking a single
    # file. Every commit in a project with the standard
    #
    #     "exclude": ["src/**/__tests__/**", ...]
    #
    # was blocked with "❌ TYPE ERRORS in test files" while its code was clean.
    # A checker that cannot run was reporting as if it had run and found
    # problems -- the failure mode this whole gate exists to remove.
    #
    # `src/**/__tests__/*` reaches the same files and is a legal include form.
    node -e "
      const cfg = JSON.parse(require('fs').readFileSync('tsconfig.json','utf8'));
      delete cfg.exclude;
      cfg.include = cfg.include || ['src/**/*'];
      cfg.include.push('src/**/__tests__/*','src/**/*.test.ts','src/**/*.spec.ts');
      require('fs').writeFileSync('$temp_tsconfig', JSON.stringify(cfg, null, 2));
    " 2>/dev/null
    local tsc_out tsc_exit
    tsc_out=$(_tsc_command --noEmit --project "$temp_tsconfig" --skipLibCheck 2>&1)
    tsc_exit=$?
    # The shared verdict below reads test_pass_exit; both tsc branches must feed
    # it or this one silently inherits whatever the previous branch left behind.
    test_pass_exit=$tsc_exit
    printf '%s\n' "$tsc_out" | head -30
    rm -f "$temp_tsconfig"
    # Distinguish "tsc evaluated the project and found type errors" from "tsc
    # rejected the config we generated and evaluated nothing". The verdict
    # contract requires those to be different states; conflating them spends the
    # user's time on our config and hides the real answer.
    #
    # Measured: with an INVALID config, tsc still checks every file it can see
    # and reports real errors ALONGSIDE the config complaint. So a TS5xxx line
    # alone does not mean "nothing was checked" -- it means nothing was checked
    # only when it is the ONLY thing reported. Which is why the test below is
    # "config error AND no type error", not "config error".
    if [ "$tsc_exit" -ne 0 ] && printf '%s\n' "$tsc_out" | grep -qE 'TS5[0-9][0-9][0-9]'; then
      # grep -E has no negative lookahead, so count instead of excluding:
      # every diagnostic is `error TS<digits>`, and a 5xxx code is a
      # configuration complaint rather than a type finding. If the totals match,
      # the only thing tsc said was "your config is bad".
      local all_err code_err
      all_err=$(printf '%s\n' "$tsc_out" | grep -cE 'error TS[0-9]+')
      code_err=$(printf '%s\n' "$tsc_out" | grep -cE 'error TS5[0-9][0-9][0-9]')
      if [ "$all_err" -gt 0 ] && [ "$all_err" -eq "$code_err" ]; then
        echo ""
        echo "⚠️  Gate 1: the generated test tsconfig was rejected by tsc — test files NOT checked."
        echo "   This is a defect in xp-gate's test-file pass, not in your code."
        return 2
      fi
    fi
  fi

  if [ "$test_pass_exit" -ne 0 ]; then
    echo ""
    echo "❌ BLOCKED - TYPE ERRORS in test files"
    echo "Your project's tsconfig.json excludes test files from type checking."
    echo "Add a tsconfig.tests.json to customise test file checking."
    return 1
  fi
  return 0
}

# Shared-check reuse contract (three-layer model).
#
# When the orchestrator runs gate-1 for a scenario, the `tsc` check may already
# have executed this run (declared via `consumes`). The orchestrator hands the
# result path through `XP_GATE_TSC_RESULT`. When that file exists and has a
# valid status the typecheck result is read instead of spawning tsc again, so
# one run compiles at most once.
#
# Only `clean` and `findings` are usable results; `error`/`tool_missing` keep
# the fail-closed exit contract (2). A missing/invalid file falls back to a
# real typecheck, never to a pass.
_xp_gate_tsc_shared_result() {
  [ -n "${XP_GATE_TSC_RESULT:-}" ] && [ -f "$XP_GATE_TSC_RESULT" ] || return 1
  local status
  status=$(node -e '
    try {
      const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(r && r.status || ""));
    } catch { process.stdout.write(""); }
  ' "$XP_GATE_TSC_RESULT" 2>/dev/null) || return 1
  case "$status" in
    clean)  return 0 ;;
    findings) return 1 ;;
    *)      return 2 ;;
  esac
}

run_typescript_typecheck() {
  if [ -n "${XP_GATE_TSC_RESULT:-}" ] && [ -f "$XP_GATE_TSC_RESULT" ]; then
    if _xp_gate_tsc_shared_result; then
      echo "✅ PASSED - TypeScript typecheck (shared run result)."
      return 0
    elif [ $? -eq 1 ]; then
      echo "❌ BLOCKED - TYPE ERRORS detected (shared run result)."
      return 1
    else
      echo "ℹ️  SKIP - shared TypeScript typecheck result was not usable; rerunning."
    fi
  fi
  if ! command -v npx >/dev/null 2>&1; then
    echo "ℹ️  SKIP - npx not available (no TypeScript checker)"
    return 2
  fi

  local project_checker
  if project_checker=$(resolve_typecheck_command); then
    # Word-split deliberately on the command name only: `npm run <script>` from
    # package.json, or a user-set GATE_TS_TYPECHECK_CMD. Never a path list.
    local checker_argv=()
    read -r -a checker_argv <<< "$project_checker"
    echo "Running project typecheck (${project_checker})..."
    # #949: no inherited GIT_DIR. The checker is the project's own command and may
    # shell out to git; it must see the project, not the hook's repository.
    if declare -F xp_gate_without_git_context >/dev/null 2>&1; then
      xp_gate_without_git_context "${checker_argv[@]}" 2>&1 | head -30
    else
      "${checker_argv[@]}" 2>&1 | head -30
    fi
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
      echo ""
      echo "❌ BLOCKED - TYPE ERRORS detected by the project's own typecheck script"
      echo "Fix the type errors above before committing."
      return 1
    fi
    echo "✅ PASSED - project typecheck."
    return 0
  fi

  # Verify tsc is the real compiler (npx may fetch the deprecated tsc@2.0.4 placeholder).
  local tsc_version
  tsc_version=$(_tsc_command --version 2>&1)
  if ! echo "$tsc_version" | grep -q "Version"; then
    echo "ℹ️  SKIP - tsc not properly installed ($tsc_version)"
    echo "Install typescript (npm install typescript --save-dev) for type checking."
    return 2
  fi

  if [ ! -f "tsconfig.json" ]; then
    echo "ℹ️  SKIP - tsconfig.json not found (no TypeScript project config)"
    return 2
  fi

  echo "Running TypeScript static analysis ($tsc_version)..."
  _tsc_command --noEmit --skipLibCheck 2>&1 | head -30
  if [ "${PIPESTATUS[0]}" -ne 0 ]; then
    echo ""
    echo "❌ BLOCKED - TYPE ERRORS detected"
    echo "Fix the type errors above before committing."
    return 1
  fi
  echo "✅ PASSED - TypeScript static analysis."

  if [ -d "src/__tests__" ] || [ -d "src/tests" ] || [ -d "tests" ] || [ -d "__tests__" ]; then
    run_test_file_pass || return 1
  fi
  return 0
}
