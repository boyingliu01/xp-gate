#!/usr/bin/env bats

# @test REQ-943 G-ARCH lists .java files but must also READ them.
# @intent The scanner matched only two import syntaxes — ES `from "x"` and CJS
#         `require("x")`. Java's `import a.b.C;` matched neither, and `resolve()`
#         only handles relative specifiers, so every Java import fell through.
#
#         Measured in the issue on a real project: the gate reported
#         "12 layers, 128 file(s) classified, 0 violations" while a genuine
#         `[sql -> rules]` import sat in the tree — an edge the config explicitly
#         forbade. The hook missed it too.
#
#         A gate that classifies 128 files and inspects none of their imports is
#         reporting on its own file list, not on the code.
# @covers AC-943-01, AC-943-02, AC-943-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO_ROOT/src/npm-package/lib/gate-6-layers.js"
  FIXTURE="$(mktemp -d)"
}

teardown() {
  rm -rf "$FIXTURE"
}

# Build a three-layer Java project; `$1` is the import statement in the sql layer.
make_project() {
  local import_line="$1"
  mkdir -p "$FIXTURE/src/main/java/com/acme/"{sql,rules,api}
  cat > "$FIXTURE/src/main/java/com/acme/sql/SqlParser.java" <<EOF
package com.acme.sql;
$import_line
public class SqlParser { }
EOF
  printf 'package com.acme.rules;\npublic class WhaleRules {}\n' > "$FIXTURE/src/main/java/com/acme/rules/WhaleRules.java"
  printf 'package com.acme.api;\npublic class Api {}\n' > "$FIXTURE/src/main/java/com/acme/api/Api.java"
  cat > "$FIXTURE/architecture.yaml" <<'YAML'
layers:
  - name: sql
    paths: ["src/main/java/com/acme/sql/**"]
    allowed_imports: [api]
  - name: rules
    paths: ["src/main/java/com/acme/rules/**"]
  - name: api
    paths: ["src/main/java/com/acme/api/**"]
YAML
  ( cd "$FIXTURE" && git init -q && git add -A >/dev/null 2>&1 ) || true
}

@test "AC-943-01: a forbidden Java cross-layer import is reported" {
  make_project 'import com.acme.rules.WhaleRules;'

  run bash -c "cd '$FIXTURE' && node '$GATE'"
  [[ "$output" == *"sql -> rules"* ]]
}

@test "AC-943-02: an allowed Java import stays clean (reverse judgement)" {
  # The fix must not turn every Java import into a violation.
  make_project 'import com.acme.api.Api;'

  run bash -c "cd '$FIXTURE' && node '$GATE'"
  [[ "$output" == *"0 violations"* ]]
}

@test "AC-943-03: an external package is not invented into a path" {
  # `java.util.List` names no file in the scan set. Treating it as a path would
  # report every standard-library import as a violation.
  make_project 'import java.util.List;'

  run bash -c "cd '$FIXTURE' && node '$GATE'"
  [[ "$output" == *"0 violations"* ]]
}

@test "AC-943-04: the scanner understands the `import static` form too" {
  make_project 'import static com.acme.rules.WhaleRules.helper;'

  run bash -c "cd '$FIXTURE' && node '$GATE'"
  [[ "$output" == *"sql -> rules"* ]]
}
