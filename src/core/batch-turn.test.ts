import { describe, expect, it } from 'vitest'
import { SettlementContract } from 'znn-typescript-sdk'
import type { SettlementExecutor } from 'znn-typescript-sdk'
import { ORDINARY_WAIT, backlog, domainOfInput, holdOf, missedTurn } from './batch-turn'

const free = { submitPaused: false, relayPaused: false, submitEndHeight: 0, relayEndHeight: 0 }
const member = (pillarName = 'a', over: Partial<SettlementExecutor> = {}) =>
  ({ pillarName, status: 0, timedOut: false, timedOutEpoch: 0, ...over }) as SettlementExecutor

describe('backlog', () => {
  const at = (height: number, over: { since?: number; global?: object | null; domains?: object[] } = {}) =>
    backlog(
      { domainId: 1, backlogSinceHeight: over.since ?? 1000 } as never,
      { global: over.global === undefined ? free : over.global, domains: over.domains ?? [] } as never,
      height
    )
  const on = { ...free, submitPaused: true, submitEndHeight: 1100 }

  it('is null with no input waiting and during an ordinary wait', () => {
    expect(at(1040, { since: 0 })).toBeNull()
    expect(at(1000 + ORDINARY_WAIT - 1)).toBeNull()
    expect(at(1000 + ORDINARY_WAIT)).toEqual({ since: 1000, waited: ORDINARY_WAIT, pausedUntil: null })
  })

  it('names the end of a submit pause of the network or the domain, the later of the two', () => {
    expect(at(1040, { global: on })).toEqual({ since: 1000, waited: 40, pausedUntil: 1100 })
    expect(at(1040, { domains: [{ ...on, domainId: 1 }] })?.pausedUntil).toBe(1100)
    expect(at(1040, { domains: [{ ...on, domainId: 2 }] })?.pausedUntil).toBeNull()
    expect(at(1040, { global: on, domains: [{ ...on, domainId: 1, submitEndHeight: 1200 }] })?.pausedUntil).toBe(1200)
    expect(at(1040, { global: { ...on, submitEndHeight: 1200 }, domains: [{ ...on, domainId: 1 }] })?.pausedUntil).toBe(1200)
  })

  it('counts from the end of a pause that is over', () => {
    expect(at(1140, { global: on })).toEqual({ since: 1100, waited: 40, pausedUntil: null })
    expect(at(1040, { domains: [{ ...free, domainId: 1, submitEndHeight: 1005 }] })?.since).toBe(1005)
    expect(at(1040, { global: { ...free, submitEndHeight: 900 } })?.since).toBe(1000)
    expect(at(1040, { global: null })?.since).toBe(1000)
  })
})

describe('holdOf', () => {
  const hold = (executors: SettlementExecutor[], pillars = ['a', 'b'], delay: number | null = 180, height = 1040) =>
    holdOf(1000, height, delay === null ? null : ({ fallbackDelay: delay } as never), executors, new Set(pillars))
  const two = [member('a'), member('b')]

  it('says from when any executor may submit', () => {
    expect(hold(two)).toEqual({ kind: 'fallback', openAt: 1180, left: 140 })
    expect(hold(two, ['a', 'b'], 180, 1200)).toEqual({ kind: 'fallback', openAt: 1180, left: -20 })
  })

  it('counts only executors that Settlement takes a batch from', () => {
    expect(hold([])).toEqual({ kind: 'nobody' })
    expect(hold(two, [])).toEqual({ kind: 'nobody' })
    expect(hold([member('a')])).toEqual({ kind: 'one' })
    expect(hold(two, ['b', 'c'])).toEqual({ kind: 'one' })
    expect(hold([member('a'), member('b', { status: 1 })])).toEqual({ kind: 'one' })
  })

  it('knows that nobody takes over while no delay is set', () => {
    expect(hold(two, ['a', 'b'], null)).toEqual({ kind: 'turn' })
    expect(hold([member('a')], ['a'], null)).toEqual({ kind: 'one' })
  })
})

describe('missedTurn', () => {
  const missed = member('a', { timedOut: true, timedOutEpoch: 2 })

  it('ends at the latest with the start of the second epoch after the missed one', () => {
    expect(missedTurn(missed, 34559, 1)).toEqual({ epoch: 2, backAt: 34560 })
    expect(missedTurn(missed, 34560, 1)).toBeNull()
    expect(missedTurn(missed, 239, 69)).toEqual({ epoch: 2, backAt: 240 })
    expect(missedTurn(missed, 240, 69)).toBeNull()
  })

  it('names no height on a chain whose epoch it does not know, however long ago the turn was', () => {
    expect(missedTurn(missed, 20000, 73404)).toEqual({ epoch: 2, backAt: null })
    expect(missedTurn(missed, 400000, 73404)).toEqual({ epoch: 2, backAt: null })
    expect(missedTurn(missed, 20000, null)).toEqual({ epoch: 2, backAt: null })
  })

  it('is null for an executor without a mark', () => {
    expect(missedTurn(member('a', { timedOutEpoch: 2 }), 100, 1)).toBeNull()
    expect(missedTurn(member('a', { timedOutEpoch: 2 }), 100, null)).toBeNull()
  })
})

describe('domainOfInput', () => {
  const id = Buffer.alloc(32, 0x11)
  const encoded = (method: string, ...args: unknown[]) =>
    new Uint8Array(Buffer.from(SettlementContract.abi.encodeFunctionData(method, [70000, ...args]).slice(2), 'hex'))

  it.each([
    ['Deposit', [id, 5n]],
    ['CallL2', [id, 5n, Buffer.from('abcd')]],
    ['ChunkedInputFinalize', [id]],
    ['BuyStorage', [id, 5n]],
  ])('reads it from a %s', (method, args) => {
    expect(domainOfInput(encoded(method, ...args))).toBe(70000)
  })

  it('reads a view into a larger buffer', () => {
    expect(domainOfInput(new Uint8Array([9, 9, 9, ...encoded('ChunkedInputFinalize', id)]).subarray(3))).toBe(70000)
  })
})
