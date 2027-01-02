#!/usr/bin/env bats
# @test REQ-G9-ENTRY-POINT-EXISTS
#
# @intent G-BUILD's pack check asked "would npm publish something" and reported it
# as "the package is sound". Those are different questions, and the gap between
# them shipped a broken tarball.
#
# Measured 2026-11-22 on a project declaring
#
#     { "main": "dist/nonexistent.js", "files": ["dist"] }
#
# whose dist/ held only tsconfig.tsbuildinfo. `npm pack --dry-run` shipped
# `dist/tsconfig.tsbuildinfo` and `package.json`; inspectPackedFiles saw one
# non-manifest file and passed the check. The gate printed:
#
#     tsc:     PASS
#     pack:    PASS  npm pack: 2 file(s) included
#     imports: PASS
#     Overall: PASS
#
# That tarball contains no JavaScript at all, so every require() of the published
# package throws MODULE_NOT_FOUND -- and build integrity called it healthy.
#
# These cases pin the decision logic by calling the exported function, rather than
# shelling out to npm.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  # The helper sits beside the module so it can use a relative import. A Windows
  # absolute specifier is rejected by ESM (ERR_UNSUPPORTED_ESM_URL_SCHEME).
  #
  # UNIQUE per case (#924). A fixed name meant every case wrote the same path and
  # each teardown deleted it -- harmless when bats runs a file serially, fatal
  # under CI's parallel shards, where one case's teardown removes the probe another
  # case is about to execute:
  #
  #     Error [ERR_MODULE_NOT_FOUND]: Cannot find module
  #       '.../src/build-integrity/__entry-probe.mts'
  #
  # and the resulting empty output made four cases look like wrong answers.
  HELPER="$REPO_ROOT/src/build-integrity/__entry-probe-$$.mts"
  cat > "$HELPER" <<'MTS'
import { missingEntryPoints } from './entry-points.js';
const [manifestJson, presentCsv] = process.argv.slice(2);
const present = new Set(presentCsv === '' ? [] : presentCsv.split(','));
console.log(JSON.stringify(missingEntryPoints(JSON.parse(manifestJson), present)));
MTS
}

teardown() {
  rm -f "$HELPER"
}

entry_probe() {
  # No `2>/dev/null` (#924). It hid the reason this suite failed on CI while
  # passing locally: when the tsx entry is missing or unrunnable, the probe prints
  # NOTHING, every `[ "$output" = '[]' ]` assertion fails as if the function
  # returned the wrong answer, and the actual error was thrown away.
  node "$REPO_ROOT/node_modules/tsx/dist/cli.mjs" "$HELPER" "$1" "$2" | tail -1
}

# Whether the TypeScript runner this suite needs is present AND runnable.
#
# A missing runner means the suite has not checked anything, which must be a
# visible SKIP rather than four assertions failing for a reason unrelated to the
# code they test.
tsx_available() {
  [ -f "$REPO_ROOT/node_modules/tsx/dist/cli.mjs" ] || return 1
  node "$REPO_ROOT/node_modules/tsx/dist/cli.mjs" --version >/dev/null 2>&1
}

@test "a main entry the package does not contain is reported" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"main":"dist/nonexistent.js"}' 'dist/tsconfig.tsbuildinfo,package.json'
  [ "$status" -eq 0 ]
  [ "$output" = '["dist/nonexistent.js"]' ]
}

@test "a main entry that is present is not reported" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"main":"dist/index.js"}' 'dist/index.js,package.json'
  [ "$status" -eq 0 ]
  [ "$output" = '[]' ]
}

@test "an extensionless main resolves to its .js file" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"main":"dist/index"}' 'dist/index.js'
  [ "$status" -eq 0 ]
  [ "$output" = '[]' ]
}

@test "a bare specifier is not treated as a path" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"main":"some-dependency"}' 'package.json'
  [ "$status" -eq 0 ]
  [ "$output" = '[]' ]
}

@test "a missing export leaf is reported" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"exports":{".":{"require":"./dist/a.js","types":"./dist/a.d.ts"}}}' 'dist/a.js'
  [ "$status" -eq 0 ]
  [ "$output" = '["./dist/a.d.ts"]' ]
}

@test "every missing entry is reported" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"main":"dist/a.js","types":"dist/a.d.ts"}' 'package.json'
  [ "$status" -eq 0 ]

  # Asserted by comparing the whole string, like every other case in this file.
  #
  # The previous form piped into `node -e '<multi-line script>'`, which passed
  # locally and failed on CI (#924): the script arrives at the shell as one
  # argument, and how it survives quoting differs between shells. The assertion
  # does not need a JavaScript interpreter -- the probe already prints the array.
  [ "$output" = '["dist/a.js","dist/a.d.ts"]' ]
}

@test "a manifest without entry points is silent" {
  tsx_available || skip "tsx runner not available — this suite has not checked anything"
  run entry_probe '{"name":"p","version":"1.0.0"}' 'package.json'
  [ "$status" -eq 0 ]
  [ "$output" = '[]' ]
}
