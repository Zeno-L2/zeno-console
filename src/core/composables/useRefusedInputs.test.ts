import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type { EffectScope } from 'vue'
import { BLOCK_TIME_SECONDS } from '@/config'
import { SettlementService } from '../settlement-service'
import { ZenonService } from '../zenon-service'
import { useNetwork } from './useNetwork'
import { useRefusedInputs } from './useRefusedInputs'

const INTERVAL = BLOCK_TIME_SECONDS * 1000
const none = { submitPaused: false, submitEndHeight: 0, relayPaused: false, relayEndHeight: 0 }
/** Domain 2 is paused by its status, or by a submit pause until `until`. */
const pauseOf = (until?: number) => ({
  global: none,
  domains: [
    { domainId: 1, status: 0, ...none },
    { domainId: 2, status: until === undefined ? 1 : 0, ...none, ...(until === undefined ? {} : { submitPaused: true, submitEndHeight: until }) },
  ],
})

describe('useRefusedInputs', () => {
  let height = 100
  let scope: EffectScope
  let getPauseState: ReturnType<typeof vi.fn>
  let getFrontierHeight: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    height = 100
    scope = effectScope()
    getPauseState = vi.fn(async () => pauseOf())
    getFrontierHeight = vi.fn(async () => height)
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({ getPauseState, getFrontierHeight } as never)
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
      ensureInitialized: async () => undefined,
      getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height }) } }),
    } as never)
  })
  afterEach(() => {
    scope.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const start = (domainId = ref(2)) => scope.run(() => useRefusedInputs(domainId))!

  it('reads at once, and again at a new momentum with the height it already has', async () => {
    getPauseState.mockResolvedValue(pauseOf(102))
    const refused = start()
    expect(refused.value).toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(refused.value).toEqual({ kind: 'all', until: 102 })

    height = 102
    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(refused.value).toBeNull()
    expect(getPauseState).toHaveBeenCalledTimes(2)
    expect(getFrontierHeight).toHaveBeenCalledTimes(1)
  })

  it('keeps the last answer when a read fails', async () => {
    const refused = start()
    await vi.advanceTimersByTimeAsync(0)
    getPauseState.mockRejectedValue(new Error('node down'))
    height = 101
    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(getPauseState).toHaveBeenCalledTimes(2)
    expect(refused.value).toEqual({ kind: 'value' })
  })

  it('drops the answer about another domain, the one shown and one still to come', async () => {
    const domainId = ref(2)
    const refused = start(domainId)
    await vi.advanceTimersByTimeAsync(0)
    expect(refused.value).toEqual({ kind: 'value' })

    domainId.value = 1
    await nextTick()
    expect(refused.value).toBeNull()

    let answer: (state: unknown) => void = () => undefined
    getPauseState.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    domainId.value = 2
    await nextTick()
    domainId.value = 1
    await vi.advanceTimersByTimeAsync(0)
    answer(pauseOf())
    await vi.advanceTimersByTimeAsync(0)
    expect(refused.value).toBeNull()
  })

  it('reads again from another node', async () => {
    const { currentNode } = useNetwork()
    const before = currentNode.value
    const refused = start()
    await vi.advanceTimersByTimeAsync(0)
    getPauseState.mockResolvedValue(pauseOf(500))
    currentNode.value = 'ws://other.example:35998'
    await nextTick()
    expect(refused.value).toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(refused.value).toEqual({ kind: 'all', until: 500 })
    currentNode.value = before
  })
})
