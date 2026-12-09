/**
 * @test REQ-928 The TypeScript verdict protocol matches the shared contract.
 * @intent `verdict-contract.json` is the single description of the gate verdict
 *         protocol; `verdict-contract.test.bats` asserts the shell half against
 *         it and this file asserts the TypeScript half. Neither layer is trusted
 *         to describe itself.
 *
 *         Why this matters, measured: #908 found `tally.warned` declared and
 *         never incremented, so 149 Gate-4 warnings were reported as
 *         `10 passed / 9 skipped / 19 total`. #830 printed
 *         `✅ PASSED -- assuming none to run` when no adapter existed. #910
 *         found three renderings contradicting their own evidence. Eleven of the
 *         fifteen issues filed in the last month were this shape -- one judgment,
 *         stated in several places, drifting apart.
 * @covers AC-928-01, AC-928-02, AC-928-03, AC-928-04
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { exitCodeFor, gateVerdict, outranks, rankOf, requiresReason } from '../verdict'

/** The shared contract both layers are tested against. */
interface ContractCase {
  status: string
  rank: number
  exitCode: number
  requiresReason: boolean
}
interface Contract {
  cases: ContractCase[]
  negative: Array<{ status: string; rank: number }>
}

function contract(): Contract {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'verdict-contract.json'), 'utf8')) as Contract
  } catch (err) {
    // A guard that cannot read its contract has verified nothing.
    throw new Error(`cannot read verdict-contract.json: ${err instanceof Error ? err.message : String(err)}`)
  }
}

describe('REQ-928 the TypeScript verdict protocol matches the contract', () => {
  it('AC-928-01: every contract status ranks as declared', () => {
    for (const c of contract().cases) {
      expect(rankOf(c.status), `rank of ${c.status}`).toBe(c.rank)
    }
  })

  it('AC-928-02: every contract status exits as declared', () => {
    for (const c of contract().cases) {
      expect(exitCodeFor(c.status), `exit code of ${c.status}`).toBe(c.exitCode)
    }
  })

  it('AC-928-03: only BLOCK exits non-zero', () => {
    // An unverified gate stays visible in the report without failing a commit
    // for a reason the author cannot act on.
    const nonZero = contract().cases.filter((c) => c.exitCode !== 0).map((c) => c.status)
    expect(nonZero).toEqual(['BLOCK'])
  })

  it('AC-928-04: an unknown status ranks 0 so it can never outrank a real verdict', () => {
    for (const n of contract().negative) {
      expect(rankOf(n.status)).toBe(n.rank)
    }
    // ...and it fails CLOSED on the exit code, because a status this module
    // cannot read is a defect in the caller, not a reason to pass.
    expect(exitCodeFor('FOO')).toBe(1)
  })

  it('AC-928-05: gateVerdict derives exitCode, so a gate cannot pair WARN with 1', () => {
    const warn = gateVerdict('WARN', ['x'])
    expect(warn.exitCode).toBe(0)

    const block = gateVerdict('BLOCK', ['x'])
    expect(block.exitCode).toBe(1)
    expect(block.status).toBe('BLOCK')
  })

  it('AC-928-06: NOT_CHECKED outranks SKIP and is outranked by WARN', () => {
    // The two lower states make different claims: SKIP is "does not apply",
    // NOT_CHECKED is "should have been checked and was not".
    expect(outranks('NOT_CHECKED', 'SKIP')).toBe(true)
    expect(outranks('WARN', 'NOT_CHECKED')).toBe(true)
    expect(outranks('SKIP', 'NOT_CHECKED')).toBe(false)
  })

  it('AC-928-07: statuses that would read as a pass without a reason demand one', () => {
    for (const c of contract().cases) {
      expect(requiresReason(c.status), `requiresReason(${c.status})`).toBe(c.requiresReason)
    }
  })
})
