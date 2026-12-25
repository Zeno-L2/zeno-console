import { describe, expect, it } from 'vitest'
import type { SettlementExecutor } from 'znn-typescript-sdk'
import { ORDINARY_WAIT, backInRotationAt, batchWait } from './batch-turn'

const free = { submitPaused: false, relayPaused: false, submitEndHeight: 0, relayEndHeight: 0 }
const member = (over: Partial<SettlementExecutor> = {}) =>
  ({ pillarName: 'p', status: 0, timedOut: false, timedOutEpoch: 0, ...over }) as SettlementExecutor
const TWO = [member(), member()]

function wait(over: {
  since?: number
  height?: number
  global?: object | null
  domains?: object[]
  delay?: number | null
  executors?: SettlementExecutor[]
}) {
  return batchWait(
    { domainId: 1, backlogSinceHeight: over.since ?? 1000 } as never,
    { global: over.global === undefined ? free : over.global, domains: over.domains ?? [] } as never,
    over.delay === null ? null : ({ fallbackDelay: over.delay ?? 180 } as never),
    over.executors ?? TWO,
    over.height ?? 1040
  )
}

describe('batchWait', () => {
  it('counts from the backlog, and says from when any executor may submit', () => {
    expect(wait({})).toEqual({ waited: 40, executors: 2, openAt: 1180, untilOpen: 140 })
    expect(wait({ height: 1200 })).toEqual({ waited: 200, executors: 2, openAt: 1180, untilOpen: -20 })
  })

  it('is silent with no input waiting and during an ordinary wait', () => {
    expect(wait({ since: 0 })).toBeNull()
    expect(wait({ height: 1000 + ORDINARY_WAIT - 1 })).toBeNull()
    expect(wait({ height: 1000 + ORDINARY_WAIT })?.waited).toBe(ORDINARY_WAIT)
  })

  it('names no other executor when only one is registered or no delay is set', () => {
    expect(wait({ executors: [member()] })).toEqual({ waited: 40, executors: 1, openAt: null, untilOpen: null })
    expect(wait({ executors: [member(), member({ status: 1 })] })?.executors).toBe(1)
    expect(wait({ delay: null })).toEqual({ waited: 40, executors: 2, openAt: null, untilOpen: null })
  })

  it('is silent during a submit pause of the network or the domain, and counts from its end', () => {
    const on = { ...free, submitPaused: true, submitEndHeight: 1100 }
    expect(wait({ global: on })).toBeNull()
    expect(wait({ domains: [{ ...on, domainId: 1 }] })).toBeNull()
    expect(wait({ domains: [{ ...on, domainId: 2 }] })?.waited).toBe(40)
    expect(wait({ global: on, height: 1140 })).toMatchObject({ waited: 40, openAt: 1280 })
    expect(wait({ domains: [{ ...free, domainId: 1, submitEndHeight: 1005 }] })).toMatchObject({ waited: 35, openAt: 1185 })
    expect(wait({ global: { ...free, submitEndHeight: 900 } })?.waited).toBe(40)
    expect(wait({ global: null })?.waited).toBe(40)
  })
})

describe('backInRotationAt', () => {
  const missed = member({ timedOut: true, timedOutEpoch: 2 })

  it('is the start of the second epoch after the missed one', () => {
    expect(backInRotationAt(missed, 34559, 1)).toBe(34560)
    expect(backInRotationAt(missed, 34560, 1)).toBeNull()
    expect(backInRotationAt(missed, 239, 69)).toBe(240)
    expect(backInRotationAt(missed, 240, 69)).toBeNull()
  })

  it('takes the epoch of a release build on a chain it does not know', () => {
    expect(backInRotationAt(missed, 20000, 73404)).toBe(34560)
    expect(backInRotationAt(missed, 20000, null)).toBe(34560)
  })

  it('is null for an executor without a mark', () => {
    expect(backInRotationAt(member({ timedOutEpoch: 2 }), 100, 1)).toBeNull()
  })
})
