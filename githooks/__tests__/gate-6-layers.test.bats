#!/usr/bin/env bats
# @test REQ-LAYERS-01
# @intent G-ARCH declares layer boundaries in architecture.yaml and has never
#         enforced them (#16, #686, #728). The failure was not a wrong config —
#         nothing ever read the config. So the gate's own test has to assert the
#         ANSWER per input kind (violation present / absent / config missing /
#         config unusable), not merely that the script exits without crashing.
#         A layer checker that reports "0 violations" on a tree that violates is
#         indistinguishable from a working one unless something asserts the
#         positive case, which is exactly how the original defect survived for
#         seven months.
# @covers AC-LAYERS-01, AC-LAYERS-02, AC-LAYERS-03, AC-LAYERS-04, AC-LAYERS-05
#
# Verdict contract under test (inherited from pre-commit's java.sh/powershell.sh):
#   0 = PASS    no violations
#   1 = FAIL    new violations
#   2 = BLOCK   config present but unusable (fail-closed)
#   3 = WARN    no config / only baselined violations

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO_ROOT/src/npm-package/lib/gate-6-layers.js"
  WORK="$(mktemp -d)"
  cd "$WORK"
  # No git init: the gate takes the find() fallback for bare directories, which
  # is the path a user's freshly-created project hits before its first commit.
  export XP_GATE_LAYER_CONFIG="$WORK/architecture.yaml"
  export XP_GATE_LAYER_BASELINE="$WORK/.layer-baseline.json"
}

teardown() {
  cd /
  rm -rf "$WORK"
}

write_config() {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
    forbiddenImports: ["src/infrastructure/**"]

  infrastructure:
    pattern: "src/infrastructure/**"
    allowedImports: ["src/domain/**"]
    forbiddenImports: []
YAML
}

# A perfectly ordinary project: infra depends on domain, which is allowed.
seed_clean_tree() {
  mkdir -p src/domain src/infrastructure
  printf 'export class Entity {}\n' > src/domain/entity.ts
  printf 'import { Entity } from "../domain/entity";\nexport const x = Entity;\n' \
    > src/infrastructure/db.ts
}

@test "clean tree passes with exit 0" {
  write_config
  seed_clean_tree
  run node "$GATE"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Layer boundaries verified"* ]]
}

@test "an inner layer importing an outer layer is BLOCKED with exit 1" {
  write_config
  seed_clean_tree
  # The textbook violation ARCH-001 describes: domain must not reach outward.
  printf 'import { x } from "../infrastructure/db";\nexport const y = x;\n' \
    > src/domain/violation.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/violation.ts"* ]]
  [[ "$output" == *"domain -> infrastructure"* ]]
}

@test "a directory/barrel import resolves to index.ts and is classified as a violation" {
  write_config
  seed_clean_tree
  printf 'export const x = 1;\n' > src/infrastructure/index.ts
  printf 'import { x } from "../infrastructure";\nexport const y = x;\n' \
    > src/domain/violation.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"imports src/infrastructure"* ]]
}

@test "a relative Python import (from ..infrastructure import db) is classified" {
  write_config
  seed_clean_tree
  printf 'def db():\n    pass\n' > src/infrastructure/db.py
  printf 'from ..infrastructure import db\n' > src/domain/service.py
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db.py"* ]]
}

@test "a Python string containing /* does not hide a later cross-layer import" {
  write_config
  seed_clean_tree
  printf 'def db():\n    pass\n' > src/infrastructure/db.py
  printf 's = "/*"\nfrom ..infrastructure import db\n' > src/domain/service.py
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/service.py"* ]]
}

@test "a Java wildcard import resolves to indexed classes and is classified" {
  write_config
  seed_clean_tree
  mkdir -p src/infrastructure/db
  printf 'public class Db {}\n' > src/infrastructure/db/Db.java
  printf 'import src.infrastructure.db.*;\npublic class A {}\n' > src/domain/A.java
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db/Db.java"* ]]
}

