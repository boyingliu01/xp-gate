#!/usr/bin/env bats
#
# @test REQ-703 JaCoCo must not silently skip writing execution data on a non-ASCII path
# @intent Measured on a zh-CN Windows box at `D:\projects\SQL审计工具`: the JaCoCo
#         agent writes NO execution data file, does not throw, and Maven reports
#
#             [INFO] Skipping JaCoCo execution due to missing execution data file
#             [INFO] BUILD SUCCESS
#
#         so a green build and "coverage was never measured" look identical. G-TEST/G-COVERAGE
#         then blocks -- correctly -- but its advice (`mvn verify`) takes the SAME
#         path and changes nothing, so the user loops until they reach for
#         `--no-verify`, which this repository forbids.
#
#         The remedy is to move the DATA FILE out of the non-ASCII tree: set both
#         `jacoco.destFile` (what the agent writes) and `jacoco.dataFile` (what the
#         report reads) to one ASCII location, interpolated PER MODULE so a
#         multi-module build does not merge its modules' execution data into one
#         meaningless percentage.
#
#         These cases pin the decision, not the Maven run: an ASCII path must be
#         left alone (its default `target/jacoco.exec` is what every user's tooling
#         expects), and a non-ASCII path must gain BOTH properties pointing at the
#         same file.
#
# @covers AC-703-01 a non-ASCII build path redirects JaCoCo to an ASCII directory
# @covers AC-703-02 destFile and dataFile name the SAME file
# @covers AC-703-03 the file name carries the per-module artifactId
# @covers AC-703-04 an ASCII build path is left untouched
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO/githooks/adapters/java.sh"
  BASE="$(mktemp -d)"
}

teardown() {
  [ -n "$BASE" ] && rm -rf "$BASE"
}

# Source the adapter inside a directory whose name has the given suffix, then
# print the flags it decided on. `declare -p` shows an empty array as `()`, which
# is what AC-703-04 asserts.
args_in() {
  local dir="$1"
  ( cd "$dir" && bash -c '
      . "$1" >/dev/null 2>&1
      if [ "${#JACOCO_ASCII_ARGS[@]}" -eq 0 ]; then echo "EMPTY"; else printf "%s\n" "${JACOCO_ASCII_ARGS[@]}"; fi
    ' _ "$ADAPTER" )
}

@test "AC-703-01: a non-ASCII build path redirects JaCoCo to an ASCII directory" {
  # A real non-ASCII character, not an escape: the guard is `[^ -~]` in the C locale.
  local dir="$BASE/审计工具"
  mkdir -p "$dir"

  run args_in "$dir"

  [ "$status" -eq 0 ]
  [[ "$output" != *"EMPTY"* ]] || {
    echo "a non-ASCII path produced no JaCoCo redirect, so the agent will skip silently:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"-Djacoco.destFile=/tmp/"* ]] || {
    echo "destFile does not point at an ASCII temp directory:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-703-02: destFile and dataFile name the SAME file" {
  # The agent writes destFile; the report reads dataFile. Pointing them at
  # different files reproduces the original symptom from the other side.
  local dir="$BASE/审计工具"
  mkdir -p "$dir"

  run args_in "$dir"

  local dest data
  dest=$(printf '%s\n' "$output" | sed -n 's/^-Djacoco\.destFile=//p')
  data=$(printf '%s\n' "$output" | sed -n 's/^-Djacoco\.dataFile=//p')
  [ -n "$dest" ] || { echo "no destFile flag"; printf '%s\n' "$output"; false; }
  [ -n "$data" ] || { echo "no dataFile flag"; printf '%s\n' "$output"; false; }
  [ "$dest" = "$data" ] || {
    echo "destFile and dataFile disagree, so the report reads a file the agent never wrote:"
    echo "  dest=$dest"
    echo "  data=$data"
    false
  }
}

@test "AC-703-03: the file name carries the per-module artifactId" {
  # One shared file across modules merges their execution data and makes the
  # percentage meaningless -- the issue calls this out explicitly.
  local dir="$BASE/审计工具"
  mkdir -p "$dir"

  run args_in "$dir"

  [[ "$output" == *'${project.artifactId}'* ]] || {
    echo "the data file is not per-module, so a multi-module build merges its data:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-703-04: an ASCII build path is left untouched" {
  # Anti-vacuity. Setting the properties unconditionally would move
  # target/jacoco.exec for every user, including the ones whose default already works.
  local dir="$BASE/plain-project"
  mkdir -p "$dir"

  run args_in "$dir"

  [ "$status" -eq 0 ]
  [ "$output" = "EMPTY" ] || {
    echo "an ASCII build path was redirected, which moves the file users already look at:"
    printf '%s\n' "$output"
    false
  }
}
