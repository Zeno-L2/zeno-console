import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { settlement } from 'znn-typescript-sdk'
import type { ContractFeatures } from 'zeno-client'
import { CONTRACT_ID, iface } from './call-test-helpers'
import { useContractCall } from './useContractCall'

// The client's encoder does not bound its output. The bound is the domain's.
vi.mock('zeno-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zeno-client')>()),
  interfaceEncoderFor: () => ({ encodeCall: () => new Uint8Array(settlement.MaxCallPayload + 1) }),
}))

const features: ContractFeatures = {
  upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false,
}

describe('useContractCall payload bound', () => {
  it('refuses an interface payload above MaxCallPayload whatever the encoder returns', () => {
    const c = useContractCall({
      domainId: ref(1),
      contractId: ref(CONTRACT_ID),
      iface: ref(iface),
      features: ref(features),
      tag: ref('latest'),
    })
    c.selectMethod('add')
    c.argTexts.value = ['5']
    expect(c.payload.value.bytes).toBeNull()
    expect(c.payload.value.problem).toMatch(/above MaxCallPayload/)
  })
})
