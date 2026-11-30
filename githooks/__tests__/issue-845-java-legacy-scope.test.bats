#!/usr/bin/env bats
# @test REQ-845
# @intent Without `wc-java-lint`, adapters/java.sh falls back to
#         `run_legacy_analysis`, which runs
#
#           checkstyle -c /google_checks.xml .
#           pmd check -d . -R category/java/errorprone.xml
#
#         Both take the WHOLE WORKING TREE. Neither looks at the index. So a
#         repository carrying one historical errorprone hit blocks EVERY commit
#         it ever makes -- including a commit that stages only a markdown file.
#
#         The main engine already refuses to speak in that situation: with no
#         staged .java file there is nothing this gate is entitled to say, so it
#         prints a SKIP and returns 0 (#550). The legacy branch never got that
#         guard, and it is the branch a machine WITHOUT the preferred tool runs.
#
#         Measured by the reporter on PMD 7.15.0 / JDK 21: staging only NOTES.md
#         produced `❌ legacy Java analysis found violations` and rc=1, on a tree
#         whose only Java issue was pre-existing and unstaged.
#
#         These cases drive the real function with the tool wrappers stubbed, so
#         they assert the DECISION, not the tool. A stub records whether it was
#         invoked at all -- that is the actual claim: with nothing staged, the
#         engine must not run, because running it can only produce a verdict
#         about files this commit does not touch.
# @covers AC-845-01, AC-845-02, AC-845-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  ADAPTER="$REPO_ROOT/githooks/adapters/java.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  BIN="$BATS_TEST_TMPDIR/bin"
  CALLS="$BATS_TEST_TMPDIR/calls.log"
  mkdir -p "$WORK" "$BIN"
  : > "$CALLS"
  cd "$WORK" || return 1
  git init -q .
  git config user.email t@t.t
  git config user.name t

  # Wrappers that record the invocation and then report a violation, which is
  # what makes the failure reproducible: an engine that runs here always blocks.
  cat > "$BIN/pmd" <<EOF
#!/bin/sh
echo "pmd \$*" >> "$CALLS"
echo "A.java:1:\tAvoidFieldNameMatchingMethodName:\tField x"
exit 1
EOF
  cat > "$BIN/checkstyle" <<EOF
#!/bin/sh
echo "checkstyle \$*" >> "$CALLS"
echo "A.java:1: error"
exit 1
EOF
  chmod +x "$BIN/pmd" "$BIN/checkstyle"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK" "$BIN" "$CALLS"
}

# Run run_legacy_analysis with the stubs on PATH and the staged set supplied.
# $1 = the staged .java list (may be empty)
_run_legacy() {
  PATH="$BIN:$PATH" XP_GATE_JAVA_STAGED_FILES="$1" \
  REPO_ROOT="$REPO_ROOT" CALLS="$CALLS" WORK="$WORK" \
  bash -c '
    set -u
    cd "$WORK" || exit 9
    PLUGIN_DIR="/nonexistent/p3c"
    WHALECLOUD_PLUGIN_DIR="/nonexistent/whale"
    # Sourced, not executed: the adapter is a library of functions.
    . "$REPO_ROOT/githooks/adapters/java.sh" 2>/dev/null || true
    type run_legacy_analysis >/dev/null 2>&1 || { echo "NO_FUNCTION"; exit 10; }
    run_legacy_analysis
    echo "RC=$?"
  ' 2>&1
}

@test "AC-845-01: a docs-only change does not run the Java engines" {
  printf 'class A { int x; int x() { return 1; } }\n' > A.java
  printf '# doc\n' > NOTES.md
  git add A.java NOTES.md
  git -c commit.gpgsign=false commit -q -m init --no-verify
  # Stage ONLY the document; A.java is tracked but untouched.
  git rm -q --cached A.java 2>/dev/null || true
  printf '# doc changed\n' > NOTES.md
  git add NOTES.md

  local out
  out=$(_run_legacy "")

  # The claim is not "it passed" but "the engine did not run": a run here is a
  # verdict about a file this commit does not touch.
  [ ! -s "$CALLS" ] || {
    echo "the legacy engines ran on a commit that stages no .java file:"
    cat "$CALLS"
    echo "--- output ---"
    printf '%s\n' "$out"
    return 1
  }
  [[ "$out" == *"RC=0"* ]] || {
    echo "a docs-only change did not return 0; output:"
    printf '%s\n' "$out"
    return 1
  }
}

@test "AC-845-02: a staged .java file still gets analysed" {
  # Anti-vacuity: "never run the legacy engines" would satisfy the case above and
  # silently disable Java checking on every machine without wc-java-lint.
  printf 'class A { int x; int x() { return 1; } }\n' > A.java
  git add A.java

  local out
  out=$(_run_legacy "A.java")

  [ -s "$CALLS" ] || {
    echo "the legacy engines did not run for a staged .java file; output:"
    printf '%s\n' "$out"
    return 1
  }
  [[ "$out" == *"RC=1"* ]] || {
    echo "a violating staged file did not block; output:"
    printf '%s\n' "$out"
    return 1
  }
}

@test "AC-845-03: the skip says WHY, and names the scope it refused" {
  # "not checked" must never be indistinguishable from "passed". A silent return
  # 0 is the failure this repository names most often.
  printf 'class A {}\n' > A.java
  git add A.java
  git -c commit.gpgsign=false commit -q -m init --no-verify
  printf 'x\n' > NOTES.md
  git add NOTES.md

  local out
  out=$(_run_legacy "")

  [[ "$out" == *"SKIPPED"* ]] || {
    echo "no SKIP was printed when the engines were withheld; output:"
    printf '%s\n' "$out"
    return 1
  }
  [[ "$out" == *"no staged .java"* ]] || {
    echo "the SKIP does not name its reason; output:"
    printf '%s\n' "$out"
    return 1
  }
}
