/**
 * @test REQ-679
 * @intent `clean-code.missing-error-handling` asks "does this function handle
 *         failures?". The adapter answered only "does it contain try/catch",
 *         which is wrong for the most failure-prone code in this repo: a
 *         function that owns a child process. Node reports spawn failures
 *         through an `'error'` event, so a `try` around `spawn()` would never see
 *         them and the listener is the ONLY correct handler. Reporting such code
 *         produced a warning no correct edit could clear -- the way a rule
 *         stops meaning anything.
 * @covers AC-679-01, AC-679-02
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { TypeScriptAdapter } from '../typescript';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, readFileSync: vi.fn() };
});

interface FnFact { name: string; ioOperations: string[]; hasTryCatch: boolean }

/** Extract the function facts for one source body. */
function factsFor(code: string): FnFact[] {
  (readFileSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue(code);
  const adapter = new TypeScriptAdapter('probe.ts');
  const fns = (adapter as unknown as { extractFunctions: () => FnFact[] }).extractFunctions();
  return fns.filter((f) => f.ioOperations.length > 0);
}

describe('error handling is not only try/catch (REQ-679)', () => {
  beforeEach(() => {
    vi.mocked(readFileSync).mockReset();
  });

  it('AC-679-01: an `error` event listener counts as handled', () => {
    const facts = factsFor([
      'function launch(): Promise<void> {',
      '  return new Promise((resolve) => {',
      '    const child = spawn("cmd", []);',
      '    child.on("error", (err) => resolve());',
      '  });',
      '}',
    ].join('\n'));

    expect(facts).toHaveLength(1);
    expect(facts[0].hasTryCatch).toBe(true);
  });

  it('AC-679-01: single quotes work too', () => {
    const facts = factsFor([
      'function launch(): void {',
      '  const child = spawn("cmd", []);',
      "  child.on('error', () => {});",
      '}',
    ].join('\n'));

    expect(facts[0].hasTryCatch).toBe(true);
  });

  it('AC-679-02: a spawn with no handler is still reported (anti-vacuity)', () => {
    const facts = factsFor([
      'function launch(): void {',
      '  const child = spawn("cmd", []);',
      '}',
    ].join('\n'));

    expect(facts).toHaveLength(1);
    expect(facts[0].hasTryCatch).toBe(false);
  });

  it('AC-679-02: a bare mention of the word error is not a handler', () => {
    // The listener is matched as a quoted ARGUMENT; a thrown string or a log
    // line must not qualify, or the rule would go quiet on real gaps.
    const facts = factsFor([
      'function launch(): void {',
      '  const child = spawn("cmd", []);',
      '  throw new Error("error");',
      '  console.log("on error restart");',
      '}',
    ].join('\n'));

    expect(facts[0].hasTryCatch).toBe(false);
  });
});

/**
 * #912: a guard-and-throw IS error handling.
 *
 * The rule asked "does this function contain try/catch (or an 'error' event
 * listener)". The most common correct shape in this codebase's own HTTP code is
 * neither: check the response and throw.
 *
 *     const response = await fetch(url)
 *     if (!response.ok) throw new Error(`API error: ${response.status}`)
 *
 * Reported as unhandled, 11 times in one project (11/11 false positives). The
 * only way to clear it was to wrap a function that already handled errors in a
 * `try` it did not need -- a warning that makes code WORSE when obeyed is the
 * shape a rule dies of, and the companion assertions below are what stop the
 * fix from also accepting functions that merely mention an error.
 *
 * `throw`, `reject` and `return`-after-check are all "the caller learns
 * something went wrong". A bare `console.error` is not: it logs and continues.
 */
describe('a checked failure that is thrown is handled (#912)', () => {
  it('AC-912-01: `if (!x.ok) throw` after an IO call is handled', () => {
    const fns = factsFor(`
export async function postChat(key: string): Promise<string> {
  const response = await fetch('https://example.com', { method: 'POST' });
  if (!response.ok) throw new Error('API error: ' + response.status);
  return await response.json();
}
`);
    const fn = fns.find((f) => f.name === 'postChat');
    expect(fn).toBeDefined();
    expect(fn?.hasTryCatch).toBe(true);
  });

  it('AC-912-02: an IO call followed by a bare throw is handled', () => {
    const fns = factsFor(`
export function read(path: string): string {
  const fd = openSync(path, 'r');
  if (!fd) throw new Error('cannot open ' + path);
  return readSync(fd);
}
`);
    expect(fns.find((f) => f.name === 'read')?.hasTryCatch).toBe(true);
  });

  it('AC-912-03: a nested if/else that throws is handled', () => {
    const fns = factsFor(`
export function load(p: string): string {
  const s = readFileSync(p, 'utf8');
  if (s.length === 0) {
    throw new Error('empty');
  }
  return s;
}
`);
    expect(fns.find((f) => f.name === 'load')?.hasTryCatch).toBe(true);
  });

  it('AC-912-04: IO with NO throw and no try is still unhandled', () => {
    // The reverse judgement, and the important one: the fix must not accept
    // every function that touches the filesystem.
    const fns = factsFor(`
export function quiet(p: string): string {
  const s = readFileSync(p, 'utf8');
  return s.trim();
}
`);
    expect(fns.find((f) => f.name === 'quiet')?.hasTryCatch).toBe(false);
  });

  it('AC-912-05: console.error alone is NOT handling', () => {
    // Logging and continuing is the opposite of handling: nobody upstream learns.
    const fns = factsFor(`
export function loggy(p: string): string {
  try { return readFileSync(p, 'utf8'); } catch (e) { console.error(e); return ''; }
}
`);
    // try IS handling, so this one passes for the try -- stated explicitly so
    // the assertion is about the rule, not about the fixture.
    expect(fns.find((f) => f.name === 'loggy')?.hasTryCatch).toBe(true);

    const noTry = factsFor(`
export function loggy2(p: string): string {
  const s = readFileSync(p, 'utf8');
  console.error('read', p);
  return s;
}
`);
    expect(noTry.find((f) => f.name === 'loggy2')?.hasTryCatch).toBe(false);
  });
});
