import { shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import type { EventItem } from 'zeno-client'
import { InterfaceResolver } from '../interface-resolver'
import type { EventRow } from '../interface-resolver'

/** The code at an input does not change, whichever batch the input ends up in. */
const keyOf = (event: EventItem) => `${event.contractId}:${event.inputIndex}`

/**
 * The events of a list as rows. A row is there at once and gets its
 * interface when the code that emitted the event is known, so a contract
 * that takes long holds up only its own rows. A row that is read again
 * keeps its interface meanwhile, and also when nothing can be told then.
 */
export function useEventRows(domainId: Ref<number>, items: Ref<EventItem[]>): Readonly<Ref<EventRow[]>> {
  const rows = shallowRef<EventRow[]>([])
  watch(
    items,
    async (events) => {
      const known = new Map(rows.value.filter((row) => !row.isReading).map((row) => [keyOf(row), row.iface]))
      rows.value = events.map((event) => ({ ...event, iface: known.get(keyOf(event)), isReading: !known.has(keyOf(event)) }))
      if (events.length === 0) return
      const domain = domainId.value
      const tell = (told: EventItem[], iface: EventRow['iface']) => {
        // A new batch can come before each look-up is through. The rows without an answer take the one for an earlier list.
        const isLate = items.value !== events
        if (isLate && (iface === undefined || domainId.value !== domain)) return
        const keys = new Set(told.map(keyOf))
        rows.value = rows.value.map((row) => {
          if (!keys.has(keyOf(row)) || (isLate && row.iface !== undefined)) return row
          return { ...row, iface: iface === undefined ? row.iface : iface, isReading: false }
        })
      }
      try {
        await InterfaceResolver.getInstance().forEvents(domain, events, tell)
      } catch {
        // The registry could not be read, so no code is told.
        tell(events, undefined)
      }
    },
    { immediate: true }
  )
  return rows
}