@test "import-like text inside a JS string is not reported as a violation" {
  write_config
  seed_clean_tree
  printf "export const s = 'from \"../infrastructure/db\"';\n" > src/domain/strings.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "a parenthesized multi-line Python import is classified" {
  write_config
  seed_clean_tree
  printf 'def db():\n    pass\n' > src/infrastructure/db.py
  printf 'from ..infrastructure import (\n    db,\n)\n' > src/domain/service.py
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db.py"* ]]
}

@test "a multi-line template literal containing /* does not hide a later import" {
  write_config
  seed_clean_tree
  printf 'const t = `line1\n/* still string\n`;\nimport { x } from "../infrastructure/db";\nexport const y = x;\n' \
    > src/domain/t.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db"* ]]
}

@test "a re-export from a forbidden layer is classified" {
  write_config
  seed_clean_tree
  printf 'export { x } from "../infrastructure/db";\n' > src/domain/reexport.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/reexport.ts"* ]]
}

@test "a multi-line import from a forbidden layer is classified" {
  write_config
  seed_clean_tree
  printf 'import {\n  x,\n} from "../infrastructure/db";\nexport const y = x;\n' > src/domain/multi.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/multi.ts"* ]]
}

@test "import-like text inside a multi-line template literal is not an edge" {
  write_config
  seed_clean_tree
  printf 'const t = `line1\nimport { x } from "../infrastructure/db";\n`;\nexport const y = 1;\n' > src/domain/tpl.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "a Python wildcard relative import resolves package modules" {
  write_config
  seed_clean_tree
  printf 'def db():\n    pass\n' > src/infrastructure/db.py
  printf 'from ..infrastructure import *\n' > src/domain/service.py
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db.py"* ]]
}

@test "a Python backslash-continued relative import is classified" {
  write_config
  seed_clean_tree
  printf 'def db():\n    pass\n' > src/infrastructure/db.py
  printf 'from ..infrastructure import \\\n    db\n' > src/domain/service.py
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db.py"* ]]
}

@test "a dynamic import inside a template expression is an edge" {
  write_config
  seed_clean_tree
  printf 'const x = `a${import("../infrastructure/db")}b`;\nexport const y = x;\n' > src/domain/tpl.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db"* ]]
}

@test "a multi-line type-only re-export from a forbidden layer is classified" {
  write_config
  seed_clean_tree
  printf 'export type {\n  X,\n} from "../infrastructure/db";\n' > src/domain/type.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/type.ts"* ]]
}

@test "a split import (default binding on one line, from on the next) is classified" {
  write_config
  seed_clean_tree
  printf 'import defaultExport\n  from "../infrastructure/db";\n' > src/domain/split.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/split.ts"* ]]
}

@test "a computed dynamic import is reported as a coverage gap, not a pass" {
  write_config
  seed_clean_tree
  printf 'const p = "../infrastructure/db";\nconst m = import(p);\nexport const x = m;\n' > src/domain/dyn.ts
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_dynamic_import_unresolved"* ]]
}

@test "an unreadable classified source file is a coverage WARN, not a silent pass" {
  if [ "$(id -u)" -eq 0 ]; then
    skip "root can read a chmod 000 file"
  fi
  write_config
  seed_clean_tree
  printf 'export const a = 1;\n' > src/domain/unreadable.ts
  chmod 000 src/domain/unreadable.ts
  run node "$GATE"
  chmod 644 src/domain/unreadable.ts
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_source_unreadable"* ]]
}

@test "a symlink pointing outside the scan root is not read" {
  write_config
  seed_clean_tree
  OUTSIDE="$(mktemp)"
  printf 'import { x } from "../infrastructure/db";\n' > "$OUTSIDE"
  ln -s "$OUTSIDE" src/domain/link.ts
  run node "$GATE"
  rm -f "$OUTSIDE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_source_unreadable"* ]]
}

@test "uppercase-extension files match lowercase layer patterns" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**/*.ts"
    allowedImports: []
    forbiddenImports: ["src/infrastructure/**"]
  infrastructure:
    pattern: "src/infrastructure/**/*.ts"
    allowedImports: ["src/domain/**"]
YAML
  seed_clean_tree
  printf 'import { x } from "../infrastructure/db";\nexport const y = x;\n' > src/domain/UPPER.TS
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/UPPER.TS"* ]]
}

