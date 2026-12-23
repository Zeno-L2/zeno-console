import { parseInterface } from 'zeno-client'
import type { ContractInterface } from 'zeno-client'
import { ContractRegistryService } from './contract-registry-service'
import { GatewayService } from './gateway-service'
import { answerOf, verificationState } from './verification'
import { loadedInterfaces } from './loaded-interfaces'
import counter from './known-interfaces/counter.interface.json'
import counterV2 from './known-interfaces/counter-v2.interface.json'
import vault from './known-interfaces/vault.interface.json'

let known: ContractInterface[] | null = null

/**
 * The interface files of the reference contracts, as `cargo zeno build` writes them in
 * zeno-contract-sdk-rs. Their builds are reproducible, so every deploy of one has this code_hash.
 * Parsed on first use: parsing needs `Buffer`, which main.ts sets only after the imports run.
 */
export function knownInterfaces(): ContractInterface[] {
  known ??= [vault, counter, counterV2].map((json) => parseInterface(json))
  return known
}

/** How long a code hash is reused before it is read again. */
export const CODE_HASH_TTL_MS = 60_000

/**
 * Finds the interface for a contract. A contract's own saved
 * interface is used only while its code_hash equals the contract's
 * checked code hash; otherwise the interface whose code_hash is the
 * contract's code: one saved for another contract running the same
 * module, one loaded for a deploy of it, or a reference contract's. A
 * built-in reference interface wins over the others with the same
 * code_hash. The code hash counts only when the gateway's answer passed
 * the console's check.
 */
export class InterfaceResolver {
  private static instance: InterfaceResolver | null = null
  // Code hashes by `gateway URL|domainId:contractId`, each with the
  // time its read started. A failed or unchecked read is not kept, so
  // it is retried.
  private readonly codeHashes = new Map<string, { read: Promise<string | null>; at: number }>()

  // Read on each use, so a gateway or registry swapped in later is the one used.
  constructor(
    private readonly registryOverride?: ContractRegistryService,
    private readonly gatewayOverride?: GatewayService
  ) {}

  private get registry(): ContractRegistryService {
    return this.registryOverride ?? ContractRegistryService.getInstance()
  }

  private get gateway(): GatewayService {
    return this.gatewayOverride ?? GatewayService.getInstance()
  }

  static getInstance(): InterfaceResolver {
    if (!InterfaceResolver.instance) InterfaceResolver.instance = new InterfaceResolver()
    return InterfaceResolver.instance
  }

  /** Forgets the cached code hashes, for a gateway change or a contract upgrade. */
  clear(): void {
    this.codeHashes.clear()
  }

  /** Every known interface by code_hash; built-in ones win. */
  async byCodeHash(): Promise<Map<string, ContractInterface>> {
    const map = new Map<string, ContractInterface>()
    for (const iface of await loadedInterfaces()) map.set(iface.code_hash.toLowerCase(), iface)
    for (const contract of await this.registry.list()) {
      if (contract.iface) map.set(contract.iface.code_hash.toLowerCase(), contract.iface)
    }
    for (const iface of knownInterfaces()) map.set(iface.code_hash.toLowerCase(), iface)
    return map
  }

  /** Event names by lower-case topic, from every known interface. */
  async eventNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    for (const iface of (await this.byCodeHash()).values()) {
      for (const event of iface.events) names.set(event.topic.replace(/^0x/, '').toLowerCase(), event.name)
    }
    return names
  }

  private keyOf(domainId: number, contractId: string): string {
    return `${this.gateway.getUrl()}|${domainId}:${contractId.toLowerCase()}`
  }

  /**
   * The contract's checked code hash, or null when the domain has no
   * such contract or the answer's check did not pass. A read is
   * reused for `CODE_HASH_TTL_MS`.
   */
  codeHashOf(domainId: number, contractId: string): Promise<string | null> {
    const key = this.keyOf(domainId, contractId)
    const kept = this.codeHashes.get(key)
    if (kept && Date.now() - kept.at < CODE_HASH_TTL_MS) return kept.read
    const read = this.readCodeHash(domainId, contractId)
    this.codeHashes.set(key, { read, at: Date.now() })
    const drop = () => {
      if (this.codeHashes.get(key)?.read === read) this.codeHashes.delete(key)
    }
    read.then((hash) => hash === null && drop(), drop)
    return read
  }

  /** Records `codeHash` as the contract's checked hash. */
  observe(domainId: number, contractId: string, codeHash: string): void {
    this.codeHashes.set(this.keyOf(domainId, contractId), {
      read: Promise.resolve(codeHash.toLowerCase()),
      at: Date.now(),
    })
  }

  /**
   * Reads the contract's checked code hash at `latest` now, with no
   * cache. Gives null when the domain has no such contract or the
   * answer's check did not pass.
   */
  async readCodeHash(domainId: number, contractId: string): Promise<string | null> {
    const contracts = await (await this.gateway.client()).contracts(domainId)
    const answer = answerOf(await contracts.contract(contractId.toLowerCase(), 'latest'))
    if (verificationState({ check: answer.check ?? null }) !== 'verified') return null
    return answer.result?.sourceCodeHash?.toLowerCase() ?? null
  }

  /** The interface for one contract, or null when none is known for its code. */
  async forContract(domainId: number, contractId: string): Promise<ContractInterface | null> {
    return (await this.forContracts(domainId, [contractId]))[contractId.toLowerCase()] ?? null
  }

  /**
   * Interfaces for several contracts of one domain, by lower-case
   * contract id. A contract whose code hash cannot be read or checked
   * is left out, so its events stay raw.
   */
  async forContracts(domainId: number, contractIds: string[]): Promise<Record<string, ContractInterface>> {
    const ids = [...new Set(contractIds.map((id) => id.toLowerCase()))]
    const saved = await this.registry.list(domainId)
    const own = new Map(saved.flatMap((c) => (c.iface ? [[c.contractId.toLowerCase(), c.iface] as const] : [])))
    const byCode = await this.byCodeHash()
    const out: Record<string, ContractInterface> = {}
    await Promise.all(
      ids.map(async (id) => {
        try {
          const codeHash = await this.codeHashOf(domainId, id)
          const iface = own.get(id)
          const match = codeHash
            ? iface?.code_hash.toLowerCase() === codeHash
              ? iface
              : byCode.get(codeHash)
            : undefined
          if (match) out[id] = match
        } catch {
          // The contract's code could not be read; its events stay raw.
        }
      })
    )
    return out
  }
}
