#!/usr/bin/env bats
# @test REQ-STRAY
# @intent A three-line `go.mod` reached the repository root and turned the whole
#         CI pipeline into a Go project.
#
#         The mechanism: `adapter-common.sh` treats `go.mod` as the project
#         marker, so quality-gates.yml ran `go install golangci-lint@latest`,
#         which pulled `golang.org/x/tools@v0.13.0`, which does not compile
#         against current Go:
#
#           invalid array length -delta * delta (constant -256 of type int64)
#
#         The "Setup Dependencies" job failed on every push from then on, and the
#         failure had nothing to do with any code in the repository.
#
#         The same commit also carried `a.py`, `a.rb` and `main.go` -- files whose
#         entire content is `def f(): return 1`, `x`, and `package main`. They
#         were probe fixtures from a test session that got swept into the commit
#         by `git add -A`. Each one is also a language marker for a gate that
#         should never run in this repo.
#
#         A language marker at the ROOT is never a fixture. Real fixtures live
#         under a test directory, where a gate cannot mistake them for the
#         project itself. So the rule this pins is narrow on purpose: at the repo
#         root, either a marker means something, or it is litter.
# @covers AC-STRAY-01, AC-STRAY-02

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
}

# The files whose presence at the root makes the project claim a language.
# Deliberately NOT every source extension: this repository legitimately has .ts
# and .js at the root (config files, scripts). It is the *markers* that are the
# problem, plus the one-letter probe names.
_root_language_markers() {
  printf '%s\n' go.mod Cargo.toml pom.xml build.gradle package.swift 2>/dev/null
}

@test "AC-STRAY-01: no foreign language marker sits at the repository root" {
  cd "$REPO_ROOT" || return 1
  local stray=""
  for marker in $(_root_language_markers); do
    # package.json is this repository's own marker; the rest are not.
    [ -e "$marker" ] && stray="$stray $marker"
  done

  [ -z "$stray" ] || {
    echo "language marker(s) at the repo root make every gate treat this as that project:$stray"
    echo "A fixture belongs under a test directory; a marker here changes what CI runs."
    return 1
  }
}

@test "AC-STRAY-02: no single-letter probe source file sits at the repository root" {
  cd "$REPO_ROOT" || return 1
  # `a.py`, `a.rb`, `x.ts` ... the shape produced by typing a fixture inline while
  # checking an adapter by hand. A REAL root-level source file has a meaningful
  # name; these do not, and they register as project languages.
  local stray=""
  for f in a.py a.rb a.js a.ts a.go a.java a.cs a.php main.go main.rs main.java; do
    [ -e "$f" ] && stray="$stray $f"
  done

  [ -z "$stray" ] || {
    echo "probe fixture(s) committed at the repo root:$stray"
    echo "These are language markers to the gates. Build fixtures under a temp dir or a test directory."
    return 1
  }
}

@test "AC-STRAY-01 anti-vacuity: this repository's own markers are still allowed" {
  # A check that failed whenever the root had ANY recognised file would pass the
  # cases above while blocking the repository it lives in.
  cd "$REPO_ROOT" || return 1
  [ -f package.json ] || { echo "package.json missing from the root"; return 1; }
  [ -f tsconfig.json ] || { echo "tsconfig.json missing from the root"; return 1; }
}