@test "a receiver-qualified obj.require(...) is not a dependency edge" {
  write_config
  seed_clean_tree
  printf 'const x = obj.require("../infrastructure/db");\nexport const y = x;\n' > src/domain/member.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "an unresolvable relative Python import is reported as a coverage gap" {
  write_config
  seed_clean_tree
  printf 'from ..missing import x\n' > src/domain/service.py
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_import_unresolved"* ]]
}

@test "an unresolvable internal Java import is reported as a coverage gap" {
  write_config
  seed_clean_tree
  mkdir -p src/infrastructure/db
  printf 'public class Db {}\n' > src/infrastructure/db/Db.java
  printf 'import src.infrastructure.Missing;\npublic class A {}\n' > src/domain/A.java
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_import_unresolved"* ]]
}

@test "a forbidden barrel import is enforced even under a broad allow rule" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: ["src/**"]
    forbiddenImports: ["src/infrastructure/**"]
  infrastructure:
    pattern: "src/infrastructure/**"
    allowedImports: []
YAML
  seed_clean_tree
  printf 'export const x = 1;\n' > src/infrastructure/index.ts
  printf 'import { x } from "../infrastructure";\nexport const y = x;\n' > src/domain/barrel.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"forbiddenImports"* ]]
  [[ "$output" == *"layer_violation_forbidden_import"* ]]
}

@test "an extensionless import allowed by a file-level pattern is not a violation" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
  infrastructure:
    pattern: "src/infrastructure/**"
    allowedImports: ["src/domain/entity.ts"]
YAML
  seed_clean_tree
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "a computed template require is a coverage gap, not a silent pass" {
  write_config
  seed_clean_tree
  printf 'const m = require(`../${part}/db`);\nexport const x = m;\n' > src/domain/comp.ts
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_dynamic_import_unresolved"* ]]
}

@test "a concatenated require specifier is a coverage gap" {
  write_config
  seed_clean_tree
  printf 'const m = require("../" + part);\nexport const x = m;\n' > src/domain/concat.ts
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"layer_dynamic_import_unresolved"* ]]
}

@test "a dynamic import inside a template expression on a continuation line is an edge" {
  write_config
  seed_clean_tree
  printf 'const t = `line\n${import("../infrastructure/db")}\n`;\nexport const y = t;\n' > src/domain/tpl2.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db"* ]]
}

@test "a split export-from clause is joined and classified" {
  write_config
  seed_clean_tree
  printf 'export { x }\nfrom "../infrastructure/db";\n' > src/domain/reexp.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/reexp.ts"* ]]
}

@test "a dynamic import in a multi-line template expression is an edge" {
  write_config
  seed_clean_tree
  printf 'const t = `x${\nimport("../infrastructure/db")\n}`;\nexport const y = t;\n' > src/domain/tpl3.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/infrastructure/db"* ]]
}

@test "a static template literal specifier is resolved as a literal" {
  write_config
  seed_clean_tree
  printf 'const m = require(`../infrastructure/db`);\nexport const x = m;\n' > src/domain/tpl4.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/tpl4.ts"* ]]
}

@test "the violation is named, not just counted -- a count alone is unactionable" {
  write_config
  seed_clean_tree
  printf 'import { x } from "../infrastructure/db";\nexport const y = x;\n' \
    > src/domain/violation.ts
  run node "$GATE"
  [[ "$output" == *"imports src/infrastructure/db"* ]]
}

@test "no layer config yields exit 3 and says so, never a silent pass" {
  seed_clean_tree
  # No explicit XP_GATE_LAYER_CONFIG: the default architecture.yaml is absent.
  run env -u XP_GATE_LAYER_CONFIG node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"NOT checked"* ]]
  [[ "$output" == *"no_layer_config"* ]]
}

@test "explicit XP_GATE_LAYER_CONFIG pointing to a missing file BLOCKS (exit 2)" {
  seed_clean_tree
  export XP_GATE_LAYER_CONFIG="$WORK/does-not-exist.yaml"
  run node "$GATE"
  [ "$status" -eq 2 ]
  [[ "$output" == *"layer_config_missing"* ]]
}

