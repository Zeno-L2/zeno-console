import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, watch } from 'vue'
import { storageService } from '../storage/storage-service'
import { ZenonService } from '../zenon-service'
import { DEVNET_ADMIN, setNodeChain } from './call-test-helpers'
import { NETWORK_RULES } from '../../config'
import { useNetwork } from './useNetwork'

const MAINNET_ADMIN = 'z1qqvwzz2xq7q5gwk6uhcddgrpxlfcyzc8rsu82s'

function node(read: () => Promise<{ height: number; chainIdentifier?: unknown }>) {
  vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
    ensureInitialized: async () => undefined,
    getZenon: () => ({ ledger: { getFrontierMomentum: read } }),
  } as never)
}

describe('useNetwork chain rules', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    await setNodeChain(null)
  })

  it('knows the devnet administrator once a check reads chain 69', async () => {
    node(async () => ({ height: 5, chainIdentifier: 69 }))
    const network = useNetwork()
    await network.checkConnection()
    expect(network.nodeChainId.value).toBe(69)
    expect(network.rules.value?.administrator).toBe(DEVNET_ADMIN)
  })

  it('clears the chain when a later check fails', async () => {
    node(async () => ({ height: 5, chainIdentifier: 69 }))
    const network = useNetwork()
    await network.checkConnection()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    node(async () => {
      throw new Error('node down')
    })
    await useNetwork().checkConnection()
    expect(network.nodeChainId.value).toBeNull()
    expect(network.rules.value).toBeNull()
    expect(network.isConnected.value).toBe(false)
    expect(network.error.value).toBe('node down')
  })

  it('has no rules on a chain the console does not know', async () => {
    node(async () => ({ height: 5, chainIdentifier: 7 }))
    const network = useNetwork()
    await network.checkConnection()
    expect(network.nodeChainId.value).toBe(7)
    expect(network.rules.value).toBeNull()
  })

  it('clears the chain when a read carries no chain identifier', async () => {
    node(async () => ({ height: 5, chainIdentifier: 69 }))
    const network = useNetwork()
    await network.checkConnection()
    node(async () => ({ height: 6 }))
    await useNetwork().checkConnection()
    expect(network.nodeChainId.value).toBeNull()
  })

  it('reads the chain when the frontier momentum loads', async () => {
    node(async () => ({ height: 5, chainIdentifier: 1 }))
    const network = useNetwork()
    await network.loadFrontierMomentum()
    expect(network.nodeChainId.value).toBe(1)
  })

  it('follows a node that goes away and comes back, and keeps the last height and chain', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let up = true
    node(async () => {
      if (!up) throw new Error('socket not ready')
      return { height: 5, chainIdentifier: 69 }
    })
    const network = useNetwork()
    const shown = async () => {
      await network.loadFrontierMomentum()
      return [network.isConnected.value, network.error.value, network.currentMomentum.value, network.nodeChainId.value]
    }
    expect(await shown()).toEqual([true, null, 5, 69])
    up = false
    expect(await shown()).toEqual([false, 'socket not ready', 5, 69])
    up = true
    expect(await shown()).toEqual([true, null, 5, 69])
  })

  it('knows the mainnet administrator on chain 1', async () => {
    node(async () => ({ height: 5, chainIdentifier: 1 }))
    const network = useNetwork()
    await network.checkConnection()
    expect(network.rules.value?.administrator).toBe(MAINNET_ADMIN)
  })

  it('holds the build-time rules of chain 1 and chain 69 and no other chain', () => {
    expect(NETWORK_RULES).toEqual({
      1: { administrator: MAINNET_ADMIN, fallbackDelayMin: 60n, fallbackDelayMax: 2160n, pauseCooldown: 8640, withdrawalDelayMin: 8640n, minRuntimeUpgradeDelay: 17280n },
      69: { administrator: DEVNET_ADMIN, fallbackDelayMin: 6n, fallbackDelayMax: 15n, pauseCooldown: 60, withdrawalDelayMin: 30n, minRuntimeUpgradeDelay: 60n },
    })
  })

  it('has no rules when the chain identifier is not a number', async () => {
    node(async () => ({ height: 5, chainIdentifier: '69' }))
    const network = useNetwork()
    await network.checkConnection()
    expect(network.nodeChainId.value).toBeNull()
    expect(network.rules.value).toBeNull()
  })
})

describe('useNetwork changeNode', () => {
  const OLD = 'ws://old.example:35998'
  const NEW = 'ws://new.example:35998'
  const network = useNetwork()
  /** The node behind the connection at each change of currentNode, or null with none. */
  let met: (string | null)[]
  let stop: () => void

  /** A node service whose switch takes a while and has no connection meanwhile. */
  function connect(unreachable?: string) {
    let url = OLD
    let up = true
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
      getNodeUrl: () => url,
      isConnected: () => up,
      ensureInitialized: async () => undefined,
      getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height: 5 }) } }),
      changeNode: async (next: string) => {
        await nextTick()
        up = false
        url = next
        await nextTick()
        if (next === unreachable) throw new Error('Timeout after 8 seconds')
        up = true
      },
    } as never)
    met = []
    stop = watch(network.currentNode, () => met.push(up ? url : null))
    return () => (up ? url : null)
  }

  beforeEach(() => {
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    network.currentNode.value = OLD
  })
  afterEach(() => {
    stop()
    vi.restoreAllMocks()
  })

  it('names the new node once a read reaches it', async () => {
    connect()
    await useNetwork().changeNode(NEW)
    await nextTick()
    expect(met).toEqual([NEW])
    expect([network.currentNode.value, network.isConnected.value, network.isChecking.value]).toEqual([NEW, true, false])
  })

  it('never names a node that does not answer, and goes back to the one before', async () => {
    const reached = connect(NEW)
    await expect(useNetwork().changeNode(NEW)).rejects.toThrow('Timeout after 8 seconds')
    await nextTick()
    expect(met).toEqual([])
    expect([network.currentNode.value, network.isConnected.value, reached()]).toEqual([OLD, true, OLD])
  })

  it('goes back too when the choice cannot be stored', async () => {
    const reached = connect()
    vi.spyOn(storageService, 'set').mockRejectedValue(new Error('QuotaExceededError'))
    await expect(useNetwork().changeNode(NEW)).rejects.toThrow('QuotaExceededError')
    await nextTick()
    expect(met).toEqual([])
    expect([network.currentNode.value, reached()]).toEqual([OLD, OLD])
  })
})
