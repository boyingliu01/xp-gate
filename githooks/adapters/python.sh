#!/usr/bin/env bash

# Python adapter for quality gates
# Tools: mypy, ruff/flake8, pytest, import-linter (architecture)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# #597: the library can be beside the adapters or one level up, depending on how
# the package was installed:
#   global install   ~/.config/xp-gate/adapters/adapter-common.sh   (inside)
#   npm package      src/npm-package/adapters/../adapter-common.sh  (above)
# The old single "$SCRIPT_DIR/../adapter-common.sh" only ever matched the second,
# so in the global layout the library never loaded - and "2>/dev/null || true"
# made that indistinguishable from success, leaving every shared function
# undefined with no warning.
for _ac_candidate in \
  "$SCRIPT_DIR/adapter-common.sh" \
  "$SCRIPT_DIR/../adapter-common.sh"; do
  if [ -f "$_ac_candidate" ]; then
    # shellcheck source=/dev/null
    source "$_ac_candidate"
    break
  fi
done
unset _ac_candidate

# A mypy target must exist AND actually contain .py files: a bare directory
# check lets through TS repos' src/ (mypy exits 2 with "There are no .py[i]
# files in directory" — #513 R1 expert-B reproduction), and a file check
# alone would accept empty shell directories. Supports files too, so a
# scope declaration may name a single .py file.
_mypy_target_usable() {
  [ -e "$1" ] || return 1
  # SC2143: the exit status IS the answer, so `grep -q` -- it also stops at the
  # first hit instead of buffering every match in a large target. No `-print`
  # needed either: grep only needs to know that a line exists.
  find "$1" -name '*.py' 2>/dev/null | grep -q .
}

