import { shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import type { ContractInterface, ReceiptResult } from 'zeno-client'
import { InterfaceResolver } from '../interface-resolver'

/** The interface known for the code that wrote the receipt, which an upgrade since then does not change. */
export function useReceiptInterface(receipt: Ref<ReceiptResult | null | undefined>): Readonly<Ref<ContractInterface | null>> {
  const iface = shallowRef<ContractInterface | null>(null)
  /** The code that wrote it, as text. The same receipt in another batch or at another tag is from the same code. */
  let wrote: string | null = null
  watch(
    receipt,
    async (r) => {
      const now = r ? [r.domainId, r.receipt.contractId, r.receipt.codeHash].join() : null
      if (now !== wrote) iface.value = null
      wrote = now
      // The gateway can be a batch behind the receipt, so while none is found each read of the receipt looks again.
      if (!r || iface.value) return
      // When the look-up fails, the receipt stays raw.
      const found = await InterfaceResolver.getInstance()
        .forContract(r.domainId, r.receipt.contractId, r.receipt)
        .catch(() => null)
      if (found && wrote === now) iface.value = found
    },
    { immediate: true }
  )
  return iface
}
