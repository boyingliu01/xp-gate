#!/usr/bin/env bats
#
# @test REQ-GATE12-PERFILE-SPAWN File hygiene must not spawn a process per file
# @intent Gate 12's checks each shell out of git once per file:
#
#             is_binary_staged_file "$file"            # git diff --cached --numstat
#             git show ":$file" | grep -qE '[[:space:]]$'   # trailing whitespace
#             git show ":$file" | tail -c 1           # missing EOF newline
#
#         and the binary probe runs a second time in the EOF loop, so a staged text
#         file costs FOUR process spawns. On Windows a `git show` costs ~200ms, so
#         the cost is linear in the change set and dominated by process creation,
#         not by bytes examined.
#
#         Measured 2026-11-19 on a fixture of plain text files:
#
#             300 staged files   4m22s   (~0.87 s/file)
#             100 staged files   2m36s   (~1.5 s/file, cold cache)
#               0 staged files   0.5s    (loop never runs)
#
#         The audit journal agrees: 1208 credible file-hygiene samples, median
#         4.2s, p90 41.7s, and 244 of them above 20s.
#
#         This is the "no bottleneck, no gate dominated by process spawn" half of
#         the quality objective. The fix is to ask git ONCE for all the staged
#         blobs rather than once per file per check -- `git diff --cached` already
#         returns everything needed, and `git cat-file --batch` streams blobs from
#         a single process.
#
#         These tests assert the OBSERVABLE contract (same verdicts) plus the
#         performance property (spawn count does not scale with file count), so a
#         future rewrite that keeps the spawns is caught even if it is faster on
#         small inputs where the difference is noise.
#
# @covers AC-GATE12-SPAWN-01  trailing whitespace is still detected
# @covers AC-GATE12-SPAWN-02  a missing EOF newline is still detected
# @covers AC-GATE12-SPAWN-03  clean files still pass
# @covers AC-GATE12-SPAWN-04  git invocations do not scale linearly with files
# @covers AC-GATE12-SPAWN-05  4x the files does not cost 4x the runtime
# @covers AC-GATE12-SPAWN-06  the gate forks no process per staged file
# @covers AC-GATE12-SIZE-01   an oversized staged file is still reported
# @covers AC-GATE12-SIZE-02   a binary with an early NUL still measures its full size
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO/githooks/adapters/gate-12-file-hygiene.sh"
  WORK="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q .
  git config user.email t@t
  git config user.name t
}

# Run the gate with record_gate_audit stubbed (it normally comes from pre-commit).
run_hygiene() {
  bash -c '
    record_gate_audit() { :; }
    export -f record_gate_audit 2>/dev/null || true
    set +u
    source "'"$GATE"'" 2>/dev/null || bash "'"$GATE"'"
  ' 2>&1
}

