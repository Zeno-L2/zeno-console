import { shallowRef } from 'vue'
import type { Ref } from 'vue'
import { settlement } from 'znn-typescript-sdk'
import type { ContractInterface } from 'zeno-client'
import { GatewayService } from '../gateway-service'
import { describeSimulation } from '../receipt'
import type { ReceiptDetails } from '../receipt'
import type { DepositRequest } from './useContractManage'
import { useWalletProvider } from './useWalletProvider'

/**
 * Asks the gateway what a deposit without a call would do, before the
 * wallet is asked. A deposit that fails is returned only as a
 * withdrawal, which takes a batch's finality delay and two more sends.
 */
export function useDepositCheck(iface: Ref<ContractInterface | null | undefined>) {
  const wallet = useWalletProvider()
  /** What the gateway expects of the deposit held back last, which would fail. */
  const expected = shallowRef<ReceiptDetails | null>(null)
  let accepted = false

  /** False for a deposit the gateway expects to fail. One it cannot judge goes. */
  async function allows(d: DepositRequest): Promise<boolean> {
    expected.value = null
    if (accepted) {
      accepted = false
      return true
    }
    try {
      const service = GatewayService.getInstance()
      const client = await service.client()
      const { value } = await service.withTagFallback('pending', (tag) =>
        client.simulate(
          d.domainId,
          {
            kind: 'Deposit',
            sender: wallet.address.value as string,
            targetContract: d.contractId,
            deposit: { asset: settlement.assetIdFromZts(d.token).toString(), amount: d.amount.toString() },
            plasmaLimit: d.plasmaLimit,
          },
          tag
        )
      )
      if (value.status !== 'SUCCESS') expected.value = describeSimulation(value, iface.value)
    } catch (err) {
      console.error('Failed to simulate the deposit:', err)
    }
    return expected.value === null
  }

  /** Lets the next deposit go whatever the gateway expects. */
  function accept() {
    accepted = true
  }

  /** For another deposit: the answer and the consent were about the last one. */
  function reset() {
    expected.value = null
    accepted = false
  }

  return { expected, allows, accept, reset }
}
