#!/usr/bin/env bats
# Java Quality G-COVERAGEests for Pre-commit Hook
# TDD: Write tests FIRST, then implement


# Default orchestrator scenario path (S6 migration); pin the checkout CLI.
XP_GATE_CLI="${XP_GATE_CLI:-$BATS_TEST_DIRNAME/../../src/npm-package/bin/xp-gate.js}"
export XP_GATE_CLI
# Local fixture: suppress CI/agent enforcement context.
unset CI XP_GATE_AGENT_SESSION
setup() {
  # Create temporary directory for test projects
  TEST_DIR="$(mktemp -d)"
  export TEST_DIR

  # #593: copy the hook's WHOLE supporting tree, not just pre-commit.
  #
  # The fixture used to copy only `pre-commit`, so every case died in the first
  # lines of the hook:
  #     FATAL: cannot load hook-module-resolution.sh (module resolution order is unavailable)
  # and produced no gate output at all. All 12 assertion cases failed — in CI and
  # locally alike — while asserting nothing about the Java adapter.
  #
  # Copied as directories (`-R`) rather than file by file: pre-commit sources ten
  # helpers from lib/, and a hand-listed subset goes stale the next time one is
  # added — which is exactly how this fixture drifted.
  cp "${BATS_TEST_DIRNAME}/../pre-commit" "${TEST_DIR}/pre-commit"
  cp "${BATS_TEST_DIRNAME}/../adapter-common.sh" "${TEST_DIR}/adapter-common.sh"
  cp "${BATS_TEST_DIRNAME}/../hook-module-resolution.sh" "${TEST_DIR}/hook-module-resolution.sh"
  mkdir -p "${TEST_DIR}/lib" "${TEST_DIR}/adapters"
  cp -R "${BATS_TEST_DIRNAME}/../lib/." "${TEST_DIR}/lib/"
  cp -R "${BATS_TEST_DIRNAME}/../adapters/." "${TEST_DIR}/adapters/"
  # #798: pre-commit is now a preamble + one driver call + an epilogue, and the
  # gate bodies live in gate-entries/gate-<KEY>-entry.sh, sourced from
  # SCRIPT_DIR. Copying only pre-commit produced a hook that ran the preamble and
  # then had no gate bodies at all -- the same fixture drift the #593 note above
  # describes, one directory later.
  cp "${BATS_TEST_DIRNAME}/../gate-driver.sh" "${TEST_DIR}/gate-driver.sh"
  cp "${BATS_TEST_DIRNAME}/../gate-registry.sh" "${TEST_DIR}/gate-registry.sh"
  mkdir -p "${TEST_DIR}/gate-entries"
  cp -R "${BATS_TEST_DIRNAME}/../gate-entries/." "${TEST_DIR}/gate-entries/"
  chmod +x "${TEST_DIR}/pre-commit"

  # Initialize git repo
  cd "$TEST_DIR"
  git init --quiet
  git config user.email "test@test.com"
  git config user.name "Test User"
  # #593: `git init` leaves the repo on master/main, which G-VERSION treats as
  # PROTECTED and exits on:
  #     ERROR: Committing to a protected branch without VERSION/CHANGELOG update.
  # A feature branch is what a real user commits on anyway.
  git checkout --quiet -b feature/java-gate-fixture
  # #593: G-ARCH BLOCKS when neither .archlint.yaml nor architecture.yaml exists:
  #     ❌ ARCHITECTURE CONFIG MISSING - COMMIT BLOCKED
  # These fixtures exercise the JAVA adapter, which runs in G-LINT — but G-ARCH
  # would abort the hook first, so the Java tools the cases assert on were never
  # consulted. `.architecture-skip` is the hook's own documented exemption:
  #     ⏭️  SKIPPED - Architecture validation (.architecture-skip exemption)
  # Adding it scopes each case to the gate it is actually about.
  : > .architecture-skip
  mkdir -p .xp-gate && echo '{}' > .xp-gate/lint-baseline.json
  # The engine cases assert on the hook's own verdict vocabulary, so each decides
  # for itself what is reachable: the "no engine" case strips the analysis tools
  # from PATH, the "engine configured" case puts replacement stubs on it, and the
  # rest inherit. Without the reset, a case that prepended a tool directory left
  # it on PATH for every later case in the same file.
  JAVA_GATE_BASE_PATH="$PATH"
  export JAVA_GATE_BASE_PATH

  # Keep the injected hook support tree out of the staged set, so the adapter
  # only ever sees the fixture's own project files.
  cat >> .git/info/exclude <<'EOF'
stub-bin/
pre-commit
adapter-common.sh
hook-module-resolution.sh
.architecture-skip
lib/
adapters/
plugins/
gate-driver.sh
gate-registry.sh
gate-entries/
EOF
}

