/**
 * @test REQ-922 A configuration key nobody reads must be reported, not ignored.
 * @intent `.principlesrc` is applied by spreading the user object over the
 *         defaults, so a key that no rule defines is carried along and never
 *         read. Nothing says so.
 *
 *         Measured on 0.41.91 (issue #922): a project wrote `totallyUnknownKey` --
 *         the spelling suggested by a comment in `analyzer.ts` -- ran
 *         `xp-gate principles src`, got `✓ No violations found`, and reported
 *         "Gate 4 is clean". Forty-eight violations were real. Removing the
 *         config file and re-measuring was what revealed it.
 *
 *         A config file that is silently not applied is WORSE than no config
 *         file: it converts "I chose not to configure this" into "I configured
 *         it and it worked", and the gate then reports on a rule set the
 *         operator believes they changed.
 *
 *         Unknown keys are reported, not rejected. A rung-below-the-latest
 *         engine reading a newer config must keep working; the warning tells the
 *         operator the key was not honoured, which is the fact they need.
 * @covers AC-922-01, AC-922-02, AC-922-03, AC-922-04
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from '../config';

/** Write a `.principlesrc` with the given JSON body and return its path. */
function configWith(body: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'issue-922-'));
  const file = join(dir, '.principlesrc');
  try {
    writeFileSync(file, JSON.stringify(body));
  } catch (err) {
    throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return file;
}

/** Load a config and collect everything it warned about. */
async function warningsFor(body: unknown): Promise<string[]> {
  const file = configWith(body);
  const warnings: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await loadConfig(file);
  } finally {
    process.stderr.write = original;
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
  return warnings;
}

describe('#922 an unreadable config key is reported', () => {
  it('AC-922-01: a rule-level key no rule defines is named in a warning', async () => {
    const warnings = await warningsFor({
      rules: { 'clean-code': { 'too-many-params': { totallyUnknownKey: ['a.ts'] } } },
    });

    expect(warnings.join('\n')).toMatch(/totallyUnknownKey/);
  });

  it('AC-922-02: the warning says the key was NOT applied', async () => {
    // "Unknown key" alone leaves the reader wondering whether it worked anyway.
    const warnings = await warningsFor({
      rules: { 'clean-code': { 'too-many-params': { totallyUnknownKey: ['a.ts'] } } },
    });

    expect(warnings.join('\n')).toMatch(/not (applied|honoured|used|recognised|recognized)/i);
  });

  it('AC-922-03: a fully valid config warns about nothing', async () => {
    // Reverse judgement: a warning on every correct file is noise, and noise is
    // how a warning stops being read.
    const warnings = await warningsFor({
      rules: { 'clean-code': { 'too-many-params': { exclude: [4242], severity: 'info' } } },
      output: { format: 'console' },
    });

    expect(warnings.join('\n')).not.toMatch(/not (applied|honoured|used|recognised|recognized)/i);
  });

  it('AC-922-04: an unknown RULE ID is reported too', async () => {
    // The same class one level up: a typo in the rule name means the whole
    // block is dead, and it is the most likely way to lose a threshold.
    const warnings = await warningsFor({
      rules: { 'clean-code': { 'magic-number': { exclude: [4242] } } },
    });

    expect(warnings.join('\n')).toMatch(/magic-number/);
  });
});
