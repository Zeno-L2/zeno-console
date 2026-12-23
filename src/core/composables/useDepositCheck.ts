import { ref, shallowRef } from 'vue'
import type { Ref } from 'vue'
import { settlement } from 'znn-typescript-sdk'
import type { ContractInterface } from 'zeno-client'
import { GatewayService } from '../gateway-service'
import { describeSimulation } from '../receipt'
import type { ReceiptDetails } from '../receipt'
import type { DepositRequest } from './useContractManage'

/**
 * Asks the gateway what a deposit without a call would do, before the
 * wallet is asked. A deposit that fails is returned only as a
 * withdrawal, which takes a batch's finality delay and two more sends.
 */
export function useDepositCheck(iface: Ref<ContractInterface | null | undefined>) {
  /** What the gateway expects of the deposit held back last, which would fail. */
  const expected = shallowRef<ReceiptDetails | null>(null)
  const isAsking = ref(false)
  /** The deposit the page is about. */
  let current = new AbortController()

  /** Starts a deposit. `reset` aborts its signal, and so does the next one. */
  function start(): AbortSignal {
    reset()
    current = new AbortController()
    return current.signal
  }

  /**
   * False for a deposit the gateway expects to fail. One it cannot judge
   * goes. Throws once the deposit is aborted, whatever the answer is.
   */
  async function allows(d: DepositRequest): Promise<boolean> {
    const { signal } = current
    signal.throwIfAborted()
    isAsking.value = true
    let failure: ReceiptDetails | null = null
    try {
      const service = GatewayService.getInstance()
      const client = await service.client()
      const { value } = await service.withTagFallback('pending', (tag) =>
        client.simulate(
          d.domainId,
          {
            kind: 'Deposit',
            sender: d.sender,
            targetContract: d.contractId,
            deposit: { asset: settlement.assetIdFromZts(d.token).toString(), amount: d.amount.toString() },
            plasmaLimit: d.plasmaLimit,
          },
          tag
        )
      )
      if (value.status !== 'SUCCESS') failure = describeSimulation(value, iface.value)
    } catch (err) {
      console.error('Failed to simulate the deposit:', err)
    } finally {
      isAsking.value = false
    }
    signal.throwIfAborted()
    expected.value = failure
    return failure === null
  }

  /** For another deposit, account or contract, which the answer is not about. */
  function reset() {
    current.abort(new Error('The account or the contract changed before the wallet was asked, so nothing was sent.'))
    expected.value = null
  }

  return { expected, isAsking, start, allows, reset }
}
