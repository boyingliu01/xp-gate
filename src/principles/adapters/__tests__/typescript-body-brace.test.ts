/**
 * @test REQ-TS-BODY-BRACE
 * @intent A function whose return TYPE is an object literal is written
 *
 *             function f(a: string): { warnings: number; errors: number } { ... }
 *
 *         and `findBodyBrace()` returned the FIRST depth-0 '{' after ')', which is
 *         the annotation's brace. So the recorded function "body" was the type
 *         annotation, its length was 1 line, and every rule that measures the body
 *         measured a type instead.
 *
 *         Measured 2026-11-29 before the fix: on an 83-line function of this shape,
 *         extractFunctions() returned `code="{ warnings: number; errors: number }"`
 *         with `length=1`, and long-function produced NO finding. The rule was not
 *         silent because the function was acceptable -- it was silent because the
 *         function had not been read.
 *
 *         The trap is that the same defect is invisible for ordinary functions, so
 *         only a fixture carrying the annotation form can pin it. Fixing the
 *         observed instance was not enough: #861 (C#) and #873 (PHP) were the same
 *         shape in other adapters, and #890 was its sibling inside a body.
 *
 * @covers AC-TS-BODY-01 a return-type annotation is not mistaken for the body
 * @covers AC-TS-BODY-02 the measured length is the body's, so long-function fires
 * @covers AC-TS-BODY-03 anti-vacuity: a plain function body is unchanged
 * @covers AC-TS-BODY-04 an arrow function typed with an object literal keeps its body
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { TypeScriptAdapter } from '../typescript';

const created: string[] = [];

/**
 * Write `source` to a temp .ts file and read it back through the adapter.
 * @param source contents of the fixture file
 */
function extract(source: string): Array<{ name: string; length: number; code: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'xp-ts-body-'));
  created.push(dir);
  const file = join(dir, 'sample.ts');
  try {
    writeFileSync(file, source);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`could not write the adapter fixture: ${String(error)}`);
  }
  const adapter = new TypeScriptAdapter(file);
  return adapter.extractFunctions() as Array<{ name: string; length: number; code: string }>;
}

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('TypeScript adapter: a return-type annotation is not the body', () => {
  it('AC-TS-BODY-01: the code of the function is its body, not its return type', () => {
    const funcs = extract(
      [
        'export function toolCounters(kind: string): { warnings: number; errors: number } {',
        '  const warnings = 1;',
        '  const errors = 2;',
        '  return { warnings, errors };',
        '}',
      ].join('\n'),
    );
    expect(funcs).toHaveLength(1);
    const fn = funcs[0];
    expect(fn?.name).toBe('toolCounters');
    // The body is five lines; a value of 1 means the annotation was read.
    expect(fn?.length).toBeGreaterThan(1);
    // The body must contain the statements, which a type annotation never can.
    expect(fn?.code).toContain('const warnings');
    expect(fn?.code).not.toMatch(/^\{\s*warnings: number; errors: number\s*\}$/);
  });

  it('AC-TS-BODY-02: an over-long annotated function reports its REAL length', () => {
    const body = Array.from({ length: 60 }, (_, i) => `  const step${i} = kind.length + ${i};`);
    const source = [
      'export function bigOne(kind: string): { warnings: number; errors: number } {',
      ...body,
      '  return { warnings: 0, errors: 0 };',
      '}',
    ].join('\n');
    const funcs = extract(source);
    expect(funcs).toHaveLength(1);
    // 63 lines: 1 header + 60 statements + 1 return + 1 closing brace.
    expect(funcs[0]?.length).toBeGreaterThanOrEqual(60);
  });

  it('AC-TS-BODY-03 anti-vacuity: a plain function body is measured as before', () => {
    const funcs = extract(
      ['function plain(a: number) {', '  const b = a + 1;', '  return b;', '}'].join('\n'),
    );
    expect(funcs).toHaveLength(1);
    expect(funcs[0]?.name).toBe('plain');
    expect(funcs[0]?.code).toContain('return b;');
    expect(funcs[0]?.length).toBeGreaterThan(1);
  });

  it('AC-TS-BODY-04: an arrow function typed with an object literal keeps its body', () => {
    // `(): { a: number } => ...` has the SAME ambiguous brace as a declaration,
    // and an arrow has no `{` body to fall through to. The annotation must not be
    // returned as the body here either, or the extraction would silently measure
    // a type for every typed arrow in the codebase.
    const funcs = extract(
      [
        'export const build = (kind: string): { warnings: number; errors: number } => {',
        '  const warnings = kind.length;',
        '  return { warnings, errors: 0 };',
        '};',
      ].join('\n'),
    );
    expect(funcs.length).toBeGreaterThanOrEqual(1);
    const build = funcs.find((f) => f.name === 'build') ?? funcs[0];
    expect(build?.code).toContain('const warnings');
  });
});
