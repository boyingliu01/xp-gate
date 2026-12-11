#!/usr/bin/env bash
# Run a command with git's HOOK context removed from its environment.
#
# git exports `GIT_DIR` (and friends) into every hook. A hook that then runs the
# project's test suite, typecheck or coverage tool passes that context down, and
# any `git` call inside those tools operates on the CALLER's repository instead of
# the fixture the tool created for itself.
#
# Measured (#949): with `GIT_DIR` set, a child process running
# `git branch -D keepme` deleted a branch of the PARENT repository. The issue
# reports the same class doing worse inside a linked worktree -- `git init`
# re-initialising the shared `.git` as bare and overwriting HEAD with a fixture
# commit, i.e. destroying the repository that asked for the review. That is also
# the mechanism behind the "concurrent sessions rewrote the checkout" symptoms in
# #925, which could not be explained by concurrency alone.
#
# `env -u` rather than `unset`: the removal must apply to the child only, and this
# file is sourced into hooks that still need their own git context afterwards.
#
# Usage: xp_gate_without_git_context <command> [args...]

xp_gate_without_git_context() {
  env \
    -u GIT_DIR \
    -u GIT_WORK_TREE \
    -u GIT_INDEX_FILE \
    -u GIT_OBJECT_DIRECTORY \
    -u GIT_ALTERNATE_OBJECT_DIRECTORIES \
    -u GIT_COMMON_DIR \
    -u GIT_PREFIX \
    -u GIT_QUARANTINE_PATH \
    "$@"
}
