/**
 * @test REQ-911 `new SomeError()` is control flow, not a collaborator
 * @intent `solid.dip` reports every `new X()` inside a class body that is not in
 *         its exclusion list. The list contains `Error`, so `new Error(msg)` was
 *         exempt -- but the exemption is an EXACT NAME MATCH, and domain code
 *         always throws a SUBCLASS:
 *
 *             throw new DomainError(msg)      <- reported
 *             throw new Error(msg)            <- exempt
 *
 *         The suggestion printed is "prefer dependency injection", which for an
 *         error type means injecting the error constructor -- a design nobody
 *         wants and no framework supports. A rule whose correct application
 *         produces a worse design is worse than no rule (#911).
 *
 *         Distinguishing what the rule must keep reporting is the whole
 *         difficulty: `new Collab()` in the same class IS a real dependency and
 *         must stay a violation. The tests below pin both sides.
 * @covers AC-911-01, AC-911-02, AC-911-03, AC-911-04
 */
import { describe, it, expect } from 'vitest';

import { dipRule } from '../../solid/dip';
import type { Rule } from '../../../types';

/**
 * An adapter that reports one class whose code is the text under test.
 *
 * Built to the same shape the existing dip tests use, so this file measures the
 * RULE rather than a bespoke harness: the rule reads classes through
 * `extractClasses()`, and a mock that skipped that would be testing a contract
 * the analyzer does not have.
 *
 * @param code the class body text
 * @returns the adapter stub
 */
function adapterFor(code: string) {
  return {
    detectLanguage: () => 'typescript',
    parseAST: () => undefined,
    extractFunctions: () => [],
    extractClasses: () => [{ name: 'Service', line: 1, code }],
    extractExports: () => [],
    getDuplication: () => ({ percentage: 0, blocks: [] }),
    declaresRuleCoverage: true,
    countLines: () => 0,
  };
}

/** Run the rule against one class body, as the analyzer would. */
function violationsFor(code: string) {
  return (dipRule as unknown as Rule).check('probe.ts', adapterFor(code)) as Array<{
    message: string;
    line: number;
  }>;
}

/** The class name each violation is about. */
function flaggedNames(code: string): string[] {
  return violationsFor(code)
    .map((v) => /new (\w+)\(/.exec(v.message)?.[1] ?? '')
    .filter(Boolean);
}

describe('#911 an error subclass is not an injectable collaborator', () => {
  it('AC-911-01: a same-file `extends Error` subclass is exempt', () => {
    const code = [
      'export class DomainError extends Error {',
      '  constructor(m: string) { super(m); this.name = "DomainError"; }',
      '}',
      '',
      'export class Service {',
      '  fail(msg: string): void {',
      '    throw new DomainError(msg);',
      '  }',
      '}',
    ].join('\n');

    expect(flaggedNames(code)).not.toContain('DomainError');
  });

  it('AC-911-02: a real collaborator in the same class is still flagged', () => {
    // The reverse judgement, and the reason this is not "ignore anything ending
    // in Error": `Collab` is exactly what DIP is about.
    const code = [
      'export class Collab { run(): void {} }',
      '',
      'export class Service {',
      '  collaborator(): Collab {',
      '    return new Collab();',
      '  }',
      '}',
    ].join('\n');

    expect(flaggedNames(code)).toContain('Collab');
  });

  it('AC-911-03: the conventional Error / Exception suffixes are exempt across files', () => {
    // A subclass declared in ANOTHER file is invisible to this rule, which sees
    // one class body at a time. The naming convention is the only signal left,
    // and it is one every language uses: an error type is named like an error.
    const code = [
      'export class Service {',
      '  fail(): void { throw new ConfigError("bad"); }',
      '  bad(): void  { throw new ValidationException("nope"); }',
      '  better(): Collab { return new Collab(); }',
      '}',
    ].join('\n');

    const names = flaggedNames(code);
    expect(names).not.toContain('ConfigError');
    expect(names).not.toContain('ValidationException');
    expect(names).toContain('Collab');
  });

  it('AC-911-04: platform globals that cannot be injected are exempt', () => {
    // `new URL(p)`, `new AbortController()` and friends are values the runtime
    // provides. Asking for them to be injected produced exactly the noise that
    // made this rule ignorable -- the issue names three of them.
    const code = [
      'export class Service {',
      '  url(p: string): URL { return new URL(p); }',
      '  ctrl(): AbortController { return new AbortController(); }',
      '  ws(u: string): WebSocket { return new WebSocket(u); }',
      '  real(): Collab { return new Collab(); }',
      '}',
    ].join('\n');

    const names = flaggedNames(code);
    expect(names).not.toContain('URL');
    expect(names).not.toContain('AbortController');
    expect(names).not.toContain('WebSocket');
    expect(names).toContain('Collab');
  });
});
