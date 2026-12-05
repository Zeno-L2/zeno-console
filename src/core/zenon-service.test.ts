import { describe, expect, it } from 'vitest'
import { useNetwork } from './composables/useNetwork'
import { ZenonService } from './zenon-service'

describe('ZenonService devnet defaults', () => {
  it('initializes the SDK and the network selector for the local devnet', () => {
    const service = ZenonService.getInstance()
    const network = useNetwork()
    expect([service.getNodeUrl(), service.getChainId(), service.getNetworkId()]).toEqual([
      'ws://localhost:35998',
      69,
      69,
    ])
    expect([network.chainId.value, network.networkId.value]).toEqual([69, 69])
  })
})
