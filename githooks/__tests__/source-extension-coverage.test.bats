#!/usr/bin/env bats

# Tests for #798: every source language must be recognised as source.
#
# @test REQ-CS-EXT-COVERAGE
# @intent A gate decides whether to run from a list of file extensions. When a
#         language is missing from that list, the gate does not fail — it
#         reports PASS on every commit having analysed nothing. That is the
#         worst failure mode a gate has: indistinguishable from success.
#
#         Measured on a real C# repository (dsh-aot-runner, 27 .cs files):
#
#           pre-commit G-LINT:
#             ✅ PASSED - No code files changed, skipping lint.
#           ...on a commit whose ONLY change was src/ArgParsing.cs.
#
#           pre-push, pushing that same commit:
#             📚 Documentation-only push (no source code files).
#             ✅ No code review required. Proceeding with push...
#
#         So the project's primary language had no static analysis and no
#         pre-push gates at all, and both hooks said it was fine. `.cs` was
#         simply absent from SOURCE_EXTENSIONS and from G-LINT's matcher.
#
#         This file pins the property that matters: THE SETS MUST AGREE. It is
#         not enough to add `.cs` to one list — the same bug was found in at
#         least twelve separate extension regexes inside pre-commit, and the
#         only one that already had `.cs` was CODE_EXTENSIONS. Drift between
#         them is invisible at runtime, so it has to be caught statically here.
#
# @covers AC-CS-EXT-01, AC-CS-EXT-02, AC-CS-EXT-03

setup() {
  REPO_ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)"
  # #798: G-LINT's matcher lives in gate-entries/gate-1-entry.sh, not in
  # pre-commit, which is now only the preamble + driver call + epilogue. These
  # cases extract a line RANGE around an anchor, so they read the concatenated
  # chain rather than a single file -- grepping pre-commit alone would find the
  # anchor in neither place and fail for a reason unrelated to the extension
  # list this file exists to pin.
  PRE_COMMIT="$BATS_TEST_TMPDIR/gate-chain.sh"
  cat "$REPO_ROOT/githooks/pre-commit" \
      "$REPO_ROOT/githooks/gate-driver.sh" \
      "$REPO_ROOT/githooks/gate-entries/"*.sh 2>/dev/null > "$PRE_COMMIT"
  # S6: the pre-push hook is a thin launcher; the documentation-only classifier
  # now lives in githooks/lib/docs-only.sh (detect_docs_only_commit, REQ-F2).
  DOCS_ONLY_SH="$REPO_ROOT/githooks/lib/docs-only.sh"
}

# 一个文件是否被 docs-only 分类器判为"代码"（detect_docs_only_commit=false）
_is_source() {
  local f="$1"
  printf '%s\n' "$f" | bash -c '. "$1"; detect_docs_only_commit' _ "$DOCS_ONLY_SH" | grep -q '^false$'
}

# @test AC-CS-EXT-01: pre-push recognizes .cs as source
@test "pre-push SOURCE_EXTENSIONS includes .cs" {
  run _is_source "src/ArgParsing.cs"
  [ "$status" -eq 0 ]
}

# @test AC-CS-EXT-02: the shipped npm mirror agrees with the canonical hook
#
# A degree of freedom that is easy to miss: xp-gate ships BYTE MIRRORS of every
# gate script. Fixing the canonical copy and forgetting the package copy ships
# the old (broken) behaviour to every user. G-MIRROR-HOOK would catch it at push time,
# but only if the push gets that far.
@test "npm package pre-push mirror matches canonical SOURCE_EXTENSIONS" {
  # S6: the extension list is in githooks/lib/docs-only.sh; the package ships a
  # byte mirror of it.
  run diff "$DOCS_ONLY_SH" "$REPO_ROOT/src/npm-package/hooks/lib/docs-only.sh"
  [ "$status" -eq 0 ]
}

