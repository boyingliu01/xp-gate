/**
 * @test REQ-942 `excludePaths` must actually exclude, and must not over-exclude.
 * @intent #942: the key was described in this repository's own comments while no
 *         rule read it, so a project that wrote it got nothing — and, before #922,
 *         got nothing SILENTLY. Value-based `exclude` cannot express "ignore this
 *         file", which is what generated sources and fixtures need.
 *
 *         The over-exclusion case is the one worth pinning: a naive
 *         `startsWith(entry)` makes `src/generated` also swallow
 *         `src/generated-legacy`, and a path list is rarely audited for what it
 *         accidentally covered.
 *
 *         Driven through the CLI rather than the internal `analyze` signature, so
 *         the test exercises the same path a project does.
 * @covers AC-942-01, AC-942-02, AC-942-03
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(__dirname, '..', '..', '..', 'src', 'npm-package', 'bin', 'xp-gate.js');

/** A function that trips `clean-code.too-many-params` (threshold 7). */
const MAGIC = 'export function f(a: number, b: number, c: number, d: number, e: number, g: number, h: number, i: number) {\n  return a;\n}\n';

/**
 * Run the principles CLI over a fixture.
 *
 * @param files repo-relative path -> contents
 * @param config the `.principlesrc` body
 * @returns combined stdout and stderr
 */
function runPrinciples(files: Record<string, string>, config: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'issue-942-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body);
    }
    writeFileSync(join(dir, '.principlesrc'), JSON.stringify(config));
    try {
      return execFileSync('node', [CLI, 'principles', 'src'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      return `${e.stdout || ''}${e.stderr || ''}`;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('#942 excludePaths excludes by path, on segment boundaries', () => {
  it('AC-942-01: a file under an excluded path is not analysed', () => {
    const out = runPrinciples(
      { 'src/generated/a.ts': MAGIC, 'src/kept.ts': MAGIC },
      { rules: { 'clean-code': { 'too-many-params': { excludePaths: ['src/generated'] } } } },
    );

    expect(out).not.toMatch(/generated[/\\]a\.ts/);
    expect(out).toMatch(/kept\.ts/);
  })

  it('AC-942-02: a sibling with the entry as a raw PREFIX is not swallowed', () => {
    // `src/generated-legacy` is not under `src/generated`. A raw startsWith would
    // exclude it and nothing would ever say so.
    const out = runPrinciples(
      { 'src/generated-legacy/b.ts': MAGIC },
      { rules: { 'clean-code': { 'too-many-params': { excludePaths: ['src/generated'] } } } },
    );

    expect(out).toMatch(/generated-legacy[/\\]b\.ts/);
  })

  it('AC-942-03: the key is now recognised, so #922 stops reporting it', () => {
    // #922 warns about keys nothing reads. A correct config must not read as a
    // mistake now that a rule does read this one.
    const out = runPrinciples(
      { 'src/a.ts': MAGIC },
      { rules: { 'clean-code': { 'too-many-params': { excludePaths: ['src/nothing'] } } } },
    );

    expect(out).not.toMatch(/excludePaths is not a key/);
  })
})