run_static_analysis() {
  # NOTE: require_tool mypy runs AFTER target resolution, not here (#513 R2
  # expert-C): a repo with no type surface AND no mypy installed must reach
  # the SKIP branch (nothing to check) instead of false-BLOCKing on the
  # missing tool. The tool is only required when there is something to check.

  # 口径 = CI type job（.github/workflows/ci.yml:43-45）的目录集合（src/、
  # scripts/），并按调用方式对齐：**逐目录单独调用**（#513 R1 专家 B 实测：
  # 合并为 `mypy src scripts` 一次跑，src/util.py 与 scripts/util.py 同名时
  # 报 "Duplicate module named" exit 2，而 CI 分开跑各自 exit 0）。
  # 为什么不能写 `mypy .`：`.` 会递归扫到两类文件，而它们在仓库里从未被声明为
  # 门禁面，CI 也从不检查：
  #   ① 根目录一次性调研/演示脚本（fetch_*.py、demo_*.py、validate_*.py 等）——
  #      `[tool.ruff] exclude`（pyproject.toml:217-238）已逐文件把它们列为"历史产物，
  #      从未被 `ruff check src/ tests/` 覆盖"，mypy 侧却没有对应排除；
  #   ② `tests/` —— CI 只跑 `mypy src/` 与 `mypy scripts/`，测试域的类型问题
  #      没有任何门禁核对过。
  # 两份清单不一致的后果是钩子恒红且与本仓任何真实缺陷无关：实测 `mypy .` 87 条
  # error（本机），而 `mypy src/`（136 files）与 `mypy scripts/`（42 files）各自
  # exit 0。即当时钩子会阻断**任何**提交，包括纯文档改动。
  # 处置是让钩子对齐已声明的 CI 口径，而不是给那 87 处补注解——补注解既不在声明
  # 口径内，又会顺手动几十个无关文件（含 tests/）。
  # 口径一致性由仓库侧 BATS 测试双向锁住：
  # githooks/__tests__/adapter-mypy-pester-scope.test.bats（含"适配器里不得再
  # 出现裸 mypy ."），防止 `mypy .` 被写回来时无人报警。
  #
  # #513：上述 `src/`+`scripts/` 是"单一仓库的 CI 声明面"，不能当成所有 Python
  # 仓库的布局硬编码——无 src/ 的仓库（如 skill-cert 的 engine/ 布局）会得到
  # `mypy: can't read file 'src'` 而对任何 .py 提交恒 BLOCK，违反本项目
  # "门禁无法运行 → SKIP 而非 BLOCK" 规范。口径回归"按仓库声明"三级解析：
  #   ① 仓库根 `.xp-gate-mypy-scope`（每行一个目录；支持整行或行内 # 注释）
  #      存在则为其权威声明，声明条目同样过 usable 守卫（缺失/无 .py → WARN 跳过）；
  #   ② 否则仅对 usable 的默认目录（src/、scripts/）执行；
  #   ③ 两者皆无（或声明为空）→ 打印提示并 exit 0，绝不把 mypy 空跑一次。
  echo "Running Python static analysis (mypy)..."
  local -a MYPY_TARGETS=()
  local _mypy_declared=0
  if [ -f .xp-gate-mypy-scope ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%%#*}"
      line="${line#"${line%%[![:space:]]*}"}"
      line="${line%"${line##*[![:space:]]}"}"
      [ -z "$line" ] && continue
      _mypy_declared=1
      if _mypy_target_usable "$line"; then
        MYPY_TARGETS+=("$line")
      else
        echo "  ⚠ mypy scope: declared target '$line' does not exist or contains no .py files — skipped"
      fi
    done < .xp-gate-mypy-scope
    echo "  scope: .xp-gate-mypy-scope declaration"
    if [ "${#MYPY_TARGETS[@]}" -eq 0 ]; then
      if [ "$_mypy_declared" -eq 1 ]; then
        echo "  ⚠ mypy: .xp-gate-mypy-scope has no usable target (all missing or without .py files) — skipping"
      else
        echo "  ⚠ mypy: .xp-gate-mypy-scope is present but empty (comments/blank lines only) — skipping"
      fi
      return 0
    fi
  else
    if [ -d src ] && _mypy_target_usable src; then
      MYPY_TARGETS+=(src)
    fi
    if [ -d scripts ] && _mypy_target_usable scripts; then
      MYPY_TARGETS+=(scripts)
    fi
    if [ "${#MYPY_TARGETS[@]}" -eq 0 ]; then
      echo "  ℹ️  mypy: repo declares no type surface (no .xp-gate-mypy-scope; src/ scripts/ absent or without .py files) — skipping"
      echo "      if this repo does have a type surface, declare it: create .xp-gate-mypy-scope (one directory per line)"
      return 0
    fi
  fi
  # #534: engine selection. mypy is ALWAYS the authoritative engine (determinism —
  # ty is an alpha, ~70% spec conformance, config-incompatible). ty is used ONLY
  # as an explicit opt-in accelerator when XP_GATE_TY=1 AND `ty` is installed:
  #   - XP_GATE_TY=1 + ty present  -> `ty check <target>` (ty's CLI is `ty check`,
  #     not `ty`; exit 1 = type errors -> BLOCK, exit 2 = config/CLI error -> SKIP)
  #   - XP_GATE_TY=1 + ty missing   -> SKIP (return 0), never BLOCK: the opt-in
  #     path must not route through require_tool mypy and false-block a repo that
  #     opted into ty but lacks mypy (Delphi R1 Critical).
  #   - XP_GATE_TY unset            -> pure mypy (authoritative), unchanged.
  # Scope semantics (.xp-gate-mypy-scope / src/ scripts/) are engine-independent
  # and preserved verbatim below.
  local _engine=mypy
  if [ "${XP_GATE_TY:-}" = "1" ]; then
    if command -v ty >/dev/null 2>&1; then
      _engine=ty
      echo "  ⚙  engine: ty (Rust, explicit opt-in via XP_GATE_TY=1) — mypy remains the default"
    elif command -v mypy >/dev/null 2>&1; then
      # ty opted in but missing; mypy present -> fall back to the authoritative
      # engine with a warning (never silently drop the type gate, #534 R2 arch).
      echo "  ⚠ ty requested (XP_GATE_TY=1) but not installed — falling back to mypy"
    else
      echo "  ⚠ ty opted in via XP_GATE_TY=1 but neither ty nor mypy is installed — SKIPPING type check (no BLOCK)"
      echo "    install: pip install mypy, or pip install ty (alpha)"
      return 0
    fi
  fi
  # require_tool mypy only on the authoritative (mypy) engine path: when the
  # user opted into ty, a missing mypy must NOT false-BLOCK (Delphi R1 Critical).
  if [ "$_engine" = "mypy" ]; then
    require_tool mypy "mypy" || return 1
  fi
  local _mypy_rc=0
  local _mypy_t
  for _mypy_t in "${MYPY_TARGETS[@]}"; do
    if [ "$_engine" = "ty" ]; then
      # ty's CLI is `ty check <path>`, not `ty <path>`. Bare `ty`/`ty check .`
      # without targets would recurse the whole tree (== the anti `mypy .`
      # guard #501/#513): targets are always explicit here. Capture ty's own
      # exit code and diagnostics via a temp file (never discard them): a BLOCK
      # with no reason is undebuggable, and a pipe `| head` would lose the code.
      local _ty_rc=0
      local _ty_tmp
      _ty_tmp="$(mktemp)"
      ty check "$_mypy_t" > "$_ty_tmp" 2>&1 || _ty_rc=$?
      if [ "$_ty_rc" -eq 2 ]; then
        echo "  ⚠ ty exited $_ty_rc on target '$_mypy_t' (config/CLI error) — SKIPPING, not blocking"
        head -30 "$_ty_tmp"
      elif [ "$_ty_rc" -ne 0 ]; then
        echo "  ty report for '$_mypy_t' (exit $_ty_rc):"
        head -30 "$_ty_tmp"
        _mypy_rc=1
      fi
      rm -f "$_ty_tmp"
    else
      mypy "$_mypy_t" || _mypy_rc=1
    fi
  done
  return $_mypy_rc
}

run_lint() {
  if command -v ruff >/dev/null 2>&1; then
    echo "Running Python linting (ruff)..."
    ruff check .
    return $?
  elif command -v flake8 >/dev/null 2>&1; then
    echo "Running Python linting (flake8)..."
    flake8 .
    return $?
  else
    echo "⚠ No Python linter available (ruff or flake8 required)"
    return 0
  fi
}

# REMOVED in #688: run_architecture()
# Never invoked -- its only would-be caller, route_to_adapter(), had no callers
# either. G-ARCH implements import-linter in pre-commit (grep "import-linter"),
# and more thoroughly: it detects 4 config carriers instead of the 2 checked
# here, and BLOCKs on a missing lint-imports rather than `|| return 0` passing.
# See githooks/adapter-common.sh for the full rationale.

# Judge a pytests run by its OUTPUT, not only its exit code.
#
# A suite that collects nothing exits 0, and so does a collection that "passed".
# Without these three checks, "no tests ran" and "modules not importable" are both
# indistinguishable from a green run -- the failure mode this adapter exists to stop.
#
# Reads PYTEST_OUTPUT from the caller and prints the reason it failed.
# Returns 0 when the output looks like a real verdict, 1 when it does not.
judge_pytest_output() {
  # Check for collection errors (ModuleNotFoundError / ImportError)
  if echo "$PYTEST_OUTPUT" | grep -qi "ModuleNotFoundError\|ImportError"; then
    echo "❌ Python test collection errors detected — modules not importable"
    echo "   Fix: Run 'pip install -e .' or set PYTHONPATH=."
    return 1
  fi

  # Check if no tests were actually collected
  if echo "$PYTEST_OUTPUT" | grep -q "collected 0 items\|no tests ran"; then
    echo "❌ No tests were collected — nothing actually ran"
    return 1
  fi

  # Check for errors in summary line (e.g. "3 errors")
  # `sed`, not `grep -oP`: -P is a GNU extension that BSD/macOS grep and BusyBox (Alpine)
  # do not have, and a missing flag here FAILS THE HOOK rather than the check -- the gate
  # would block every commit on those platforms for a reason unrelated to the code.
  ERROR_COUNT=$(printf '%s\n' "$PYTEST_OUTPUT" | sed -n 's/.*\([0-9][0-9]*\) error.*/\1/p' | head -1)
  if [ -n "$ERROR_COUNT" ] && [ "$ERROR_COUNT" -gt 0 ]; then
    echo "❌ $ERROR_COUNT test collection/execution errors detected"
    return 1
  fi
  return 0
}

run_tests() {
  require_tool pytest "pytest" || return 1

  echo "Running Python tests..."
  # Skip e2e tests by default in pre-commit (require live API + network)
  # #516: pytest-xdist parallel when available, serial fallback otherwise.
  # Unquoted expansion is intentional (multi-word arg list): the helper
  # returns `-n auto --dist loadfile` as SEPARATE words, or an empty string
  # for a serial fallback. Quoting would collapse it into one bogus argument.
  # shellcheck disable=SC2046
  PYTEST_OUTPUT=$(pytest $(python_xdist_args) --exitfirst --tb=short -m "not e2e" 2>&1)
  PYTEST_EXIT=$?

  # Show the short summary tail — this is where FAILED/assert diagnostics live.
  # With --exitfirst we stop at the first failure, so the last ~10 lines are the
  # most actionable: they contain the test name, assert expression, and expected
  # vs actual values.  Full output is saved to /tmp/ for post-mortem inspection.
  echo "$PYTEST_OUTPUT" | grep -E "(FAILED|PASSED|passed|failed|error|ERROR|assert)" | tail -10
  echo "$PYTEST_OUTPUT" | tail -5

  # Save full output for post-mortem inspection
  echo "$PYTEST_OUTPUT" > /tmp/xp-gate-pytest-output-$$.log

  judge_pytest_output || return 1

  return $PYTEST_EXIT
}

# run_coverage() below executes and judges every test: `pytest ... --cov=src`
# runs the suite, sets PYTEST_EXIT, and returns 1 on any of the three non-verdict
# arms it already inspects. So the separate run_tests() pass adds no verdict,
# only a second full pytest start.
#
# MEASURED 2026-11-20 on this machine, a probe repo holding ONE test:
#
#     run_tests    7016 / 10669 / 15237 ms      (pytest -n auto, no --cov)
#     run_coverage 16660 / 11221 / 14485 ms     (pytest -n auto --cov=src)
#     both         23676 / 21890 / 29722 ms
#
# The suite is ONE test. Half of that wall clock was the same two-second test
# being started twice, and the proportion only grows on a repo whose tests are
# fast: what dominates is pytest start-up plus, on Windows, xdist spawning one
# worker per core (a single test went from 3935 ms serial to 10604 ms under
# `-n auto`, so the parallelism is itself a cost at small test counts).
#
# Which is why the declaration matters most HERE: python's tests are commonly the
# cheapest per commit, so the doubled start-up is the largest share of its cost.
#
# Undeclared adapters keep the safe double-run default -- see adapter-common.sh.
coverage_runs_tests() { return 0; }

run_coverage() {
  require_tool pytest "pytest" || return 1

  echo "Running Python coverage..."
  # 阈值不在此处硬编码：pytest-cov 自动读取 pyproject.toml 的
  # [tool.coverage.report] fail_under（唯一事实源）。此前这里重复写了
  # --cov-fail-under=79.9，改 pyproject 不会让门禁跟着变，属于假配置。
  # #516: xdist 并行（可用时），pytest-cov 与 xdist 正常联动（worker 各自
  # 测量、主进程合并），fail_under 判定不受影响。
  # shellcheck disable=SC2046
  PYTEST_OUTPUT=$(pytest $(python_xdist_args) --exitfirst --tb=short --cov=src -m "not e2e" 2>&1)
  PYTEST_EXIT=$?
  echo "$PYTEST_OUTPUT" | grep -E "(FAILED|PASSED|passed|failed|error|ERROR|TOTAL|assert)" | tail -10
  echo "$PYTEST_OUTPUT" | tail -5
  echo "$PYTEST_OUTPUT" > /tmp/xp-gate-pytest-cov-output-$$.log

  judge_pytest_output || return 1

  return $PYTEST_EXIT
}
# ── G-MUTATION: Python mutation testing (mutmut) ──

run_mutation() {
  local files_arg="$1"
  local timeout_ms="${2:-120000}"
  local timeout_s=$((timeout_ms / 1000))

  if ! detect_python_mutation_testable; then
    echo "⚠ mutmut not installed. SKIP — G-MUTATION (Python)."
    return 0
  fi

  # Parse comma-separated file list into mutmut --paths-to-mulate args
  local file_list=""
  IFS=',' read -ra FILE_ARRAY <<< "$files_arg"
  for f in "${FILE_ARRAY[@]}"; do
    f=$(echo "$f" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [ -f "$f" ] && file_list="$file_list $f"
  done

  if [ -z "$file_list" ]; then
    echo "📚 No valid Python source files for mutation. SKIP — G-MUTATION (Python)."
    return 0
  fi

  echo "🐍 Running Python mutation testing (mutmut) on: $file_list"

  # G-MUTATION orchestrator (TypeScript) handles mutmut via MutmutRunner in src/mutation/runners/
  # The shell adapter delegates to the TS runner for consistency with TS G-MUTATION.
  if [ -f "src/mutation/gate-m.ts" ]; then
    timeout "${timeout_s}s" npx tsx src/mutation/gate-m.ts \
      --changed-files "$files_arg" 2>&1
    return $?
  fi

  # Fallback: direct mutmut CLI if TS gate module not available
  local MUTATION_OUTPUT
  MUTATION_OUTPUT=$(mktemp)

  local MUTMUT_CMD="mutmut"
  if ! command -v mutmut >/dev/null 2>&1; then
    MUTMUT_CMD="python3 -m mutmut"
  fi

  # SC2086：`$MUTMUT_CMD` 与 `$file_list` 都是**故意按空白分词**的——
  # 前者可能是两个词（`python3 -m mutmut`），后者是空格分隔的多条路径，
  # 加引号会把它们并成单个参数、直接让命令失败。故此处显式声明意图，
  # 而不是改成引号（引号在这里不是修 bug，是造 bug）。
  # shellcheck disable=SC2086
  timeout "${timeout_s}s" $MUTMUT_CMD run --paths-to-mutate $file_list > "$MUTATION_OUTPUT" 2>&1
  local EXIT_CODE=$?

  cat "$MUTATION_OUTPUT"
  rm -f "$MUTATION_OUTPUT"

  case $EXIT_CODE in
    0)
      echo "✅ G-MUTATION (Python): PASS"
      return 0
      ;;
    124)
      echo "⏱ G-MUTATION (Python): TIMEOUT (${timeout_s}s). Allowing push with warning."
      return 0
      ;;
    *)
      echo "❌ G-MUTATION (Python): mutation score below threshold"
      return 1
      ;;
  esac
}