# @test AC-CS-EXT-03: the other C-family source languages are covered too
#
# Adding only `.cs` fixes today's report and leaves the next one to be filed.
# The same hole applies to every unlisted language, so the list is checked for
# the mainstream compiled languages a "source code" test is expected to cover.
@test "SOURCE_EXTENSIONS covers C-family and other mainstream sources" {
  for ext in cs csx fs fsx vb cpp cc cxx c h hpp rs go java kt py ts js rs; do
    run _is_source "src/file.$ext"
    [ "$status" -eq 0 ] || { echo "missing extension: .$ext" >&2; return 1; }
  done
}

# @test AC-CS-EXT-04: a .cs-only push is NOT classified documentation-only
#
# The end-to-end property. Driven by running the hook's own classifier logic
# rather than a full hook run: a real push costs ~20 s and needs a git remote,
# which would make this file slower than the thing it protects.
@test "a .cs-only change set is classified as source, not documentation" {
  run bash -c '
    printf "src/ArgParsing.cs\n" | bash -c ". \"$1\"; detect_docs_only_commit"
  ' _ "$DOCS_ONLY_SH"
  [ "$status" -eq 0 ]
  [ "$output" = "false" ]
}

# @test AC-CS-EXT-05: pre-commit G-LINT recognizes .cs
#
# G-LINT's matcher is a separate list from SOURCE_EXTENSIONS and drifted
# independently. Extract it and assert .cs is present.
@test "pre-commit G-LINT matcher includes .cs" {
  run bash -c '
    # Anchor on the matcher itself. The old version grepped for
    # "SKIP - Code quality: no changed code files" and took the 6 lines ABOVE
    # it -- but the message says "SKIPPED - ...", so that lookup matched
    # nothing on this branch either, and the assertion then passed or failed
    # against an empty string depending on which side of the test you read.
    # #798 also moved the branch into gate-entries/gate-1-entry.sh and added a
    # comment above the echo, so a fixed offset into the chain could not work.
    #
    # The G-LINT matcher is the any_changed_files_match call that includes
    # psm1, which no other gate matcher lists.
    grep -o "any_changed_files_match \"[^\"]*\"" "$1" | grep "psm1" | head -1
  ' _ "$PRE_COMMIT"
  [ "$status" -eq 0 ]
  [ -n "$output" ]
  echo "$output" | grep -q 'cs'
}

# @test AC-CS-EXT-06: a skipped G-LINT does not report PASSED
#
# The second half of the bug. Even with every extension listed, the SKIP branch
# said "✅ PASSED - No code files changed". A reader scanning for green cannot
# tell that nothing ran. G-CCN already used "⏭️  SKIPPED" for the same
# situation; G-LINT must match it.
@test "G-LINT skips with SKIPPED, never with PASSED" {
  # Read the branch itself: from the SKIPPED line through its status
  # assignment. Asserting on "N lines above the message" was both brittle and,
  # because the message says SKIPPED not SKIP, was locating nothing at all.
  run bash -c '
    line_no=$(grep -n "SKIPPED - Code quality: no changed code files" "$1" | cut -d: -f1)
    [ -n "$line_no" ] || { echo "G-LINT skip branch not found" >&2; exit 1; }
    sed -n "${line_no},$((line_no + 3))p" "$1"
  ' _ "$PRE_COMMIT"
  [ "$status" -eq 0 ]
  # The branch must say SKIPPED...
  echo "$output" | grep -q 'SKIPPED'
  # ...and must not claim a pass in any form.
  if echo "$output" | grep -qE 'PASSED|✅'; then
    echo "G-LINT skip branch still reports success: $output" >&2
    return 1
  fi
}

# @test AC-CS-EXT-07: the documentation-only message states what did not run
#
# "✅ No code review required" was an affirmative verdict produced by the check
# that had just misclassified the files. It must say the gates did not run.
@test "documentation-only branch does not claim review passed" {
  # S6: the legacy closing banner is gone; the scenario path reports a docs-only
  # push as docs_only_push skip (or runs the gates) — never an unconditional
  # "review passed" claim.
  run grep -n "No code review required" "$REPO_ROOT/githooks/pre-push" "$REPO_ROOT/githooks/gate-entries"/*.sh
  [ -z "$output" ]
}