@test "AC-GATE12-SPAWN-01: trailing whitespace is still detected" {
  printf 'clean line\nhas trailing   \nanother\n' > bad.txt
  git add bad.txt
  run run_hygiene
  [[ "$output" == *"Trailing whitespace detected"* ]] || {
    echo "trailing whitespace was not reported; output:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-GATE12-SPAWN-02: a missing EOF newline is still detected" {
  printf 'no newline at end' > nonl.txt
  git add nonl.txt
  run run_hygiene
  [[ "$output" == *"newline"* ]] || {
    echo "missing EOF newline was not reported; output:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-GATE12-SPAWN-03: clean files still pass" {
  printf 'clean one\nclean two\n' > ok.txt
  git add ok.txt
  run run_hygiene
  [[ "$output" == *"No file hygiene issues detected"* ]] || {
    echo "a clean file was not reported clean; output:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-GATE12-SPAWN-04: git invocations do not scale linearly with file count" {
  # Count git executions via a PATH shim. The shim must be a real executable the
  # script's `git ...` calls resolve to, so it sits first on PATH.
  local shim="$BATS_TEST_TMPDIR/bin"
  mkdir -p "$shim"
  cat > "$shim/git" <<SHIM
#!/usr/bin/env bash
printf 'x\n' >> "$BATS_TEST_TMPDIR/git-calls"
exec "$(command -v -p git || which git)" "\$@"
SHIM
  chmod +x "$shim/git"

  # 40 files: enough that a per-file spawn is unmistakable, small enough to run
  # fast. A per-file design costs >= 4 * 40 = 160 calls.
  local i
  for i in $(seq 1 40); do printf 'content %s\n' "$i" > "f$i.txt"; done
  git add -A

  : > "$BATS_TEST_TMPDIR/git-calls"
  PATH="$shim:$PATH" BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" run run_hygiene

  local calls
  calls=$(wc -l < "$BATS_TEST_TMPDIR/git-calls")
  # A fixed-cost design needs a handful; the per-file design needs >160. The
  # threshold sits well above any legitimate fixed cost and far below linear.
  [ "$calls" -lt 40 ] || {
    echo "gate 12 spawned $calls git processes for 40 files"
    echo "the cost is per file, not per run -- this is the 4m22s-per-300-files defect"
    false
  }
}

@test "AC-GATE12-SPAWN-05: a 4x larger change set does not cost 4x the runtime" {
  # AC-04 counts processes; this one measures the property the user actually
  # cares about. Both are needed: a spawn count can be gamed by a design that
  # spawns once but does O(n) work inside that process, and a wall clock alone is
  # noisy on this machine.
  #
  # Measured 2026-11-19 on 200 plain text files:
  #     per-file implementation   2m47s
  #     this implementation       7.9s        (21x)
  #
  # 200 files is the smallest size at which the two are unambiguous. At 20/80 the
  # fixed interpreter cost dominates both and a linear implementation still
  # passed -- checked by running this test against the previous implementation,
  # which is the only reason the size moved.
  #
  # The assertion is on the SLOPE, not the total: subtract the 50-file run from
  # the 200-file run. Fixed cost cancels, so a faster machine does not tighten or
  # loosen the test.
  #
  # Threshold: 4x the files must add less than 2.5x the 50-file runtime -- the
  # `ms_small * 5 / 2` below. (An earlier revision of this comment claimed 4x,
  # which the code never did.) The old design lands far above that (its
  # per-file cost alone is seconds), so this distinguishes the shapes rather
  # than merely trending the right way.
  mkdir -p small big
  local i
  for i in $(seq 1 50);  do printf 'line %s\n' "$i" > "small/f$i.txt"; done
  for i in $(seq 1 200);  do printf 'line %s\n' "$i" > "big/f$i.txt";   done

  _g12_time() {
    local dir="$1" t0 t1
    # Stage ONLY this directory's files, from the repo root -- the gate reads the
    # root index, so staging inside the subdirectory would leave both runs with an
    # empty (and therefore identical) change set.
    git reset -q >/dev/null 2>&1
    git add "$dir" >/dev/null 2>&1
    t0=$(date +%s%N)
    bash -c 'record_gate_audit(){ :; }; export -f record_gate_audit; bash "'"$GATE"'"' >/dev/null 2>&1
    t1=$(date +%s%N)
    echo $(( (t1 - t0) / 1000000 ))
  }

  local ms_small ms_big r
  # Best of three per arm, interleaved. ONE wall-clock sample decided this test
  # on CI by noise alone: the same commit was green at 09:15 and red at 12:42
  # (50 files: 68ms -> a 170ms threshold against a 192ms delta), and green in a
  # local run of the same code. min() takes each arm's least-disturbed sample
  # -- which also discards the cold first run, the one that used to inflate
  # ms_small and silently LOOSEN the threshold; interleaving keeps a time
  # trend from favouring one arm.
  ms_small=""
  ms_big=""
  for i in 1 2 3; do
    r=$(_g12_time small)
    if [ -z "$ms_small" ] || [ "$r" -lt "$ms_small" ]; then ms_small=$r; fi
    r=$(_g12_time big)
    if [ -z "$ms_big" ] || [ "$r" -lt "$ms_big" ]; then ms_big=$r; fi
  done

  # Ignore the fixed cost: subtract the smaller run from the larger so the
  # comparison is about the SLOPE, not about interpreter startup.
  local extra
  extra=$(( ms_big - ms_small ))
  [ "$extra" -lt $(( ms_small * 5 / 2 )) ] || {
    echo "50 files: ${ms_small}ms, 200 files: ${ms_big}ms (delta ${extra}ms)"
    echo "4x the files added more than 2.5x the 50-file runtime -- the gate is still"
    echo "linear in the change set"
    false
  }
}

@test "AC-GATE12-SIZE-01: an oversized staged file is still reported" {
  # Check 4 (oversized files) is the one gate-12 check with NO coverage: the
  # suite pins trailing whitespace, EOF newline, conflict markers and the
  # spawn/slope properties, never the size loop. Its read path was just
  # rewritten to stop forking a subshell per file, and a read that silently
  # yields an empty size would disable the check while every other test stayed
  # green -- so the behaviour pin goes in beside the change.
  export XP_GATE_MAX_FILE_SIZE=10
  printf 'this line alone is far longer than ten bytes\n' > fat.txt
  git add fat.txt
  run run_hygiene
  unset XP_GATE_MAX_FILE_SIZE
  [[ "$output" == *"Oversized"* ]] || {
    echo "the oversized staged file was not reported; output:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-GATE12-SPAWN-06: the gate forks no process per staged file" {
  # The deterministic half of the spawn contract. SPAWN-05 measures wall time,
  # and on a fast runner wall time CANNOT see this defect: the per-file
  # subshell that lived in the oversized-file loop forked 81 processes for 50
  # staged files and 230 for 200 (strace, 2026-12-17), yet SPAWN-05 passed
  # locally on that exact code and failed on CI -- one arm's fixed cost decided
  # the verdict. A count cannot be talked out of its result by a fast machine,
  # so the property gets a count beside the clock.
  #
  # strace is Linux-only: elsewhere this SKIPs with the reason (never a silent
  # pass). On Linux it fails CLOSED -- CI is Linux, so a runner that lost
  # strace must surface here instead of quietly stopping to check.
  if ! command -v strace >/dev/null 2>&1; then
    if [ "$(uname -s)" = "Linux" ]; then
      echo "strace is missing on Linux; the deterministic spawn count cannot run"
      false
    fi
    skip "strace is not available on $(uname -s); spawn count not measured"
  fi

  local i
  mkdir -p small big
  for i in $(seq 1 50);  do printf 'line %s\n' "$i" > "small/f$i.txt"; done
  for i in $(seq 1 200); do printf 'line %s\n' "$i" > "big/f$i.txt";   done

  _g12_count_forks() {
    local dir="$1" trace="$BATS_TEST_TMPDIR/forks-$1.txt"
    git reset -q >/dev/null 2>&1
    git add "$dir" >/dev/null 2>&1
    strace -f -o "$trace" -e trace=clone,clone3,fork,vfork \
      bash -c 'record_gate_audit(){ :; }; export -f record_gate_audit; bash "'"$GATE"'"' >/dev/null 2>&1 || true
    grep -cE 'clone|fork' "$trace" 2>/dev/null || true
  }

  local n_small n_big extra
  n_small=$(_g12_count_forks small)
  n_big=$(_g12_count_forks big)

  # Anti-vacuity: strace that produced no lines measured nothing, and
  # "measured nothing" must never read as "no forks". BOTH arms are guarded:
  # an empty n_big would make `extra` underflow negative and sail through the
  # `-le 10` test below (walkthrough FC-01).
  if [ -z "$n_small" ] || [ "$n_small" -eq 0 ] || [ -z "$n_big" ] || [ "$n_big" -eq 0 ]; then
    echo "strace produced no clone/fork lines (small='$n_small' big='$n_big'); nothing was measured"
    false
  fi

  # A traced gate run forks ~30 processes whatever the file count (bash +
  # git + the fixed pipelines). A count far below that means the trace was
  # truncated, not that the gate got cheaper. A strict n_big >= n_small is
  # deliberately NOT required: the fixed cost legitimately wobbles by one
  # (measured 31 vs 30 on the fixed implementation).
  if [ "$n_small" -lt 10 ] || [ "$n_big" -lt 10 ]; then
    echo "trace implausibly small (small=$n_small big=$n_big); the trace was truncated"
    false
  fi

  extra=$(( n_big - n_small ))
  # 150 more files may add a few forks of slack (git's own batching); a
  # per-file spawn adds 150. The fixed cost is ~30 processes either way.
  [ "$extra" -le 10 ] || {
    echo "50 files: $n_small processes, 200 files: $n_big (delta $extra)"
    echo "the gate spawns per FILE, not per run -- REQ-GATE12-PERFILE-SPAWN"
    false
  }
}

@test "AC-GATE12-SIZE-02: a binary with an early NUL still measures its full size" {
  # Walkthrough AR-01: the `read -r -d ''` size path stops at the first NUL,
  # so a binary measures as its prefix -- 100 bytes with a NUL at offset 2
  # measured as 2 and sailed under any sane threshold. The size must come
  # from a measure that counts every byte; this pins it.
  export XP_GATE_MAX_FILE_SIZE=10
  printf 'ab\0%097d' 0 > early.bin   # 100 bytes, NUL at offset 2
  git add early.bin
  run run_hygiene
  unset XP_GATE_MAX_FILE_SIZE
  [[ "$output" == *"Oversized"* ]] || {
    echo "the early-NUL binary was not reported; output:"
    printf '%s\n' "$output"
    false
  }
}