@test "a config with no usable layers is BLOCKED (exit 2), not silently passed" {
  printf 'version: 1\n' > "$XP_GATE_LAYER_CONFIG"
  seed_clean_tree
  run node "$GATE"
  [ "$status" -eq 2 ]
  [[ "$output" == *"layer_config_unparsable"* ]]
}

@test "a recorded baseline downgrades a known violation to WARN (exit 3)" {
  write_config
  seed_clean_tree
  printf 'import { x } from "../infrastructure/db";\nexport const y = x;\n' \
    > src/domain/violation.ts
  cat > "$XP_GATE_LAYER_BASELINE" <<'JSON'
{"accepted": ["src/domain/violation.ts\tdomain\tinfrastructure\tsrc/infrastructure/db"]}
JSON
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"baseline"* ]]
}

@test "a baseline does not excuse a NEW violation" {
  write_config
  seed_clean_tree
  printf 'import { x } from "../infrastructure/db";\nexport const a = x;\n' \
    > src/domain/known.ts
  cat > "$XP_GATE_LAYER_BASELINE" <<'JSON'
{"accepted": ["src/domain/known.ts\tdomain\tinfrastructure\tsrc/infrastructure/db"]}
JSON
  printf 'import { x } from "../infrastructure/db";\nexport const b = x;\n' \
    > src/domain/fresh.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/fresh.ts"* ]]
  [[ "$output" != *"src/domain/known.ts"* ]]
}

@test "allowedImports accepts a path glob, the form this repo's config uses" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
  shared:
    pattern: "src/shared/**"
    allowedImports: []
  application:
    pattern: "src/application/**"
    allowedImports: ["src/domain/**", "src/shared/**"]
YAML
  mkdir -p src/domain src/shared src/application
  printf 'export const d = 1;\n' > src/domain/d.ts
  printf 'export const s = 1;\n' > src/shared/s.ts
  printf 'import { d } from "../domain/d";\nimport { s } from "../shared/s";\nexport const a = d + s;\n' \
    > src/application/a.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "allowedImports also accepts a bare layer name" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
  application:
    pattern: "src/application/**"
    allowedImports: [domain]
