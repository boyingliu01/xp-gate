/**
 * @test REQ-927 The Delphi protocol's defaults have exactly ONE definition.
 * @intent `DEFAULT_THRESHOLD_PERCENT` was written out in delphi.ts,
 *         delphi-run.ts and delphi-settings.ts, each with its own comment
 *         explaining why that file needed it. `DEFAULT_MAX_ROUNDS` in two.
 *
 *         Every copy held the same value, which is what made the arrangement
 *         look safe. It is not: change the runner's 90 and the settings screen
 *         still shows 90, so the operator is told a threshold the runner does
 *         not use. Nothing fails and nothing warns.
 *
 *         This is the same shape as #918 (six copies of a library search) and
 *         #926 (three copies of a file enumerator). #927 records four detection
 *         routes that were tried and measured, and why each was rejected --
 *         "the same fact in two files" has no mechanical definition. Removing
 *         the second copy needs no such definition, so the guard here is not
 *         "detect duplication" but "the definition is still in exactly one
 *         place".
 *
 *         A guard against REGRESSION, not against the original mistake: it fails
 *         the moment someone writes the literal back into a consumer, which is
 *         precisely how the first eleven copies appeared.
 * @covers AC-927-01, AC-927-02, AC-927-03
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(__dirname)

/** Every TypeScript source in the plugin, excluding tests and type output. */
function sources(): string[] {
  try {
    return readdirSync(SRC)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
  } catch (err) {
    // A guard that cannot read the directory has not checked anything. Letting
    // this throw is the point: a silent [] would make every assertion below pass
    // against an empty population.
    throw new Error(`cannot read ${SRC}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Files other than `owner` that DEFINE `symbol` rather than importing it. */
function definers(symbol: string, owner: string): string[] {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${symbol}\\s*=`, 'm')
  return sources().filter((f) => {
    try {
      return f !== owner && pattern.test(readFileSync(join(SRC, f), 'utf8'))
    } catch (err) {
      throw new Error(`cannot read ${f}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}

describe('#927 the Delphi defaults are defined once', () => {
  it('AC-927-01: DEFAULT_THRESHOLD_PERCENT is defined only in delphi-defaults.ts', () => {
    expect(definers('DEFAULT_THRESHOLD_PERCENT', 'delphi-defaults.ts')).toEqual([])
  })

  it('AC-927-02: DEFAULT_MAX_ROUNDS is defined only in delphi-defaults.ts', () => {
    expect(definers('DEFAULT_MAX_ROUNDS', 'delphi-defaults.ts')).toEqual([])
  })

  it('AC-927-03: the owner still defines both, so the guard cannot pass vacuously', () => {
    // Without this, deleting the constants entirely would make the two cases
    // above green -- the "check that runs on nothing" failure this repo keeps
    // having to remove.
    const owner = readFileSync(join(SRC, 'delphi-defaults.ts'), 'utf8')
    expect(owner).toMatch(/DEFAULT_THRESHOLD_PERCENT\s*=\s*90/)
    expect(owner).toMatch(/DEFAULT_MAX_ROUNDS\s*=\s*5/)
  })
})
