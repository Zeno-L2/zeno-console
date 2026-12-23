import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADDRESS, connectWallet, disconnectWallet } from './call-test-helpers'
import { vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { GatewayService } from '../gateway-service'
import { SettlementService } from '../settlement-service'
import { useNetwork } from './useNetwork'
import { setWithdrawalService, useWithdrawals } from './useWithdrawals'
import { RelayPausedError } from '../withdrawal-service'
import type { WithdrawalService } from '../withdrawal-service'

const RELEASED = 'cd'.repeat(32)

function fake(over: Partial<Record<'relay' | 'release', (...args: never[]) => Promise<string>>> = {}) {
  const calls: { method: string; args: unknown[] }[] = []
  setWithdrawalService({
    relay: async (...args: unknown[]) => {
      calls.push({ method: 'relay', args })
      return over.relay ? (over.relay as (...a: unknown[]) => Promise<string>)(...args) : 'ef'.repeat(32)
    },
    release: async (...args: unknown[]) => {
      calls.push({ method: 'release', args })
      return over.release ? (over.release as (...a: unknown[]) => Promise<string>)(...args) : RELEASED
    },
  } as unknown as WithdrawalService)
  return calls
}

describe('useWithdrawals sends', () => {
  beforeEach(() => {
    const w = useWithdrawals()
    w.error.value = null
    w.lastHash.value = null
  })

  afterEach(async () => {
    await disconnectWallet()
    setWithdrawalService(null)
  })

  it('relays and releases as the connected address', async () => {
    await connectWallet()
    const calls = fake()
    const w = useWithdrawals()
    await w.relay(2, '0a'.repeat(32))
    await w.release(2)
    expect(calls).toEqual([
      { method: 'relay', args: [2, '0a'.repeat(32), ADDRESS] },
      { method: 'release', args: [2, ADDRESS] },
    ])
    expect(w.error.value).toBeNull()
  })

  it('sets an error and sends nothing on a relay with no connected wallet', async () => {
    const calls = fake()
    const w = useWithdrawals()
    await w.relay(2, '0a'.repeat(32))
    expect(w.error.value).toBe('Connect a wallet first.')
    expect(w.lastHash.value).toBeNull()
    expect(calls).toEqual([])
  })

  it('sets an error and sends nothing on a release with no connected wallet', async () => {
    const calls = fake()
    const w = useWithdrawals()
    await w.release(2)
    expect(w.error.value).toBe('Connect a wallet first.')
    expect(w.lastHash.value).toBeNull()
    expect(calls).toEqual([])
  })

  it('shows the service error and keeps no hash when the relay fails', async () => {
    await connectWallet()
    fake({
      relay: async () => {
        throw new Error('The wallet published this send from z1other.')
      },
    })
    const w = useWithdrawals()
    await w.relay(2, '0a'.repeat(32))
    expect(w.error.value).toContain('z1other')
    expect(w.lastHash.value).toBeNull()
  })
})

describe('useWithdrawals refresh', () => {
  afterEach(() => setWithdrawalService(null))

  it('reads nothing while the list loads, or for a domain that is not on screen', async () => {
    const listed: number[] = []
    let finish: () => void = () => undefined
    setWithdrawalService({
      list: (domainId: number) => {
        listed.push(domainId)
        return new Promise((resolve) => (finish = () => resolve({ withdrawals: [], more: false })))
      },
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    const loading = w.load(1, null)
    await w.refresh(1, null)
    expect(listed).toEqual([1])
    finish()
    await loading
    await w.refresh(2, null)
    expect(listed).toEqual([1])
    const refreshing = w.refresh(1, null)
    expect(w.isLoading.value).toBe(false)
    await vi.waitFor(() => expect(listed).toEqual([1, 1]))
    finish()
    await refreshing
  })

  it('keeps a relay that is sent while the list is read', async () => {
    let answer: (received: boolean) => void = () => undefined
    let sends = 0
    setWithdrawalService({
      list: async () => ({ withdrawals: [], more: false }),
      relayPaused: async () => false,
      hasQueued: async () => false,
      received: () => new Promise((resolve) => (answer = resolve)),
      relay: async () => `send ${++sends}`,
    } as unknown as WithdrawalService)
    await connectWallet()
    const w = useWithdrawals()
    await w.load(1, null)
    await w.relay(1, 'a')
    const refreshing = w.refresh(1, null)
    await w.relay(1, 'b')
    answer(true)
    await refreshing
    expect([...w.relaysSent.value]).toEqual([['b', 'send 2']])
    await disconnectWallet()
  })

  it('keeps a release that is sent while the queue is read', async () => {
    let answer: (received: boolean) => void = () => undefined
    let sends = 0
    setWithdrawalService({
      list: async () => ({ withdrawals: [], more: false }),
      relayPaused: async () => false,
      hasQueued: async () => true,
      received: () => new Promise((resolve) => (answer = resolve)),
      release: async () => `send ${++sends}`,
    } as unknown as WithdrawalService)
    await connectWallet()
    const w = useWithdrawals()
    await w.load(1, null)
    expect(w.hasQueued.value).toBe(true)
    await w.release(1)
    const refreshing = w.refreshRelease(1)
    await w.release(2)
    answer(true)
    await refreshing
    expect([...w.releasesSent.value]).toEqual([[2, 'send 2']])
    await disconnectWallet()
  })

  it('reads no release queue while the list loads, or for a domain that is not on screen, and drops an old answer', async () => {
    const asked: number[] = []
    let answer: (queued: boolean) => void = () => undefined
    setWithdrawalService({
      list: async () => ({ withdrawals: [], more: false }),
      relayPaused: async () => false,
      hasQueued: (domainId: number) => {
        asked.push(domainId)
        return new Promise((resolve) => (answer = resolve))
      },
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    const loading = w.load(1, null)
    await vi.waitFor(() => expect(asked).toEqual([1]))
    await w.refreshRelease(1)
    expect(asked).toEqual([1])
    answer(false)
    await loading
    await w.refreshRelease(2)
    expect(asked).toEqual([1])
    const old = w.refreshRelease(1)
    await vi.waitFor(() => expect(asked).toEqual([1, 1]))
    const answerOld = answer
    const next = w.load(3, null)
    await vi.waitFor(() => expect(asked).toEqual([1, 1, 3]))
    answerOld(true)
    await old
    expect(w.hasQueued.value).toBe(false)
    answer(false)
    await next
  })

  it('reads the queue and the pause with the rows and without them, and drops a release Settlement received', async () => {
    const node = { queued: true, paused: false, received: false }
    setWithdrawalService({
      list: async () => ({ withdrawals: [], more: false }),
      relayPaused: async () => node.paused,
      hasQueued: async () => node.queued,
      received: async () => node.received,
      release: async () => 'send',
    } as unknown as WithdrawalService)
    await connectWallet()
    const w = useWithdrawals()
    await w.load(1, null)
    const shown = () => ({ queued: w.hasQueued.value, paused: w.relayPaused.value, sent: w.releasesSent.value.size })
    for (const read of [() => w.refresh(1, null), () => w.refreshRelease(1)]) {
      Object.assign(node, { queued: true, paused: false, received: false })
      await w.release(1)
      await read()
      expect(shown()).toEqual({ queued: true, paused: false, sent: 1 })
      Object.assign(node, { queued: false, paused: true, received: true })
      await read()
      expect(shown()).toEqual({ queued: false, paused: true, sent: 0 })
    }
    await disconnectWallet()
  })

  it('keeps no release queue of another domain, nor one of a failed load', async () => {
    const answer = async () => ({ withdrawals: [], more: false })
    let list: () => Promise<unknown> = answer
    setWithdrawalService({ list: () => list(), relayPaused: async () => false, hasQueued: async () => true } as unknown as WithdrawalService)
    const w = useWithdrawals()
    await w.load(1, null)
    expect(w.hasQueued.value).toBe(true)
    const loading = w.load(2, null)
    expect(w.hasQueued.value).toBe(false)
    await loading
    expect(w.hasQueued.value).toBe(true)
    list = async () => {
      throw new Error('boom')
    }
    await w.load(2, null)
    expect(w.hasQueued.value).toBe(false)
  })

  it('keeps why a send failed apart from why the list could not be read', async () => {
    let down = true
    let reason: unknown = 'no reason'
    setWithdrawalService({
      list: async () => {
        if (down) throw reason
        return { withdrawals: [], more: false }
      },
      relayPaused: async () => false,
      hasQueued: async () => true,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    await w.load(1, null)
    expect(w.loadError.value).toBe('The withdrawals could not be read.')
    expect(w.error.value).toBeNull()
    await w.release(1)
    expect(w.error.value).toBe('Connect a wallet first.')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    reason = new Error('another one')
    await w.refresh(1, null)
    expect([w.loadError.value, w.error.value]).toEqual(['The withdrawals could not be read: another one', 'Connect a wallet first.'])
    down = false
    await w.refresh(1, null)
    expect([w.loadError.value, w.error.value]).toEqual([null, 'Connect a wallet first.'])
    down = true
    await w.refresh(1, null)
    expect(w.loadError.value).toBeNull()
    reason = 'no reason'
    await w.load(1, null)
    expect([w.loadError.value, w.error.value]).toEqual(['The withdrawals could not be read.', null])
    down = false
    await w.load(1, null)
    expect(w.loadError.value).toBeNull()
  })

  it('shows a pause that a release met', async () => {
    setWithdrawalService({
      list: async () => ({ withdrawals: [], more: false }),
      relayPaused: async () => false,
      hasQueued: async () => true,
      release: async () => {
        throw new RelayPausedError('Paused for the test.')
      },
    } as unknown as WithdrawalService)
    await connectWallet()
    const w = useWithdrawals()
    await w.load(1, null)
    await w.release(1)
    expect(w.relayPaused.value).toBe(true)
    expect(w.error.value).toBe('Paused for the test.')
    expect(w.releasesSent.value.size).toBe(0)
    await disconnectWallet()
  })

  it('lets a slow read land, and then reads once for all that was asked meanwhile', async () => {
    const answers: ((more: boolean) => void)[] = []
    setWithdrawalService({
      list: () => new Promise((resolve) => answers.push((more) => resolve({ withdrawals: [], more }))),
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    const loading = w.load(1, null)
    answers[0](false)
    await loading
    const slow = w.refresh(1, null)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    await w.refresh(1, null)
    await w.refresh(1, null)
    expect(answers).toHaveLength(2)
    answers[1](true)
    await vi.waitFor(() => expect(answers).toHaveLength(3))
    expect(w.more.value).toBe(true)
    answers[2](false)
    await slow
    expect([w.more.value, answers.length]).toEqual([false, 3])
    // Nothing is left to make up for.
    const next = w.refresh(1, null)
    await vi.waitFor(() => expect(answers).toHaveLength(4))
    answers[3](true)
    await next
    expect(answers).toHaveLength(4)
  })

  it.each(['lands', 'fails'])('reads for a new list, not for the one before, once a load came between and the old read %s', async (how) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const answers: ((more: boolean) => void)[] = []
    const failures: (() => void)[] = []
    const listed: (string | undefined)[] = []
    setWithdrawalService({
      list: (_domainId: number, recipient?: string) => {
        listed.push(recipient)
        return new Promise((resolve, reject) => {
          failures.push(() => reject(new Error('down')))
          answers.push((more) => resolve({ withdrawals: [], more }))
        })
      },
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    const first = w.load(1, null)
    answers[0](false)
    await first
    const old = w.refresh(1, null)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    await w.refresh(1, null)
    const loading = w.load(1, 'mine')
    await vi.waitFor(() => expect(answers).toHaveLength(3))
    answers[2](false)
    await loading
    if (how === 'lands') answers[1](true)
    else failures[1]()
    await old
    expect(listed).toEqual([undefined, undefined, 'mine'])
    expect([w.more.value, w.isStale.value]).toEqual([false, false])
  })

  it('still reads one at a time when an old read ends beside a new one', async () => {
    const answers: (() => void)[] = []
    setWithdrawalService({
      list: () => new Promise((resolve) => answers.push(() => resolve({ withdrawals: [], more: false }))),
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    const reads = (n: number) => vi.waitFor(() => expect(answers).toHaveLength(n))
    const first = w.load(1, null)
    answers[0]()
    await first
    const old = w.refresh(1, null)
    await reads(2)
    const loading = w.load(1, null)
    await reads(3)
    answers[2]()
    await loading
    const now = w.refresh(1, null)
    await reads(4)
    answers[1]()
    await old
    await w.refresh(1, null)
    expect(answers).toHaveLength(4)
    answers[3]()
    await reads(5)
    answers[4]()
    await now
  })

  it('knows that the rows can be old after a read that failed, until one works', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let down = false
    setWithdrawalService({
      list: async () => {
        if (down) throw new Error('down')
        return { withdrawals: [], more: false }
      },
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    await w.load(1, null)
    for (const read of [() => w.refresh(1, null), () => w.load(1, null)]) {
      expect(w.isStale.value).toBe(false)
      down = true
      await w.refresh(1, null)
      expect(w.isStale.value).toBe(true)
      down = false
      await read()
    }
    expect(w.isStale.value).toBe(false)
  })

  it('waits for no send in the network of another node', async () => {
    setWithdrawalService({ relay: async () => 'relay', release: async () => 'release' } as unknown as WithdrawalService)
    await connectWallet()
    const { currentNode } = useNetwork()
    const before = currentNode.value
    const w = useWithdrawals()
    await w.relay(1, 'a')
    await w.release(1)
    const sent = () => [w.relaysSent.value.size, w.releasesSent.value.size]
    useWithdrawals()
    await flushPromises()
    expect(sent()).toEqual([1, 1])
    currentNode.value = 'ws://other'
    await flushPromises()
    expect(sent()).toEqual([0, 0])
    currentNode.value = before
    await disconnectWallet()
  })

  it('leaves the list of a load that started after it', async () => {
    const answers: ((more: boolean) => void)[] = []
    setWithdrawalService({
      list: () => new Promise((resolve) => answers.push((more) => resolve({ withdrawals: [], more }))),
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = useWithdrawals()
    const first = w.load(1, null)
    answers[0](false)
    await first
    const refreshing = w.refresh(1, null)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    const loading = w.load(1, null)
    answers[2](true)
    await loading
    answers[1](false)
    await refreshing
    expect(w.more.value).toBe(true)
  })
})

describe('useWithdrawals relay pause', () => {
  afterEach(() => {
    setWithdrawalService(null)
    vi.restoreAllMocks()
  })

  function node(relayEndHeight: number, frontier: number) {
    vi.spyOn(GatewayService, 'getInstance').mockReturnValue({
      client: async () => ({ getOutbox: async () => ({ unverified: { items: [], nextCursor: null } }) }),
    } as never)
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({
      getPauseState: async () => ({ global: null, domains: [{ domainId: 1, relayPaused: true, relayEndHeight }] }),
      getReleaseQueue: async () => ({ list: [] }),
      getFrontierHeight: async () => frontier,
    } as never)
  }

  it('reads the live frontier, so a relay flag past its end does not pause', async () => {
    node(90, 100)
    const w = useWithdrawals()
    await w.load(1, null)
    expect(w.error.value).toBeNull()
    expect(w.relayPaused.value).toBe(false)
  })

  it('pauses while the relay flag is in force at the live frontier', async () => {
    node(500, 100)
    const w = useWithdrawals()
    await w.load(1, null)
    expect(w.error.value).toBeNull()
    expect(w.relayPaused.value).toBe(true)
  })
})