YAML
  mkdir -p src/domain src/application
  printf 'export const d = 1;\n' > src/domain/d.ts
  printf 'import { d } from "../domain/d";\nexport const a = d;\n' > src/application/a.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "the longest matching pattern wins, so a nested layer beats its parent" {
  # Declared parent-first and again with a deeper layer: ordering must not
  # decide the verdict, or the same file would pass or fail depending on how
  # the YAML happens to be sorted.
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  infrastructure:
    pattern: "src/infrastructure/**"
    allowedImports: []
  domain:
    pattern: "src/domain/**"
    allowedImports: []
  infra_db:
    pattern: "src/infrastructure/db/**"
    allowedImports: ["src/domain/**"]
YAML
  mkdir -p src/domain src/infrastructure/db
  printf 'export const d = 1;\n' > src/domain/d.ts
  printf 'import { d } from "../../domain/d";\nexport const x = d;\n' \
    > src/infrastructure/db/x.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "imports outside any declared layer are not violations" {
  write_config
  seed_clean_tree
  mkdir -p scripts
  printf 'import { Entity } from "../src/domain/entity";\nexport const s = Entity;\n' \
    > scripts/tool.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "a commented-out import is not a violation" {
  write_config
  seed_clean_tree
  printf '// import { x } from "../infrastructure/db";\nexport const y = 1;\n' \
    > src/domain/commented.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "an untracked file is scanned -- agent-authored code is the case that matters" {
  # Regression: the first version used `git ls-files` (tracked only), so a
  # violation written into a not-yet-added file was invisible. That is exactly
  # the moment a check needs to fire, and it would have looked like a pass.
  write_config
  seed_clean_tree
  git init -q .
  git config user.email "t@example.com"
  git config user.name "t"
  git add -A
  printf 'import { x } from "../infrastructure/db";\nexport const y = x;\n' \
    > src/domain/untracked.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/untracked.ts"* ]]
}

@test "a gitignored file is not scanned" {
  write_config
  seed_clean_tree
  git init -q .
  git config user.email "t@example.com"
  git config user.name "t"
  printf 'dist/\n' > .gitignore
  git add -A
  mkdir -p dist
  printf 'import { x } from "../infrastructure/db";\n' > dist/bundle.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

# ── Round 5 review findings ──────────────────────────────────────────────────
# Both cases below cover paths that were missing from the first version and that
# each reproduce the #686 defect class one level deeper: a verdict that reads
# like "checked and clean" when nothing was checked.

@test "config whose layers match no file reports WARN, not PASS (vacuous run)" {
  # Declared layers exist in the config but classify none of the files present.
  # Before this case existed, that produced "0 violations" and exit 0, which is
  # exactly the silent-pass shape G-ARCH was built to remove. XP-Gate's own repo
  # is this situation: architecture.yaml ships a Clean Architecture template whose
  # directories do not exist here.
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["src/shared/**"]
  infrastructure:
    patterns: ["src/infrastructure/**"]
    allowedImports: []
YAML
  mkdir -p src/somewhere
  printf 'export const x = 1;\n' > src/somewhere/thing.ts
  run node "$GATE"
  [ "$status" -eq 3 ]
  [[ "$output" == *"nothing was actually checked"* ]]
  [[ "$output" == *"layer_config_matches_no_files"* ]]
}

@test "a classifying config still PASSes, so the vacuous guard is not over-broad" {
  # The counterpart to the case above: the guard must fire only when NOTHING was
  # classified. A config that classifies at least one file and finds no violation
  # is a real pass and must stay exit 0.
  write_config
  seed_clean_tree
  run node "$GATE"
  [ "$status" -eq 0 ]
  [[ "$output" == *"file(s) classified"* ]]
}

@test "a 'patterns:' array classifies files, same as singular 'pattern:'" {
  # The parser originally read only `pattern:`. A config using the natural
  # plural form -- the one a layer owning two directories has to write -- parsed
  # to an empty pattern list, matched nothing, and reported "0 violations". That
  # is the same silent pass as the vacuous-config case above, reached from a
  # valid-looking config instead of a mismatched one.
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    patterns: ["src/domain/**", "src/shared/**"]
    allowedImports: []
  infrastructure:
    patterns: ["src/infrastructure/**"]
    allowedImports: ["src/domain/**", "src/shared/**"]
YAML
  mkdir -p src/domain src/shared src/infrastructure
  printf 'export const v = 1;\n' > src/domain/a.ts
  printf 'export const s = 1;\n' > src/shared/b.ts
  printf 'import { v } from "../domain/a";\nexport const i = v;\n' > src/infrastructure/c.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
  # 3 files across 2 layers, all classified -- not the zero-classified warn.
  [[ "$output" == *"3 file(s) classified"* ]]
}

@test "a 'patterns:' array still catches a violation" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    patterns: ["src/domain/**", "src/shared/**"]
    allowedImports: []
  infrastructure:
    patterns: ["src/infrastructure/**"]
    allowedImports: ["src/domain/**"]
YAML
  mkdir -p src/domain src/infrastructure
  printf 'import { i } from "../infrastructure/c";\nexport const d = i;\n' > src/domain/a.ts
  printf 'export const i = 1;\n' > src/infrastructure/c.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"domain -> infrastructure"* ]]
}

# ── Round 6: two dead capabilities found by mutation-testing this checker ─────
# Both cases below are the same defect family the checker itself exists to
# remove, found one level deeper: a declared capability that does nothing while
# reading as protection. Each was discovered by injecting a violation that the
# checker failed to report. Before these fix, both were green.
#
# Rationale for putting them here rather than in a plan doc: a capability that
# is never asserted against a FAILING input is indistinguishable from one that
# does not exist, and this repository has already paid for that lesson twice.

@test "forbiddenImports blocks an import even when allowedImports permits the layer" {
  # `forbiddenImports` was parsed into a TSV column that nothing read. A project
  # that wrote `forbiddenImports: [...]` got no enforcement whatsoever -- the
  # declaration was dead config from the day it shipped, which is #686's defect
  # verbatim, inside the fix for #686.
  #
  # The case is built so allowedImports ALONE would pass: `application` allows
  # `domain` by name, and the forbidden rule is what must still block it. If the
  # forbidden arm is dead this exits 0; the fix makes it exit 1.
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
    forbiddenImports: []
  application:
    pattern: "src/application/**"
    allowedImports: ["domain"]
    forbiddenImports: ["domain"]
YAML
  mkdir -p src/domain src/application
  printf 'export const d = 1;\n' > src/domain/d.ts
  printf 'import { d } from "../domain/d";\nexport const a = d;\n' > src/application/a.ts
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"application -> domain"* ]]
  [[ "$output" == *"forbidden"* ]]
}

