import { computed, shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import type { ContractInterface, ReceiptResult } from 'zeno-client'
import { InterfaceResolver } from '../interface-resolver'

/** The interface known for the code that wrote the receipt, which an upgrade since then does not change. */
export function useReceiptInterface(receipt: Ref<ReceiptResult | null | undefined>): Readonly<Ref<ContractInterface | null>> {
  const iface = shallowRef<ContractInterface | null>(null)
  /** The code that wrote it, as text, so that the same receipt in another batch or at another tag is looked up once. */
  const wrote = computed(() => {
    const r = receipt.value
    return r ? [r.domainId, r.receipt.contractId, r.receipt.codeHash].join() : null
  })
  watch(
    wrote,
    async (now) => {
      if (!receipt.value) {
        iface.value = null
        return
      }
      const { domainId, receipt: r } = receipt.value
      let found: ContractInterface | null = null
      try {
        found = await InterfaceResolver.getInstance().forContract(domainId, r.contractId, r.codeHash)
      } catch {
        // The registry could not be read; the receipt stays raw.
      }
      if (wrote.value === now) iface.value = found
    },
    { immediate: true }
  )
  return iface
}
