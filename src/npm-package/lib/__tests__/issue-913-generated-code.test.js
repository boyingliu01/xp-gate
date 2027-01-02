/**
 * @test REQ-913 generated code must not be reviewed as hand-written code
 * @intent `collectSourceFiles()` walks a directory and keeps everything with a
 *         source extension. Its exclusion list was build OUTPUT
 *         (`node_modules`, `dist`, `build`, `coverage`, `.venv`, …) and nothing
 *         about GENERATED code:
 *
 *             const SKIP_DIRS = new Set(['node_modules', '.git', 'dist',
 *               'build', 'coverage', '.stryker-tmp', '.worktrees',
 *               '__pycache__', '.venv', 'venv']);
 *
 *         Measured on a real project (`dialog-survey`): 37 of 285 warnings —
 *         36% — came from `src/generated/prisma`, a directory that project
 *         gitignores, that its `AGENTS.md` documents as generated, and that its
 *         `.archlint.yaml` already excludes for G-ARCH. **G-ARCH excluded it and
 *         G-PRINCIPLES did not**, so the two gates disagreed about what source is --
 *         and the findings they produced (`large-file` on a 2674-line Prisma
 *         client, `god-class`, `many-exports`) are properties of the generator's
 *         output, not of anything the user can act on.
 *
 *         Two separate causes, and a fix for one does not fix the other:
 *
 *           1. no default generated-path rules at all;
 *           2. `.gitignore` is not consulted — the directory can be ignored by
 *              every tool in the project and G-PRINCIPLES still reads it. G-CCN gets
 *              this for free by enumerating `git ls-files`; `principles` walks
 *              the filesystem and therefore sees everything.
 *
 *         A finding here is worse than noise: a user cannot fix a generated
 *         file (the next codegen overwrites it) and cannot adopt it as debt
 *         honestly, because the debt is not theirs.
 * @covers AC-913-01, AC-913-02, AC-913-03, AC-913-04
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { collectSourceFiles } = require('../principles');

let TMP;

beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'principles-generated-'));
});

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

/**
 * Write a file inside the scratch tree.
 * @param {string} rel path relative to TMP
 * @param {string} body file contents
 */
function touch(rel, body) {
  const abs = path.join(TMP, rel);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`fixture setup failed writing ${rel}: ${msg}`);
  }
}

/**
 * Basenames collected under a subtree, relative to TMP.
 * @param {string} rel subtree to walk
 * @returns {string[]} sorted relative paths
 */
function collectedUnder(rel) {
  return collectSourceFiles(path.join(TMP, rel))
    .map((f) => path.relative(TMP, f).replace(/\\/g, '/'))
    .sort();
}

describe('#913 generated code is not hand-written code', () => {
  it('AC-913-01: the conventional generated directories are skipped', () => {
    touch('gen-defaults/src/app.ts', 'export const app = 1;\n');
    touch('gen-defaults/src/generated/client.ts', 'export class C {}\n');
    touch('gen-defaults/src/__generated__/api.ts', 'export class A {}\n');
    touch('gen-defaults/src/graphql/generated/types.ts', 'export class T {}\n');

    expect(collectedUnder('gen-defaults')).toEqual(['gen-defaults/src/app.ts']);
  });

  it('AC-913-02: the conventional generated FILENAMES are skipped', () => {
    touch('gen-names/src/real.ts', 'export const real = 1;\n');
    touch('gen-names/src/schema.generated.ts', 'export const s = 1;\n');
    touch('gen-names/src/model.gen.ts', 'export const m = 1;\n');
    touch('gen-names/src/service_pb.ts', 'export const p = 1;\n');

    expect(collectedUnder('gen-names')).toEqual(['gen-names/src/real.ts']);
  });

  it('AC-913-03: a .gitignore\'d directory is not read', () => {
    // The half the issue measured: the project already tells every tool that
    // this directory is not source, and G-PRINCIPLES alone kept reading it.
    touch('gitignored/.gitignore', 'src/generated/\n');
    touch('gitignored/src/app.ts', 'export const app = 1;\n');
    touch('gitignored/src/generated/out.ts', 'export const o = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: path.join(TMP, 'gitignored'), stdio: 'ignore' });

    expect(collectedUnder('gitignored')).toEqual(['gitignored/src/app.ts']);
  });

  it('AC-913-04: ordinary source is still collected, including a file named like a generator', () => {
    // Reverse judgement: the exclusions must not eat real code. `generator.ts`
    // is a SOURCE FILE that GENERATES things -- it is not generated, and the
    // difference is a path component versus a filename suffix, not a substring.
    touch('still-src/src/generator.ts', 'export class Gen {}\n');
    touch('still-src/src/my-generated-report.ts', 'export const r = 1;\n');
    touch('still-src/lib/deep/nested/impl.ts', 'export const i = 1;\n');

    expect(collectedUnder('still-src')).toEqual([
      'still-src/lib/deep/nested/impl.ts',
      'still-src/src/generator.ts',
      'still-src/src/my-generated-report.ts',
    ]);
  });
});
