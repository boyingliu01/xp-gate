/**
 * @test REQ-864 `unused-imports` must see an import used only as a spread callee
 * @intent The rule decides whether an imported name is used by searching the
 *         function body with
 *
 *             (?<![\w$.])NAME(?![\w$])
 *
 *         The lookbehind excludes a `.` so that `obj.name` is not a use of the
 *         import `name`. But `...` is three dots, and the character immediately
 *         before the identifier in
 *
 *             return expand(...arr);
 *
 *         is ALSO a dot -- of the spread call itself. So `expand(...)` read as a
 *         property access and the import was reported as unused.
 *
 *         Measured 2026-11-29: `isReferenced('expand', '...expand(')` was false,
 *         so a repository whose only use of an import is spreading into a call
 *         got "unused import" for it. Following the advice -- deleting the
 *         import -- breaks the build.
 *
 *         Why this matters more than a cosmetic false positive: an accusation
 *         against correct code teaches people to stop reading the rule, and a
 *         rule nobody reads is the same as one that is switched off.
 *
 * @covers AC-864-01 an import used only in a spread call is seen as used
 * @covers AC-864-02 a real property access is still not a use (anti-vacuity)
 * @covers AC-864-03 plain calls and references still count (anti-vacuity)
 * @covers AC-864-04 a longer identifier that merely starts with the name is not a use
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { TypeScriptAdapter } from '../typescript';

/** Prefix a body with the single import every case but AC-864-03 uses. */
function withImport(body: string[]): string {
  return ["import { expand } from './util';", '', ...body].join('\n');
}

const created: string[] = [];

afterEachCleanup();

function afterEachCleanup(): void {
  process.on('exit', () => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
  });
}

/**
 * Parse `source` and report which imported names the adapter considers used.
 * @param source fixture contents
 * @returns map of imported name -> used
 */
function usageOf(source: string): Record<string, boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'xp-864-'));
  created.push(dir);
  const file = join(dir, 'sample.ts');
  try {
    writeFileSync(file, source);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`could not write the fixture: ${String(error)}`);
  }
  const adapter = new TypeScriptAdapter(file);
  const result: Record<string, boolean> = {};
  for (const entry of adapter.imports as Array<{ name: string; used: boolean }>) {
    result[entry.name] = entry.used;
  }
  return result;
}

describe('unused-imports and spread calls', () => {
  it('AC-864-01: an import used only as a spread callee counts as used', () => {
    // The identifier is the SPREAD TARGET, not an argument to it: the character
    // before it is one of the three dots.
    expect(usageOf(withImport(['export function run(items: number[]) {', '  return [...expand(items)];', '}'])).expand).toBe(true);
  });

  it('AC-864-02 anti-vacuity: a property access is still not a use', () => {
    // The lookbehind exists for this case. A fix that simply drops it would make
    // `obj.expand()` count as a use of the imported `expand`, which turns the
    // rule off for the most common false-negative shape it was written to avoid.
    // The type annotation deliberately does NOT spell the name -- it would be a
    // second occurrence and the assertion would pass for the wrong reason. The
    // fixture is about whether a PROPERTY ACCESS counts.
    expect(usageOf(withImport(['declare const obj: Record<string, (x: number) => void>;', 'export function run() {', '  obj.expand(1);', '}'])).expand).toBe(false);
  });

  it('AC-864-05: optional chaining is still a property access, not a use', () => {
    // Raised twice in walkthrough payload B (technical seat): "the char before dot
    // is `?` (not `.`), so the lookbehind passes". The claim is about `(?<![^.]\.)`
    // alone; applied to `obj?.expand` the character before the dot is `?`, the
    // second lookbehind rejects the dot, and the name is not counted. Measured and
    // pinned here so the next reader does not have to re-derive it.
    expect(usageOf(withImport(['declare const obj: Record<string, (x: number) => void>;', 'export function run() {', '  obj?.expand(1);', '}'])).expand).toBe(false);
  });

  it('AC-864-03 anti-vacuity: plain calls and bare references still count', () => {
    const usage = usageOf(
      [
        "import { called, bare } from './util';",
        '',
        'export const value = bare;',
        'export function run() {',
        '  return called(1);',
        '}',
      ].join('\n'),
    );
    expect(usage.called).toBe(true);
    expect(usage.bare).toBe(true);
  });

  it('AC-864-04: a longer identifier that starts with the name is not a use', () => {
    expect(usageOf(withImport(['export function run(expanded: number) {', '  return expanded + 1;', '}'])).expand).toBe(false);
  });
});
