import { Zenon } from 'znn-typescript-sdk'
import {
  CONNECT_TIMEOUT_MS,
  DEFAULT_NODE_URL,
  STORAGE_KEY_CHAIN_ID,
  STORAGE_KEY_NETWORK_ID,
  STORAGE_KEY_SELECTED_NODE,
} from '../config'
import { isNodeUrl } from './settings-check'
import { storageService } from './storage/storage-service'

/**
 * Coerce a persisted chain/network ID back to a valid positive integer,
 * falling back to 1. Guards against legacy bad values (e.g. an empty string
 * written before input validation existed), which would otherwise reapply on
 * every boot since nullish coalescing doesn't catch them.
 */
function sanitizeId(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1
}

/**
 * Manages the global Zenon connection. All other services should use this to
 * access the Zenon instance. These apps hold no keys: the user's wallet signs
 * and publishes every send, so there is no PoW setup here.
 */
export class ZenonService {
  private readonly zenon: Zenon
  private isInitialized = false
  private initializePromise: Promise<void> | null = null
  private static instance: ZenonService | null = null
  private static networkConfigured = false
  // Whether the persisted node/network config has been adopted for the first
  // connection. Set once on boot (or eagerly by an explicit changeNode()).
  private static bootConfigResolved = false

  private constructor(
    private nodeUrl: string = DEFAULT_NODE_URL,
    private chainId: number = 1,
    private networkId: number = 1
  ) {
    // Configure network settings BEFORE getting the Zenon instance
    if (!ZenonService.networkConfigured) {
      Zenon.setChainID(this.chainId)
      Zenon.setNetworkID(this.networkId)
      ZenonService.networkConfigured = true
    }

    this.zenon = Zenon.getInstance()
  }

  /**
   * Returns the singleton ZenonService.
   *
   * Parameters are only applied on the FIRST call (when the instance is
   * created). On subsequent calls they are ignored; if they differ from the
   * active configuration a warning is logged. To change the connection after
   * initialization use {@link changeNode} or {@link updateNetworkConfig}.
   */
  static getInstance(nodeUrl?: string, chainId?: number, networkId?: number): ZenonService {
    if (!ZenonService.instance) {
      ZenonService.instance = new ZenonService(
        nodeUrl ?? DEFAULT_NODE_URL,
        chainId ?? 1,
        networkId ?? 1
      )
    } else if (
      (nodeUrl !== undefined && nodeUrl !== ZenonService.instance.nodeUrl) ||
      (chainId !== undefined && chainId !== ZenonService.instance.chainId) ||
      (networkId !== undefined && networkId !== ZenonService.instance.networkId)
    ) {
      console.warn(
        'ZenonService.getInstance() called with parameters after initialization; ' +
          'they are ignored. Use changeNode() or updateNetworkConfig() to reconfigure.'
      )
    }
    return ZenonService.instance
  }

  /**
   * Update network configuration and reinitialize
   */
  static updateNetworkConfig(chainId: number, networkId: number): void {
    Zenon.setChainID(chainId)
    Zenon.setNetworkID(networkId)

    if (ZenonService.instance) {
      ZenonService.instance.chainId = chainId
      ZenonService.instance.networkId = networkId
    }
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return
    }

    // If already initializing, wait for that promise
    if (this.initializePromise) {
      return this.initializePromise
    }

    // Start initialization
    const attempt = (async () => {
      // Before the very first connection, adopt the persisted node + network
      // config from storage so the initial connect targets the user's saved
      // node directly, with no brief default-node round-trip. Skipped once a target
      // has been set explicitly via changeNode().
      if (!ZenonService.bootConfigResolved) {
        await this.applyPersistedConfig()
        ZenonService.bootConfigResolved = true
      }
      // Cap the connect attempt (SDK default is 30s) so an unreachable node
      // surfaces a failure to the UI promptly instead of hanging.
      await this.zenon.initialize(this.nodeUrl, CONNECT_TIMEOUT_MS)
      this.isInitialized = true
    })()
    this.initializePromise = attempt

    try {
      await attempt
    } catch (error) {
      // The node may be up by the next call, so that one connects anew.
      if (this.initializePromise === attempt) this.initializePromise = null
      throw error
    }
  }

  /**
   * Load the persisted node + network configuration from storage and apply it
   * to this instance. Called once before the first connection. Storage failures
   * are non-fatal and the built-in defaults are kept.
   */
  private async applyPersistedConfig(): Promise<void> {
    try {
      const [storedNode, storedChainId, storedNetworkId] = await Promise.all([
        storageService.get<string>(STORAGE_KEY_SELECTED_NODE),
        storageService.get<number>(STORAGE_KEY_CHAIN_ID),
        storageService.get<number>(STORAGE_KEY_NETWORK_ID),
      ])

      if (storedChainId !== null || storedNetworkId !== null) {
        ZenonService.updateNetworkConfig(sanitizeId(storedChainId), sanitizeId(storedNetworkId))
      }
      if (isNodeUrl(storedNode)) {
        this.nodeUrl = storedNode
      }
    } catch (error) {
      console.warn('Failed to load persisted network config; using defaults.', error)
    }
  }

  async ensureInitialized(): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize()
    }
  }

  getZenon(): Zenon {
    return this.zenon
  }

  isConnected(): boolean {
    return this.isInitialized
  }

  getNodeUrl(): string {
    return this.nodeUrl
  }

  getChainId(): number {
    return this.chainId
  }

  getNetworkId(): number {
    return this.networkId
  }

  // Disconnect from the node
  disconnect(): void {
    if (this.isInitialized || this.initializePromise) {
      this.zenon.clearConnection()
      this.isInitialized = false
      this.initializePromise = null
    }
  }

  // Change node URL and reconnect
  async changeNode(newNodeUrl: string): Promise<void> {
    // The very first attempt reads the stored node before it connects, and would
    // put that one in place of the new one.
    if (!ZenonService.bootConfigResolved && this.initializePromise) {
      await this.initializePromise.catch(() => undefined)
    }
    // Drops the connection, or the attempt under way, which then rejects at once.
    this.disconnect()
    this.nodeUrl = newNodeUrl
    // An explicit node change is the authoritative target, so never let a later
    // first-time initialize() override it with the persisted config.
    ZenonService.bootConfigResolved = true
    // The SDK closes the socket of an attempt that fails. This must not: a newer
    // pick may be connecting by then.
    await this.initialize()
  }
}
