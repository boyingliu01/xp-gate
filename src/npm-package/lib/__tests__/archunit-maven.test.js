/**
 * @test REQ-692
 * @intent ARCH-05 integration: generated scaffold compiles and runs on a real
 *         Maven project (AC-2), passes with no violations (AC-4), and fails
 *         when a violating class is introduced (AC-3).
 * @covers AC-692-02, AC-692-03, AC-692-04
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { scaffoldArchUnit } = require('../archunit-scaffold.js');

const POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.acme</groupId><artifactId>archunit-fixture</artifactId><version>1.0-SNAPSHOT</version>
  <properties><maven.compiler.release>21</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
  <dependencies>
    <dependency><groupId>com.tngtech.archunit</groupId><artifactId>archunit-junit5</artifactId><version>1.3.0</version><scope>test</scope></dependency>
    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.10.2</version><scope>test</scope></dependency>
  </dependencies>
  <build><plugins><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId><version>3.2.5</version></plugin></plugins></build>
</project>
`;

function mvnTest(root) {
  try {
    return spawnSync('mvn', ['-q', '-o', 'test', '-Dtest=*Architecture*'], {
      cwd: root, encoding: 'utf8', timeout: 120000,
    });
  } catch (err) {
    throw new Error(`maven invocation failed: ${err.message}`);
  }
}

function canUseMavenOffline() {
  if (process.env.XP_GATE_SKIP_MAVEN) return false;
  try {
    const version = spawnSync('mvn', ['--version'], { encoding: 'utf8' });
    if (version.status !== 0) return false;
    const resources = spawnSync('bash', ['-lc', 'test -d "$HOME/.m2/repository/org/apache/maven/plugins/maven-resources-plugin/3.4.0"'], { encoding: 'utf8' });
    return resources.status === 0;
  } catch {
    return false;
  }
}

const describeMaven = canUseMavenOffline() ? describe : describe.skip;

describeMaven('ARCH-05 Maven integration (#692 AC-2/3/4)', () => {
  it('AC-692-02/04: scaffold compiles and all rules pass on a clean project', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-archunit-'));
    fs.writeFileSync(path.join(root, 'pom.xml'), POM);
    fs.mkdirSync(path.join(root, 'src', 'main', 'java', 'com', 'acme', 'domain'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'main', 'java', 'com', 'acme', 'domain', 'Clean.java'),
      'package com.acme.domain;\npublic class Clean { private String name; }\n');
    const res = scaffoldArchUnit({ root, template: 'both' });
    expect(res.written).toHaveLength(2);
    const r = mvnTest(root);
    if (r.status !== 0) {
      // Surface the compiler/test output for diagnosis.
      throw new Error(`maven clean run failed:\n${r.stdout}\n${r.stderr}`);
    }
    expect(r.status).toBe(0);
    fs.rmSync(root, { recursive: true, force: true });
  }, 180000);

  it('AC-692-03: a violating domain field makes the corresponding rule test fail', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-archunit-'));
    fs.writeFileSync(path.join(root, 'pom.xml'), POM);
    fs.mkdirSync(path.join(root, 'src', 'main', 'java', 'com', 'acme', 'domain'), { recursive: true });
    // Public field in ..domain.. violates R13.
    fs.writeFileSync(path.join(root, 'src', 'main', 'java', 'com', 'acme', 'domain', 'Bad.java'),
      'package com.acme.domain;\npublic class Bad { public String name; }\n');
    scaffoldArchUnit({ root, template: 'both' });
    const r = mvnTest(root);
    expect(r.status).not.toBe(0); // violation must fail at least one rule
    fs.rmSync(root, { recursive: true, force: true });
  }, 180000);
});
