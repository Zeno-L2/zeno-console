import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { effectScope, ref, shallowRef } from 'vue'
import type { EventItem } from 'zeno-client'
import { InterfaceResolver } from '../interface-resolver'
import type { EventRow } from '../interface-resolver'
import { iface } from './call-test-helpers'
import { useEventRows } from './useEventRows'

const event = (contractId: string, inputIndex: bigint, over: Partial<EventItem> = {}): EventItem => ({
  batchId: 1n, verified: true, contractId, inputIndex, eventIndex: 0, topics: [], data: '', ...over,
})

describe('useEventRows', () => {
  const scope = effectScope()
  afterEach(() => vi.restoreAllMocks())

  /** Every lookup, answered by hand. */
  function lookups() {
    const asked: { domain: number; events: EventItem[]; tell: (events: EventItem[], iface: EventRow['iface']) => void; fail: () => void }[] = []
    vi.spyOn(InterfaceResolver.prototype, 'forEvents').mockImplementation(
      (domain, events, tell) => new Promise((_, reject) => asked.push({ domain, events, tell, fail: () => reject(new Error('storage')) }))
    )
    return asked
  }
  const shown = (rows: Readonly<{ value: EventRow[] }>) => rows.value.map((r) => [r.inputIndex, r.isReading ? 'reading' : r.iface])

  it('has every row at once, and gives each its interface when its code is told', async () => {
    const asked = lookups()
    const items = shallowRef<EventItem[]>([])
    const rows = scope.run(() => useEventRows(ref(4), items))!
    expect([rows.value, asked.length]).toEqual([[], 0])
    items.value = [event('b', 9n), event('a', 5n), event('a', 5n, { eventIndex: 1 }), event('a', 2n)]
    await flushPromises()
    expect(asked[0]).toMatchObject({ domain: 4, events: items.value })
    expect(shown(rows)).toEqual([[9n, 'reading'], [5n, 'reading'], [5n, 'reading'], [2n, 'reading']])
    asked[0].tell(items.value.slice(1, 3), iface)
    expect(shown(rows)).toEqual([[9n, 'reading'], [5n, iface], [5n, iface], [2n, 'reading']])
    asked[0].tell([items.value[3]], null)
    asked[0].tell([items.value[0]], undefined)
    expect(shown(rows)).toEqual([[9n, undefined], [5n, iface], [5n, iface], [2n, null]])
    expect(rows.value[2]).toMatchObject({ contractId: 'a', eventIndex: 1, batchId: 1n })
  })

  it('keeps what a row has while the list is read again, and drops an answer for the list before', async () => {
    const asked = lookups()
    const items = shallowRef<EventItem[]>([event('a', 5n), event('b', 5n)])
    const rows = scope.run(() => useEventRows(ref(1), items))!
    asked[0].tell([items.value[0]], iface)
    // The same input, by now in another batch.
    items.value = [event('a', 7n), event('a', 5n, { batchId: 2n }), event('b', 5n)]
    await flushPromises()
    expect(shown(rows)).toEqual([[7n, 'reading'], [5n, iface], [5n, 'reading']])
    asked[0].tell([event('b', 5n)], iface)
    expect(shown(rows)).toEqual([[7n, 'reading'], [5n, iface], [5n, 'reading']])
    asked[1].tell(items.value, null)
    expect(shown(rows)).toEqual([[7n, null], [5n, null], [5n, null]])
  })

  it('keeps the interface of a row when a later lookup tells nothing', async () => {
    const asked = lookups()
    const items = shallowRef<EventItem[]>([event('a', 5n)])
    const rows = scope.run(() => useEventRows(ref(1), items))!
    asked[0].tell(items.value, iface)
    for (const fails of [true, false]) {
      items.value = [event('a', 7n), event('a', 5n)]
      await flushPromises()
      if (fails) asked[asked.length - 1].fail()
      else asked[asked.length - 1].tell(items.value, undefined)
      await flushPromises()
      expect(shown(rows)).toEqual([[7n, undefined], [5n, iface]])
    }
    // One that is told to have none loses it.
    asked[asked.length - 1].tell(items.value, null)
    expect(shown(rows)).toEqual([[7n, null], [5n, null]])
  })

  it('says that no code can be told when the lookup fails', async () => {
    const asked = lookups()
    const items = shallowRef<EventItem[]>([event('a', 5n)])
    const rows = scope.run(() => useEventRows(ref(1), items))!
    asked[0].fail()
    await flushPromises()
    expect(shown(rows)).toEqual([[5n, undefined]])
  })
})
