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

  it('looks again by itself after a lookup that failed, because a final receipt is not read again', async () => {
    vi.useFakeTimers()
    const asked = lookups()
    const receipt = shallowRef<ReceiptResult | null>(receiptOf('a1'))
    const own = effectScope()
    const found = own.run(() => useReceiptInterface(receipt))!
    asked[0].fail()
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS - 1)
    expect(asked).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(asked).toHaveLength(2)
    asked[1].answer(iface)
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect([found.value, asked.length]).toEqual([iface, 2])

    // Not after "none", not for a receipt that was read again since, and not once the page is left.
    receipt.value = receiptOf('b2')
    await vi.advanceTimersByTimeAsync(0)
    asked[2].answer(null)
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(3)
    receipt.value = receiptOf('b2')
    await vi.advanceTimersByTimeAsync(0)
    receipt.value = receiptOf('b2')
    await vi.advanceTimersByTimeAsync(0)
    asked[3].fail()
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(5)
    asked[4].fail()
    await vi.advanceTimersByTimeAsync(0)
    receipt.value = receiptOf('b2')
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(6)
    asked[5].fail()
    await vi.advanceTimersByTimeAsync(0)
    own.stop()
    await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
    expect(asked).toHaveLength(6)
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