teardown() {
  # Clean up temporary directory
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# #593: materialise a real .java source file in the fixture.
#
# `git add .` of a pom.xml alone stages NO .java file, so G-LINT sees "no code
# files changed" and SKIPs before the Java adapter is ever routed:
#     G-LINT: Code Quality                          SKIP
# Cases that assert on Java tooling therefore could not pass no matter what the
# adapter did. With a .java file staged the adapter runs and prints the tool
# output these cases are looking for.
add_java_source() {
  mkdir -p src/main/java/com/test
  cat > src/main/java/com/test/App.java <<'EOF'
package com.test;

/** Fixture entry point. */
public class App {
    /** Main method. */
    public static void main(String[] args) {
        System.out.println("fixture");
    }
}
EOF
  # G-TEST/G-COVERAGE pairs every source file with a test and BLOCKs a source without one
  # before G-LINT's Java verdict is ever observed.
  cat > src/main/java/com/test/AppTest.java <<'EOF'
package com.test;

/** Fixture companion for App. */
public class AppTest {
}
EOF
}

# Run the fixture hook with no Java static-analysis engine reachable, so what the
# hook prints is its own "nothing could run" verdict and not the host's engines.
#
# This SHADOWS the engines instead of rebuilding PATH from scratch. An earlier
# version kept only a hand-picked tool list and prepended it, which broke on
# Windows: git there shells out to MSYS helpers (and prints "Top-level not
# found"), so `git diff --cached` returned nothing and the hook concluded "no
# code files changed" -- G-LINT never reached the adapter, and the case failed
# for a reason that had nothing to do with Java. Shadowing leaves the real PATH
# intact (git, coreutils, MSYS all present) and only makes `command -v <engine>`
# resolve to a stub that reports itself as not installed.
run_isolated_pre_commit() {
  local shadow="$TEST_DIR/stub-bin/shadow" tool
  mkdir -p "$shadow"
  for tool in wc-java-lint checkstyle pmd spotbugs simian lizard; do
    printf '#!/usr/bin/env bash\nexit 127\n' > "$shadow/$tool"
    chmod +x "$shadow/$tool"
  done
  # Isolated HOME for the same reason as the legacy-engine cases: the adapter
  # tiers prefer the machine's global install (~/.config/xp-gate/adapters) over
  # the fixture's own copy, and a PATH-only isolation cannot reach that tier.
  HOME="$TEST_DIR/home" PATH="$shadow:$JAVA_GATE_BASE_PATH" run ./pre-commit
}

# The Java adapter fixtures are about G-LINT engine selection. Keep G-BUILD's
# Maven build-integrity probe deterministic: a real Maven invocation may need
# to download plugins and can hit network/registry limits in CI.
make_mvn_compile_stub() {
  mkdir -p "$TEST_DIR/mvn-bin"
  cat > "$TEST_DIR/mvn-bin/mvn" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "-version" ] || [ "${1:-}" = "--version" ]; then
  echo 'Apache Maven 3.9.16'
  exit 0
fi
exit 0
EOF
  chmod +x "$TEST_DIR/mvn-bin/mvn"
  PATH="$TEST_DIR/mvn-bin:$JAVA_GATE_BASE_PATH"
  export PATH
}

