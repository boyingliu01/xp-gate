#!/usr/bin/env bats
# @test REQ-693
# @intent ARCH-06: Gate 6's coverage helper must compute the 33-rule matrix from
#         a project's ArchUnit test sources and expose a four-state verdict, so
#         uncovered ERROR rules cannot read as a clean pass.
# @covers AC-693-01, AC-693-02, AC-693-03, AC-693-04, AC-693-05, AC-693-06

REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
GATE6="$REPO/githooks/gate-entries/gate-6-entry.sh"
MODULE="$REPO/src/npm-package/lib/arch-coverage.js"

setup() {
  WORK="$(mktemp -d)"
  export XP_GATE_ARCH_COVERAGE_MODULE="$MODULE"
  . "$GATE6"
  cd "$WORK"
}

teardown() {
  cd /
  rm -rf "$WORK"
}

@test "AC-693-03: uncovered ERROR rules produce FAIL with machine JSON" {
  mkdir -p src/test/java/com/acme
  printf '@ArchTest static final ArchRule R01_test = ...;\n' > src/test/java/com/acme/AArchitectureTest.java
  _gate6_arch_coverage
  [ "$GATE_6_COV_STATUS" = "FAIL" ]
  [ "$GATE_6_COV_REASON" = "architecture_rules_uncovered" ]
  echo "$GATE_6_ARCH_COVERAGE_JSON" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));if(d.status!=="FAIL"||d.covered!==1||!d.errorMissing.includes("R02"))process.exit(1)'
}

@test "AC-693-04: .architecture-skip turns incomplete coverage into DEBT" {
  mkdir -p src/test/java/com/acme
  printf '@ArchTest static final ArchRule R01_test = ...;\n' > src/test/java/com/acme/AArchitectureTest.java
  : > .architecture-skip
  _gate6_arch_coverage
  [ "$GATE_6_COV_STATUS" = "DEBT" ]
  [ "$GATE_6_COV_REASON" = "architecture_skip_exemption" ]
}

@test "AC-693-05: no tests produce SKIP with architecture_not_configured" {
  mkdir -p src/main/java/com/acme
  printf 'public class Foo {}\n' > src/main/java/com/acme/Foo.java
  _gate6_arch_coverage
  [ "$GATE_6_COV_STATUS" = "SKIP" ]
  [ "$GATE_6_COV_REASON" = "architecture_not_configured" ]
  [ "$GATE_6_COV_STATUS" != "PASS" ]
}

@test "AC-693-03: all ERROR rules covered produce PASS" {
  mkdir -p src/test/java/com/acme
  node -e '
    const {ERROR_IDS}=require(process.argv[1]);
    const fs=require("fs");
    fs.writeFileSync("src/test/java/com/acme/AllArchitectureTest.java", ERROR_IDS.map(id=>"@ArchTest static final ArchRule "+id.replace(/-/g,"_")+"_test = ...;").join("\n"));
  ' "$MODULE"
  _gate6_arch_coverage
  [ "$GATE_6_COV_STATUS" = "PASS" ]
  [ "$GATE_6_COV_REASON" = "" ]
}

@test "AC-693-02: human matrix lines are printed" {
  mkdir -p src/test/java/com/acme
  printf '@ArchTest static final ArchRule R01_test = ...;\n' > src/test/java/com/acme/AArchitectureTest.java
  run _gate6_arch_coverage
  [[ "$output" == *"java architecture rules: 1/33 covered"* ]]
  [[ "$output" == *"uncovered ERROR"* ]]
}

@test "FC-02: missing coverage module fails closed (SKIP, not PASS)" {
  mkdir -p src/test/java/com/acme
  printf '@ArchTest static final ArchRule R01_test = ...;\n' > src/test/java/com/acme/AArchitectureTest.java
  XP_GATE_ARCH_COVERAGE_MODULE="/nonexistent/arch-coverage.js"
  export XP_GATE_ARCH_COVERAGE_MODULE
  _gate6_arch_coverage
  [ "$GATE_6_COV_STATUS" = "SKIP" ]
  [ "$GATE_6_COV_REASON" = "architecture_coverage_unavailable" ]
  [ "$GATE_6_COV_STATUS" != "PASS" ]
}

@test "FC-05: malformed coverage result fails closed (SKIP, not PASS)" {
  mkdir -p src/test/java/com/acme
  printf '@ArchTest static final ArchRule R01_test = ...;\n' > src/test/java/com/acme/AArchitectureTest.java
  cat > "$WORK/fake-module.js" <<'JS'
module.exports = { computeArchCoverage: () => ({}), toJson: () => ({ status: "BOGUS" }) };
JS
  XP_GATE_ARCH_COVERAGE_MODULE="$WORK/fake-module.js"
  export XP_GATE_ARCH_COVERAGE_MODULE
  _gate6_arch_coverage
  [ "$GATE_6_COV_STATUS" = "SKIP" ]
  [ "$GATE_6_COV_REASON" = "architecture_coverage_unavailable" ]
  [ "$GATE_6_COV_STATUS" != "PASS" ]
}