@test "forbiddenImports does not fire when the layer is not imported at all" {
  # Anti-vacuity counterpart: the forbidden arm must be a filter, not a blanket
  # failure. A config that forbids something nobody imports is a clean pass.
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
  application:
    pattern: "src/application/**"
    allowedImports: ["domain"]
    forbiddenImports: ["domain"]
YAML
  mkdir -p src/domain src/application
  printf 'export const d = 1;\n' > src/domain/d.ts
  printf 'export const a = 1;\n' > src/application/a.ts
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "a CommonJS require() crossing a layer boundary is a violation" {
  # The scanner matched only `from "..."` / `from '...'`. Every `.cjs` file in
  # this repository therefore had its dependencies entirely unscanned, and this
  # repo has 28 `.cjs` files, several of which import from the generated
  # `src/npm-package/` mirror. The blind spot is not hypothetical: it made the
  # checker report a clean tree while the exact edge its config forbids existed.
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
  infrastructure:
    pattern: "src/infrastructure/**"
    allowedImports: []
YAML
  mkdir -p src/domain src/infrastructure
  printf 'export const i = 1;\n' > src/infrastructure/c.js
  printf 'const { i } = require("../infrastructure/c");\nmodule.exports = { i };\n' \
    > src/domain/a.cjs
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/a.cjs"* ]]
  [[ "$output" == *"domain -> infrastructure"* ]]
}

@test "a require() that stays inside its own layer is not a violation" {
  # Anti-over-reach: adding require() support must not turn every same-layer
  # dependency into a finding.
  write_config
  seed_clean_tree
  printf 'const { Entity } = require("../domain/entity");\nmodule.exports = { Entity };\n' \
    > src/infrastructure/db.js
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "a require() inside a comment is not a violation" {
  # The comment skip runs before the import scan; a require() in prose must not
  # be reported, or every explanatory comment becomes a false block.
  write_config
  seed_clean_tree
  printf '// const { x } = require("../infrastructure/db");\nexport const y = 1;\n' \
    > src/domain/commented.cjs
  run node "$GATE"
  [ "$status" -eq 0 ]
}

@test "#1189: Rust crate:: imports crossing a forbidden layer are reported" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
    forbiddenImports: ["src/infrastructure/**"]
  infrastructure:
    pattern: "src/infrastructure/**"
    allowedImports: ["src/domain/**"]
    forbiddenImports: []
YAML
  mkdir -p src/domain src/infrastructure
  printf 'pub struct Entity;\n' > src/domain/entity.rs
  printf 'pub struct Store;\n' > src/infrastructure/db.rs
  printf 'use crate::infrastructure::db::Store;\n' > src/domain/service.rs
  run node "$GATE"
  [ "$status" -eq 1 ]
  [[ "$output" == *"src/domain/service.rs"* ]]
  [[ "$output" == *"domain -> infrastructure"* ]]
  [[ "$output" == *"src/infrastructure/db.rs"* ]]
}

@test "#1189: Rust allowed crate:: import across layers passes" {
  cat > "$XP_GATE_LAYER_CONFIG" <<'YAML'
version: 1
layers:
  domain:
    pattern: "src/domain/**"
    allowedImports: []
    forbiddenImports: []
  application:
    pattern: "src/application/**"
    allowedImports: ["src/domain/**"]
    forbiddenImports: []
YAML
  mkdir -p src/domain src/application
  printf 'pub struct Entity;\n' > src/domain/entity.rs
  printf 'use crate::domain::entity::Entity;\n' > src/application/service.rs
  run node "$GATE"
  [ "$status" -eq 0 ]
  [[ "$output" == *"2 file(s) classified"* ]]
  [[ "$output" == *"Layer boundaries verified"* ]]
}