# -----------------------------------------------------------------------------
# Test: Java project detected when pom.xml exists
# -----------------------------------------------------------------------------
@test "Java project detected when pom.xml exists" {
  # Create a minimal Maven project
  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
</project>
EOF

  git add .

  # Run pre-commit and check it detects Java (will fail due to missing mvn, but should show Java detection)
  run ./pre-commit

  # Should detect Java project or show mvn/maven requirement
  [[ "$output" == *"java"* ]] || [[ "$output" == *"Java"* ]] || [[ "$output" == *"mvn"* ]] || [[ "$output" == *"Maven"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Java project detected when build.gradle exists
# -----------------------------------------------------------------------------
@test "Java project detected when build.gradle exists" {
  # Create a minimal Gradle project
  cat > build.gradle << 'EOF'
plugins {
    id 'java'
}

repositories {
    mavenCentral()
}
EOF

  git add .

  # Run pre-commit
  run ./pre-commit

  # Should detect Java project or show gradle requirement
  [[ "$output" == *"java"* ]] || [[ "$output" == *"Java"* ]] || [[ "$output" == *"gradle"* ]] || [[ "$output" == *"Gradle"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Java project detected when build.gradle.kts exists
# -----------------------------------------------------------------------------
@test "Java project detected when build.gradle.kts exists" {
  # Create a minimal Gradle Kotlin project
  cat > build.gradle.kts << 'EOF'
plugins {
    java
}

repositories {
    mavenCentral()
}
EOF

  git add .

  # Run pre-commit
  run ./pre-commit

  # Should detect Java project or show gradle requirement
  [[ "$output" == *"java"* ]] || [[ "$output" == *"Java"* ]] || [[ "$output" == *"gradle"* ]] || [[ "$output" == *"Gradle"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: the Java static-analysis verdict is reported for a Maven project
#
# #599: the three cases that used to live here ("CheckStyle mentioned", "PMD
# mentioned", "SpotBugs mentioned") wrote a pom.xml declaring that specific
# Maven plugin and then asserted the PLUGIN NAME appeared in the hook output.
# That never tested the adapter: the adapter does not invoke Maven lint plugins
# at all. It prefers `wc-java-lint check --staged --format json`, and only when
# that engine is absent does it fall back to bare `checkstyle` / `pmd`
# executables (githooks/adapters/java.sh run_legacy_analysis). SpotBugs is not
# an engine the adapter knows about, so "SpotBugs mentioned" could only pass by
# accident — it did locally (wc-java-lint installed, its summary text mentions
# it) and could not on a runner without it.
#
# What actually matters, and what is asserted here instead:
#   - a Maven Java project with a staged .java file reaches the Java adapter;
#   - the adapter reports a VERDICT for Java static analysis, whichever engine
#     it found; and
#   - when no engine is available it says so explicitly (WARN/ENVIRONMENT
#     ERROR) rather than silently passing.
# That holds identically whether or not wc-java-lint, checkstyle, pmd, or Maven
# are installed, so the case is no longer a lottery on the runner's toolset.
# -----------------------------------------------------------------------------
@test "Maven Java project gets a Java static-analysis verdict" {
  make_mvn_compile_stub
  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
</project>
EOF

  # #593: stage a real .java file so G-LINT routes to the Java adapter.
  add_java_source
  git add .

  run_isolated_pre_commit
  echo "$output"

  # The adapter must reach a Java static-analysis VERDICT. Assert the verdict
  # vocabulary, not the engine name: any of "clean"/PASS, a violation report, an
  # explicit no-engine WARN, or an ENVIRONMENT ERROR is a real judgment. A
  # bare mention of an engine name proves nothing — the hook prints engine
  # names in its banners too, which is exactly how a "silently PASS with no
  # engine" regression could still light up an engine-name assertion.
  local got_verdict=false
  [[ "$output" == *"wc-java-lint: clean"* ]] && got_verdict=true
  [[ "$output" == *"wc-java-lint:"*"violation"* ]] && got_verdict=true
  [[ "$output" == *"No Java static-analysis engine available"* ]] && got_verdict=true
  # wc-java-lint found on PATH but not usable (broken install, wrong arch, a
  # shadowing stub) is fail-closed by design (#507): BLOCK, not a silent pass.
  [[ "$output" == *"wc-java-lint failed with exit code"* ]] && got_verdict=true
  [[ "$output" == *"wc-java-lint unusable"* ]] && got_verdict=true
  [[ "$output" == *"ENVIRONMENT ERROR"* ]] && got_verdict=true
  [[ "$output" == *"XP_G1_REASON"* ]] && got_verdict=true
  [ "$got_verdict" = true ] || {
    echo "the Java adapter produced no static-analysis verdict at all"
    return 1
  }

  # A verdict must never be a silent clean pass while nothing was measured.
  [[ "$output" != *"✅ PASSED - no Java engine available"* ]] || {
    echo "the adapter reported a clean pass while no Java engine ran"
    return 1
  }
}

@test "Maven Java project with a lint engine configured still reaches the adapter" {
  make_mvn_compile_stub
  # A pom.xml naming Maven lint plugins must not break, or short-circuit, the
  # adapter's own engine selection.
  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-checkstyle-plugin</artifactId>
                <version>3.3.1</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-pmd-plugin</artifactId>
                <version>3.21.2</version>
            </plugin>
        </plugins>
    </build>
</project>
EOF

  add_java_source
  git add .

  # A configured engine must still be SELECTED and its verdict still reach the
  # adapter. Using one that answers here (rather than reaching for the host's
  # copies, whose behaviour is not this case's subject) keeps the assertion
  # about engine selection instead of about whichever engines happen to be
  # installed.
  cat > src/wc-java-lint <<'STUB'
#!/usr/bin/env bash
echo '[]'
exit 0
STUB
  chmod +x src/wc-java-lint
  PATH="$TEST_DIR/src:$JAVA_GATE_BASE_PATH" run ./pre-commit
  echo "$output"

  [[ "$output" == *"wc-java-lint"* ]] || {
    echo "the configured lint plugin made the adapter skip its engine selection"
    return 1
  }
  # Same verdict-vocabulary assertion as the case above: naming the plugins in
  # pom.xml must neither break engine selection nor substitute for it.
  local got_verdict=false
  [[ "$output" == *"wc-java-lint: clean"* ]] && got_verdict=true
  [[ "$output" == *"wc-java-lint:"*"violation"* ]] && got_verdict=true
  [[ "$output" == *"No Java static-analysis engine available"* ]] && got_verdict=true
  [[ "$output" == *"wc-java-lint failed with exit code"* ]] && got_verdict=true
  [[ "$output" == *"wc-java-lint unusable"* ]] && got_verdict=true
  [[ "$output" == *"ENVIRONMENT ERROR"* ]] && got_verdict=true
  [[ "$output" == *"XP_G1_REASON"* ]] && got_verdict=true
  [ "$got_verdict" = true ] || {
    echo "the Java adapter produced no static-analysis verdict at all"
    return 1
  }
}

# -----------------------------------------------------------------------------
# Test: Gradle and Maven project detection still picks a build system
# (kept separate from engine availability: detection is adapter-local)
# -----------------------------------------------------------------------------

# -----------------------------------------------------------------------------
# Test: Tests run via Maven
# -----------------------------------------------------------------------------
@test "Tests run via Maven when test directory exists" {
  # Skip if mvn not installed
  if ! command -v mvn &> /dev/null; then
    skip "Maven not installed"
  fi

  # Create a Maven project with tests
  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
    <dependencies>
        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <version>5.10.0</version>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
EOF

  mkdir -p src/test/java/com/test
  touch src/test/java/com/test/DummyTest.java

  git add .

  # Run pre-commit - should attempt to run tests
  run ./pre-commit

  # Should mention test execution or require Maven
  [[ "$output" == *"test"* ]] || [[ "$output" == *"Test"* ]] || [[ "$output" == *"mvn"* ]] || [[ "$output" == *"Maven"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Tests run via Gradle
# -----------------------------------------------------------------------------
@test "Tests run via Gradle when test directory exists" {
  # Create a Gradle project with tests
  cat > build.gradle << 'EOF'
plugins {
    id 'java'
}

repositories {
    mavenCentral()
}

dependencies {
    testImplementation 'org.junit.jupiter:junit-jupiter:5.10.0'
    testRuntimeOnly 'org.junit.platform:junit-platform-launcher'
}

test {
    useJUnitPlatform()
}
EOF

  mkdir -p src/test/java/com/test
  touch src/test/java/com/test/DummyTest.java

  git add .

  # Run pre-commit - should attempt to run tests
  run ./pre-commit

  # Should mention test execution or require Gradle
  [[ "$output" == *"test"* ]] || [[ "$output" == *"Test"* ]] || [[ "$output" == *"gradle"* ]] || [[ "$output" == *"Gradle"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Java project with clean code passes static analysis detection
# -----------------------------------------------------------------------------
@test "Java project with clean code passes static analysis detection" {
  # Create a minimal Maven project
  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
</project>
EOF

  git add .

  # Run pre-commit
  run ./pre-commit

  # Should detect Java and process it (may fail on missing tools, but should process)
  [[ "$output" == *"java"* ]] || [[ "$output" == *"Java"* ]] || [[ "$output" == *"mvn"* ]] || [[ "$output" == *"Maven"* ]] || [[ "$output" == *"Gate"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Gradle Kotlin DSL project detection with settings.gradle.kts
# -----------------------------------------------------------------------------
@test "Gradle Kotlin DSL project detection with settings.gradle.kts" {
  # Create a Gradle Kotlin project with settings file
  cat > settings.gradle.kts << 'EOF'
rootProject.name = "test-project"
EOF

  cat > build.gradle.kts << 'EOF'
plugins {
    java
}

repositories {
    mavenCentral()
}
EOF

  git add .

  # Run pre-commit
  run ./pre-commit

  # Should detect Java project or show gradle requirement
  [[ "$output" == *"java"* ]] || [[ "$output" == *"Java"* ]] || [[ "$output" == *"gradle"* ]] || [[ "$output" == *"Gradle"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Java language detection priority
# -----------------------------------------------------------------------------
@test "Java detection with both pom.xml and build.gradle prefers Maven" {
  # Create both Maven and Gradle files
  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
</project>
EOF

  cat > build.gradle << 'EOF'
plugins {
    id 'java'
}
EOF

  git add .

  # Run pre-commit - should detect as Java (Maven or Gradle both work)
  run ./pre-commit

  # Should detect Java project (Maven should take precedence or both should work)
  [[ "$output" == *"java"* ]] || [[ "$output" == *"Java"* ]] || [[ "$output" == *"mvn"* ]] || [[ "$output" == *"Maven"* ]] || [[ "$output" == *"gradle"* ]] || [[ "$output" == *"Gradle"* ]] || [[ "$output" == *"ENVIRONMENT ERROR"* ]]
}

# -----------------------------------------------------------------------------
# Test: Missing Maven tool produces environment error
# -----------------------------------------------------------------------------
@test "Missing Maven tool produces environment error" {
  # Skip if mvn is installed
  if command -v mvn &> /dev/null; then
    skip "Maven is installed, cannot test missing tool scenario"
  fi

  cat > pom.xml << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.test</groupId>
    <artifactId>test-project</artifactId>
    <version>1.0.0</version>
</project>
EOF
  add_java_source

  git add .

  # Run pre-commit
  run ./pre-commit

  # Should fail with environment error
  [ "$status" -ne 0 ]
  [[ "$output" == *"ENVIRONMENT ERROR"* ]] || [[ "$output" == *"mvn"* ]] || [[ "$output" == *"Maven"* ]]
}

# -----------------------------------------------------------------------------
# Test: An installed-but-broken legacy engine is reported as an environment
# problem, not as a code violation
#
# checkstyle can be on PATH and still be unrunnable (wrapper script without a
# JRE behind it). run_legacy_analysis treated any non-zero exit as "found
# violations" and BLOCKed the commit with no clue that the tool never ran, and
# the exit code leaked into the p3c pipeline that follows. Both are the same
# defect: an engine that could not execute is not evidence about the code.
# -----------------------------------------------------------------------------
@test "Unrunnable legacy engine reports environment reason, not violations" {
  ADAPTER_UNDER_TEST="${BATS_TEST_DIRNAME}/../adapters/java.sh"
  # No pom.xml / gradle file: the p3c and whalecloud phases are build-tool
  # driven, so they stay out of the evidence under test. What is asserted is
  # the legacy chain itself, driven through the same function the hook's
  # gate-1 arm calls. (run_isolated_pre_commit's HOME/PATH isolation applies as
  # well, since the later cases drive the adapter directly too.)
  add_java_source

  # A checkstyle that is present but cannot start its JVM: the shape a user
  # with a launcher script but no JRE gets. It used to be counted as a
  # violation and BLOCKed the commit (#507).
  mkdir -p stub-bin
  cat > stub-bin/checkstyle << 'EOF'
#!/usr/bin/env bash
echo "$0: line 14: exec: java: not found" >&2
exit 127
EOF
  cat > stub-bin/pmd << 'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x stub-bin/checkstyle stub-bin/pmd
  cat >> .git/info/exclude << 'EOF'
stub-bin/
EOF

  git add .

  # Isolated HOME: the adapter tiers prefer the machine's global install
  # (~/.config/xp-gate/adapters) over the fixture's own copy, so without it
  # this case would assert against whatever version is installed on the host.
  # The adapter is driven directly instead of through ./pre-commit because
  # later gates fail for reasons unrelated to the verdict under test.
  (
    set +e
    cd "$TEST_DIR" || exit 90
    export HOME="$TEST_DIR/home"
    export PATH="$TEST_DIR/stub-bin:$PATH"
    # shellcheck source=/dev/null
    source "$ADAPTER_UNDER_TEST"
    # The primary engine SHORT-CIRCUITS the legacy chain and its discovery
    # probes `command -v`, which a stub cannot hide. On a host that has
    # wc-java-lint (this developer machine does, CI does not) the primary
    # engine graded the file and the legacy path under test never ran -- so
    # the case measured the wrong engine and only went red where the tool is
    # installed. Define it as absent, exactly as the sibling case below does.
    wc_java_lint_bin() { return 1; }
    run_static_analysis
    echo "VERDICT:$?"
  ) > "$TEST_DIR/g1.out" 2>&1

  output="$(cat "$TEST_DIR/g1.out")"
  [[ "$output" != *"legacy Java analysis found violations"* ]]
  [[ "$output" == *"legacy engine checkstyle cannot run"* ]]
  [[ "$output" == *"XP_G1_REASON: legacy engine checkstyle cannot run"* ]]
  [[ "$output" == *"VERDICT:3"* ]]
}

# -----------------------------------------------------------------------------
# Test: A legacy engine that reports violations still BLOCKs
#
# The "cannot run" downgrade above must not swallow real verdicts.
# -----------------------------------------------------------------------------
@test "Legacy engine reporting violations still blocks" {
  ADAPTER_UNDER_TEST="${BATS_TEST_DIRNAME}/../adapters/java.sh"
  cat > build.gradle << 'EOF'
plugins {
    id 'java'
}
EOF
  add_java_source
  # The legacy resolver requires an explicit/project config. The finding under test
  # is the stub's rc=1, not config discovery, so provide a fixture config rather than
  # relying on a host-global Checkstyle installation or default path.
  printf '<module name="Checker"/>\n' > .checkstyle.xml
  export XP_GATE_CHECKSTYLE_CONFIG="$TEST_DIR/.checkstyle.xml"

  # Only checkstyle's verdict is under test; the run below defines the primary
  # engine as not installed so the legacy chain is the one being exercised.
  mkdir -p stub-bin
  cat > stub-bin/checkstyle <<'EOF'
#!/usr/bin/env bash
echo "[WARN] App.java:4: Missing a Javadoc comment."
exit 1
EOF
  chmod +x stub-bin/checkstyle
  cat >> .git/info/exclude <<'EOF'
stub-bin/
EOF

  git add .

  # pmd is left on PATH when present, so stub it too: only checkstyle's verdict
  # should be under test.
  cat > stub-bin/pmd <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x stub-bin/pmd

  # wc-java-lint SHORT-CIRCUITS the legacy chain and its discovery probes
  # `command -v`, which cannot be hidden by a stub, so this case runs the
  # legacy chain where the primary engine is DEFINED as not installed.
  (
    set +e
    cd "$TEST_DIR" || exit 90
    export HOME="$TEST_DIR/home"
    export PATH="$TEST_DIR/stub-bin:$PATH"
    # shellcheck source=/dev/null
    source "$ADAPTER_UNDER_TEST"
    wc_java_lint_bin() { return 1; }
    run_static_analysis
    echo "VERDICT:$?"
  ) > "$TEST_DIR/g1.out" 2>&1

  output="$(cat "$TEST_DIR/g1.out")"
  [[ "$output" == *"legacy Java analysis found violations"* ]]
  [[ "$output" != *"XP_G1_REASON: legacy engine"* ]]
  [[ "$output" == *"VERDICT:1"* ]]
}

# -----------------------------------------------------------------------------
# Test: Missing Gradle tool produces environment error
# -----------------------------------------------------------------------------
@test "Missing Gradle tool produces environment error" {
  # Skip if gradle is installed
  if command -v ./gradlew &> /dev/null || command -v gradle &> /dev/null; then
    skip "Gradle is installed, cannot test missing tool scenario"
  fi

  cat > build.gradle << 'EOF'
plugins {
    id 'java'
}
EOF
  # G-COMPILER also sees the Gradle marker. Give its javac path an actual source so
  # this test reaches the adapter's "Gradle missing" verdict instead of failing
  # earlier with javac's unrelated "no source files" error.
  add_java_source

  git add .

  # Run pre-commit
  run ./pre-commit

  # Should fail with environment error
  [ "$status" -ne 0 ]
  [[ "$output" == *"ENVIRONMENT ERROR"* ]] || [[ "$output" == *"gradle"* ]] || [[ "$output" == *"Gradle"* ]]
}
