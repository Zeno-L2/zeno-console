import { describe, expect, it } from 'vitest'
import { NotFoundError, StaleAnswerError, GatewayVerificationError } from 'zeno-client'
import { answerOf, isFailedCheck, verificationNote, verificationState } from './verification'

const full = { proofs: 5, rootChecked: true, pathsChecked: true }

describe('verificationState', () => {
  it('is gateway for a value with no check', () => {
    expect(verificationState({ check: null })).toBe('gateway')
  })

  it('is verified when the root was checked', () => {
    expect(verificationState({ check: { rootChecked: true } })).toBe('verified')
    expect(verificationState({ check: full })).toBe('verified')
  })

  it('is pending when the root was not checked', () => {
    expect(verificationState({ check: { rootChecked: false } })).toBe('pending')
  })

  it('is gateway for a proof list that is empty, whatever the root says', () => {
    expect(verificationState({ check: { proofs: 0, rootChecked: true, pathsChecked: false } })).toBe('gateway')
  })

  it('is gateway for an empty proof list even when its paths count as checked', () => {
    expect(verificationState({ check: { proofs: 0, rootChecked: true, pathsChecked: true } })).toBe('gateway')
  })

  it('is gateway for proofs that are not for the read paths', () => {
    expect(verificationState({ check: { proofs: 3, rootChecked: true, pathsChecked: false } })).toBe('gateway')
  })

  it('is verified for proofs on the read paths', () => {
    expect(verificationState({ check: { proofs: 3, rootChecked: true, pathsChecked: true } })).toBe('verified')
  })

  it('is inconsistent when a check failed', () => {
    expect(verificationState({ check: null, failed: true })).toBe('inconsistent')
  })

  it('is inconsistent when the domain is, even over a verified check', () => {
    expect(verificationState({ check: full, domainStatus: 'INCONSISTENT' })).toBe('inconsistent')
  })

  it('does not call a syncing domain inconsistent', () => {
    expect(verificationState({ check: full, domainStatus: 'SYNCING' })).toBe('verified')
  })
})

describe('verificationNote', () => {
  it('has no note for a value read without proofs', () => {
    expect(verificationNote({ check: null })).toBeNull()
    expect(verificationNote({ check: { rootChecked: true } })).toBeNull()
  })

  it('has no note for a checked read', () => {
    expect(verificationNote({ check: full })).toBeNull()
  })

  it('says the gateway sent no proof', () => {
    expect(verificationNote({ check: { proofs: 0, rootChecked: true, pathsChecked: false } })).toMatch(
      /sent no proof/
    )
  })

  it('says the proofs are not for the read paths', () => {
    expect(verificationNote({ check: { proofs: 3, rootChecked: true, pathsChecked: false } })).toMatch(
      /not for the paths/
    )
  })
})

describe('answerOf', () => {
  const check = { proofs: 3, rootChecked: false, pathsChecked: true }

  it('lifts the unverified fields beside the check', () => {
    const lifted = answerOf({ unverified: { domainId: 1, result: { codeHash: 'ab' } }, check } as never)
    expect(lifted).toEqual({ domainId: 1, result: { codeHash: 'ab' }, check })
    expect(lifted).not.toHaveProperty('unverified')
  })

  it('returns a root-checked answer as it is, with its check', () => {
    const answer = { domainId: 1, result: { codeHash: 'ab' }, check: { ...check, rootChecked: true } }
    expect(answerOf(answer as never)).toBe(answer)
  })
})

describe('isFailedCheck', () => {
  it('is true for a verification failure', () => {
    expect(isFailedCheck(new GatewayVerificationError('zeno_read', 'batch root'))).toBe(true)
  })

  it('is false for a stale answer, which a later read can pass', () => {
    expect(isFailedCheck(new StaleAnswerError('zeno_read', 'batch 3 is not finalized'))).toBe(false)
  })

  it('is false for other errors', () => {
    expect(isFailedCheck(new NotFoundError('not found', -32004))).toBe(false)
    expect(isFailedCheck(new Error('boom'))).toBe(false)
  })
})
