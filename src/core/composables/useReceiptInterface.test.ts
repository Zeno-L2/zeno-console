import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { effectScope, nextTick, shallowRef } from 'vue'
import type { ContractInterface, ReceiptResult } from 'zeno-client'
import { InterfaceResolver } from '../interface-resolver'
import { iface } from './call-test-helpers'
import { LOOKUP_RETRY_MS, useReceiptInterface } from './useReceiptInterface'

const receiptOf = (codeHash: string, over: Record<string, unknown> = {}) =>
  ({ domainId: 1, receipt: { contractId: 'c1', codeHash }, ...over }) as unknown as ReceiptResult

describe('useReceiptInterface', () => {
  const scope = effectScope()
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Every lookup, answered by hand. */
  function lookups() {
    const asked: { key: unknown[]; answer: (iface: ContractInterface | null) => void; fail: () => void }[] = []
    vi.spyOn(InterfaceResolver.prototype, 'forContract').mockImplementation(
      (...key) => new Promise((answer, reject) => asked.push({ key, answer, fail: () => reject(new Error('down')) }))
    )
    return asked
  }

  it('looks up the code of the receipt, once while the receipt only moves to another batch or tag', async () => {
    const asked = lookups()
    const receipt = shallowRef<ReceiptResult | null>(null)
    const found = scope.run(() => useReceiptInterface(receipt))!
    expect(asked).toHaveLength(0)
    receipt.value = receiptOf('a1')
    await flushPromises()
    expect(asked.map((a) => a.key)).toEqual([[1, 'c1', receipt.value.receipt]])
    asked[0].answer(iface)
    await flushPromises()
    expect(found.value).toBe(iface)
    receipt.value = receiptOf('a1', { batchId: 4n, tag: 'finalized' })
    await flushPromises()
    expect([asked.length, found.value]).toEqual([1, iface])
    receipt.value = null
    await flushPromises()
    expect(found.value).toBeNull()
  })

  it('looks again each time the receipt is read, as long as none was found or the lookup failed', async () => {
    const asked = lookups()
    const receipt = shallowRef<ReceiptResult | null>(receiptOf('a1'))
    const found = scope.run(() => useReceiptInterface(receipt))!
    asked[0].fail()
    await flushPromises()
    receipt.value = receiptOf('a1')
    await flushPromises()
    asked[1].answer(null)
    await flushPromises()
    expect(found.value).toBeNull()
    receipt.value = receiptOf('a1', { tag: 'finalized' })
    await flushPromises()
    asked[2].answer(iface)
    await flushPromises()
    expect(found.value).toBe(iface)
  })

  it('looks again by itself after a failed lookup for a final receipt, which is not read again', async () => {
    vi.useFakeTimers()
    const asked = lookups()
    const final = (code: string) => receiptOf(code, { tag: 'finalized' })
    const receipt = shallowRef<ReceiptResult | null>(receiptOf('a1', { tag: 'latest' }))
    const own = effectScope()
    const found = own.run(() => useReceiptInterface(receipt))!
    const read = async (next: ReceiptResult) => {
      receipt.value = next
      await vi.advanceTimersByTimeAsync(0)
    }
    /** Ends the last lookup, and gives how many there were once the wait is over. */
    const after = async (end: 'fail' | 'none' | 'found') => {
      const last = asked[asked.length - 1]
      if (end === 'fail') last.fail()
      else last.answer(end === 'none' ? null : iface)
      await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
      return asked.length
    }
    // This one is read again, and looked up then.
    expect(await after('fail')).toBe(1)
    await read(final('a1'))
    expect(await after('fail')).toBe(3)
    expect(await after('found')).toBe(3)
    expect(found.value).toBe(iface)
    await read(final('b2'))
    expect(await after('none')).toBe(4)

    // Another read takes the place of the wait, and no lookup outlives the page.
    await read(final('b2'))
    asked[4].fail()
    await vi.advanceTimersByTimeAsync(1)
    await read(final('b2'))
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(6)
    asked[5].fail()
    await vi.advanceTimersByTimeAsync(1)
    own.stop()
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(6)
  })

  it('makes no lookup again when the page is left before one fails', async () => {
    vi.useFakeTimers()
    const asked = lookups()
    const own = effectScope()
    own.run(() => useReceiptInterface(shallowRef(receiptOf('a1', { tag: 'finalized' }))))
    own.stop()
    asked[0].fail()
    await vi.advanceTimersByTimeAsync(3 * LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(1)
  })

  it('does not read another receipt with the interface of the one before', async () => {
    const asked = lookups()
    const receipt = shallowRef<ReceiptResult | null>(receiptOf('a1'))
    const found = scope.run(() => useReceiptInterface(receipt))!
    asked[0].answer(iface)
    await flushPromises()
    receipt.value = receiptOf('b2')
    await nextTick()
    expect([found.value, asked.length]).toEqual([null, 2])
  })

  it('drops an answer for another receipt, and gives none when the lookup fails', async () => {
    const asked = lookups()
    const receipt = shallowRef<ReceiptResult | null>(receiptOf('a1'))
    const found = scope.run(() => useReceiptInterface(receipt))!
    receipt.value = receiptOf('b2')
    await flushPromises()
    asked[1].fail()
    asked[0].answer(iface)
    await flushPromises()
    expect(found.value).toBeNull()
  })
})
