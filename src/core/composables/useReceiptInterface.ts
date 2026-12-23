import { onScopeDispose, shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import type { ContractInterface, ReceiptResult } from 'zeno-client'
import { InterfaceResolver } from '../interface-resolver'

/** The wait before a look-up that failed is made again. */
export const LOOKUP_RETRY_MS = 5000

/** The interface known for the code that wrote the receipt, which an upgrade since then does not change. */
export function useReceiptInterface(receipt: Ref<ReceiptResult | null | undefined>): Readonly<Ref<ContractInterface | null>> {
  const iface = shallowRef<ContractInterface | null>(null)
  /** The code that wrote it, as text. The same receipt in another batch or at another tag is from the same code. */
  let wrote: string | null = null
  let retry: ReturnType<typeof setTimeout> | undefined

  async function look(r: ReceiptResult) {
    const now = wrote
    try {
      const found = await InterfaceResolver.getInstance().forContract(r.domainId, r.receipt.contractId, r.receipt)
      if (found && wrote === now) iface.value = found
    } catch {
      // A final receipt is not read again, so its look-up has to be made again from here.
      if (wrote === now && receipt.value === r && r.tag === 'finalized') retry = setTimeout(() => look(r), LOOKUP_RETRY_MS)
    }
  }

  watch(
    receipt,
    (r) => {
      clearTimeout(retry)
      const now = r ? [r.domainId, r.receipt.contractId, r.receipt.codeHash].join() : null
      if (now !== wrote) iface.value = null
      wrote = now
      // The gateway can be a batch behind the receipt, so while none is found each read of the receipt looks again.
      if (r && !iface.value) void look(r)
    },
    { immediate: true }
  )
  onScopeDispose(() => {
    wrote = null
    clearTimeout(retry)
  })
  return iface
}
