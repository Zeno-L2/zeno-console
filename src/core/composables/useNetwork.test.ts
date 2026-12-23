import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, watch } from 'vue'
import { storageService } from '../storage/storage-service'
import { ZenonService } from '../zenon-service'
import { DEVNET_ADMIN, setNodeChain } from './call-test-helpers'
import { NETWORK_RULES, STORAGE_KEY_SELECTED_NODE } from '../../config'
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

describe('useNetwork, one pick of a node after another', () => {
  const A = 'ws://a.example:35998'
  const B = 'ws://b.example:35998'
  const C = 'ws://c.example:35998'
  /** How long a node takes to open its socket, null for never, and then to answer a request. */
  type Node = [opens: number | null, answers: number]
  const FAST: Node = [50, 50]
  const DEAD: Node = [null, 0]

  // Only its shared state is used: its functions hold the service of the time it was made.
  const network = useNetwork()
  /** The node named and the one connected at each change of the name. */
  let named: [string, string | null][]
  let stop: () => void

  /** The SDK's connection: it holds one socket, and what is under way on it rejects when it is replaced or stopped. */
  function sdk(nodes: Record<string, Node>) {
    let at: string | null = null
    let cuts: ((reason: Error) => void)[] = []
    const cut = (reason: string) => {
      const all = cuts
      cuts = []
      at = null
      all.forEach((reject) => reject(new Error(reason)))
    }
    const until = (ms: number) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      cuts.push((reason) => (clearTimeout(timer), reject(reason)))
    })
    return {
      at: () => at,
      clearConnection: () => cut('Connection stopped'),
      initialize: async (url: string, limit: number) => {
        cut('Connection replaced by a new initialize()')
        const [opens] = nodes[url]
        await until(opens ?? limit)
        if (opens === null) throw new Error(`Timeout after ${limit / 1000} seconds`)
        at = url
      },
      ledger: {
        getFrontierMomentum: async () => {
          if (at === null) throw new Error('No connection to the Zenon node')
          const height = Object.keys(nodes).indexOf(at) + 1
          await until(nodes[at][1])
          return { height, chainIdentifier: 69 }
        },
      },
    }
  }

  /** The console over `nodes`, whose stored node is `start`. */
  function open(nodes: Record<string, Node>, start: string) {
    const zenon = sdk(nodes)
    const service = Object.assign(Object.create(ZenonService.prototype), {
      zenon, nodeUrl: start, chainId: 69, networkId: 69, isInitialized: false, initializePromise: null,
    }) as ZenonService
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue(service)
    named = []
    stop = watch(network.currentNode, (name) => named.push([name, zenon.at()]), { flush: 'sync' })
    return { zenon, state: () => ({ named: network.currentNode.value, connected: zenon.at(), height: network.currentMomentum.value, ok: network.isConnected.value, checking: network.isChecking.value, stored: JSON.parse(localStorage.getItem(STORAGE_KEY_SELECTED_NODE) ?? 'null') }) }
  }

  const outcome = (switching: Promise<void>) => switching.then(() => 'connected', (reason: Error) => reason.message)

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    Object.assign(ZenonService, { bootConfigResolved: true })
    network.currentNode.value = A
  })
  afterEach(() => {
    stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each<[string, Node, string]>([
    ['is slow to answer', [50, 3000], C],
    ['is slow to answer and picked twice', [50, 3000], B],
    ['is slow to connect', [3000, 50], C],
    ['never connects', DEAD, C],
  ])('ends on the last pick when the one before %s', async (_, first, last) => {
    const { state } = open({ [A]: FAST, [B]: first, [C]: FAST }, A)
    await Promise.all([useNetwork().checkConnection(), vi.advanceTimersByTimeAsync(200)])
    const earlier = outcome(useNetwork().changeNode(B))
    await vi.advanceTimersByTimeAsync(1000)
    const later = outcome(useNetwork().changeNode(last))
    await vi.advanceTimersByTimeAsync(20)
    expect(state()).toMatchObject({ named: A, checking: true })
    // It does not wait for the pick it replaces.
    await vi.advanceTimersByTimeAsync(last === B ? 3100 : 150)
    expect(await later).toBe('connected')
    expect(state()).toEqual({ named: last, connected: last, height: last === B ? 2 : 3, ok: true, checking: false, stored: last })
    expect(await earlier).toBe('Another node was picked meanwhile')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(state().connected).toBe(last)
    expect(named).toEqual([[last, last]])
  })

  it('goes back to the node in use before the first pick when the last one fails', async () => {
    const { state } = open({ [A]: FAST, [B]: [50, 3000], [C]: DEAD }, A)
    await Promise.all([useNetwork().checkConnection(), vi.advanceTimersByTimeAsync(200)])
    const earlier = outcome(useNetwork().changeNode(B))
    await vi.advanceTimersByTimeAsync(1000)
    const later = outcome(useNetwork().changeNode(C))
    await vi.advanceTimersByTimeAsync(9000)
    expect([await earlier, await later]).toEqual(['Another node was picked meanwhile', 'Timeout after 8 seconds'])
    expect(state()).toEqual({ named: A, connected: A, height: 1, ok: true, checking: false, stored: null })
    expect(named).toEqual([])
  })

  it.each<[string, Node, string, boolean]>([
    ['takes the place of a stored node that never connects', FAST, C, true],
    ['leaves the stored node named when neither connects', DEAD, B, false],
  ])('picked during the start, %s', async (_, picked, ends, ok) => {
    const { state } = open({ [A]: FAST, [B]: DEAD, [C]: picked }, B)
    network.isInitialized.value = false
    const start = useNetwork().initialize()
    await vi.advanceTimersByTimeAsync(1000)
    const pick = outcome(useNetwork().changeNode(C))
    await vi.advanceTimersByTimeAsync(20)
    // Until the pick is over, nobody knows which node the console will read from.
    expect([network.isInitialized.value, named]).toEqual([false, []])
    await vi.advanceTimersByTimeAsync(20_000)
    await Promise.all([start, pick])
    expect(network.isInitialized.value).toBe(true)
    expect(state()).toMatchObject({ named: ends, connected: ok ? ends : null, ok, checking: false })
    expect(named).toEqual([[ends, ok ? ends : null]])
  })
})
