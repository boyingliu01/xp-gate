/**
 * @test REQ-960 Which files count as "our project" is one definition, not four.
 *
 * @intent #960 measured Gate 3 against Gate 2/4 on real repositories and found the
 *         same repository graded by two different file populations:
 *
 *             AI在线动态组件   project sources 11, dependency sources 18,874
 *             Gate 3 reported 16,163 CCN violations over the whole population,
 *             but only 22 belong to the project. A 734x overstatement.
 *
 *         The cause is not a missing filter in Gate 3 (filterSourceFiles applies the
 *         extension rule and nothing else). It is that "which files are project code"
 *         is answered FIVE times, each slightly differently:
 *
 *             shell   githooks/lib/jscpd-run.sh   JSCPD_BUILD_OUTPUT_PATTERNS
 *             TS      src/gates/test-layers.ts    SKIPPED_DIRECTORIES
 *             TS      src/gates/python-health.ts  SIGNAL_SKIP_DIRS
 *             TS      src/gates/pbt-detect.ts     SKIPPED_DIRS (node_modules, .git, dist)
 *             TS      src/gates/gate-3.ts         nothing at all
 *
 *         This module is the single answer, and the tests below pin it against the
 *         shell pattern -- the one definition that has been maintained, because it is
 *         the one the commit path enforces.
 *
 * @covers AC-960-01, AC-960-02, AC-960-03, AC-960-04
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  isProjectFile,
  buildOutputPatterns,
  partitionProjectFiles,
} from '../project-files';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

describe('#960 one definition of "project file"', () => {
  it('AC-960-01: dependency and build-output trees are not project files', () => {
    // The measured case: these are what Gate 3 was grading in place of the project.
    const dependencies = [
      'node_modules/typescript/lib/tsc.js',
      'packages/app/node_modules/lodash/index.js',   // nested, monorepo shape
      'dist/bundle.js',
      'build/out/main.js',
      'target/classes/App.java',
      'coverage/lcov-report/app.js',
      'out/Release/app.js',
      'vendor/github.com/x/y.go',
      '__pycache__/mod.cpython-311.pyc',
      '.next/server/page.js',
    ];
    for (const file of dependencies) {
      expect(isProjectFile(file), `${file} must not be a project file`).toBe(false);
    }
  })

  it('AC-960-02: the project\'s own sources ARE project files (reverse judgement)', () => {
    // A filter that excludes everything would "fix" the overcount by grading nothing,
    // which is the opposite failure and reads as a pass.
    const sources = [
      'src/server.ts',
      'src/deep/nested/module.ts',
      'app/components/Button.tsx',
      'internal/util/helper.go',
      'Tests/FooTests.cs',
      // A directory whose NAME merely resembles an excluded one.
      'src/buildtools/parse.ts',
      'src/distributed/client.ts',
      'src/output-format.ts',
    ];
    for (const source of sources) {
      expect(isProjectFile(source), `${source} must be a project file`).toBe(true);
    }
  })

  it('AC-960-03: the pattern agrees with the shell definition that the commit path enforces', () => {
    // The shell list is the one that has been maintained; this module must not
    // invent a different vocabulary. Compared by extraction rather than by import,
    // because that file is bash.
    const shell = fs.readFileSync(path.join(REPO_ROOT, 'githooks', 'lib', 'jscpd-run.sh'), 'utf8');
    const match = /^JSCPD_BUILD_OUTPUT_PATTERNS='([^']+)'/m.exec(shell);
    expect(match, 'JSCPD_BUILD_OUTPUT_PATTERNS not found in jscpd-run.sh').not.toBeNull();

    const shellNames = [...match![1].matchAll(/[|(]([a-zA-Z_.][\w.-]*)\//g)]
      .map((m) => m[1])
      .filter((name) => name !== '')
      .sort();
    const tsNames = [...buildOutputPatterns().matchAll(/\|([a-zA-Z_.][\w.-]*)\//g)]
      .map((m) => m[1])
      .sort();

    expect(new Set(tsNames)).toEqual(new Set(shellNames));
  })

  it('AC-960-04: the excluded population is reported, not silently dropped', () => {
    // "Excluded 18,874 files" and "there were 18,874 files" are the same number and
    // opposite facts. The partition keeps the excluded list so a caller can say so.
    const files = ['src/a.ts', 'node_modules/x/index.js', 'src/b.ts', 'dist/out.js'];
    const { project, excluded } = partitionProjectFiles(files);

    expect(project).toEqual(['src/a.ts', 'src/b.ts']);
    expect(excluded).toEqual(['node_modules/x/index.js', 'dist/out.js']);
  })
})

describe('#960 no gate re-derives its own exclusion list', () => {
  it('AC-960-05: every gate imports the shared definition instead of restating it', () => {
    // The guard that keeps this from happening a fifth time. A gate may ADD to the
    // rule (`.git`, virtualenvs) but must not restate build-output names, because a
    // restated list is a second answer that can only drift from the first.
    const gatesDir = path.join(REPO_ROOT, 'src', 'gates');
    const offenders: string[] = [];
    for (const entry of fs.readdirSync(gatesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      if (entry.name === 'project-files.ts') continue;
      const text = fs.readFileSync(path.join(gatesDir, entry.name), 'utf8');
      // A hardcoded array/set literal that names three or more build-output
      // directories is a restated list, whatever it is called.
      const looksLikeList = /\[(?:[^\]]*'node_modules'[^\]]*)'dist'/s.test(text)
        || /new Set\(\[[^\]]*'node_modules'[^\]]*'dist'/s
        .test(text);
      if (looksLikeList && !text.includes('project-files')) offenders.push(entry.name);
    }
    expect(offenders).toEqual([]);
  })
})
