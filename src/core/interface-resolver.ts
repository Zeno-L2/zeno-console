import { InputKind, parseInterface } from 'zeno-client'
import type { ContractInterface } from 'zeno-client'
import { ContractRegistryService } from './contract-registry-service'
import { GatewayService } from './gateway-service'
import { describeReceipt } from './receipt'
import { answerOf, verificationState } from './verification'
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

/** The finalizes of one contract are read in pages of this size, and at most this many pages, to find its upgrades. */
const FINALIZE_PAGE_SIZE = 100
const FINALIZE_PAGE_LIMIT = 5

/** The two hashes of a contract's code, both from one checked answer. */
interface CodeHashes {
  /** SHA3-256 of the module as deployed: the `code_hash` of its interface. */
  source: string
  /** The CodeHash, which a receipt names. */
  code: string | null
}

/** A deploy or an upgrade that gave a contract its code. */
interface CodeChange {
  index: bigint
  sendHash: string
}

interface CodeHistory {
  /** Newest first. */
  changes: CodeChange[]
  /** False when the list stopped at the page limit, so an older change can be missing. */
  complete: boolean
}

/** The key of one input in the answer of `forInputs`. */
export const inputKey = (contractId: string, inputIndex: bigint): string => `${contractId.toLowerCase()}:${inputIndex}`

/**
 * Finds the interface for a contract. A contract's own saved
 * interface is used only while its code_hash equals the contract's
 * checked code hash; otherwise the interface whose code_hash is the
 * contract's code: one saved for another contract running the same
 * module, or a reference contract's. A built-in reference interface
 * wins over a saved one with the same code_hash. The code hash counts
 * only when the gateway's answer passed the console's check.
 */
export class InterfaceResolver {
  private static instance: InterfaceResolver | null = null
  // Code hashes by `gateway URL|domainId:contractId`, each with the
  // time its read started. A failed or unchecked read is not kept, so
  // it is retried.
  private readonly codeHashes = new Map<string, { read: Promise<CodeHashes | null>; at: number }>()
  // Deploys and upgrades by the same key, as they were when an input at
  // `upTo` was asked for.
  private readonly histories = new Map<string, { read: Promise<CodeHistory>; upTo: bigint }>()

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
    this.histories.clear()
  }

  /** Every known interface by code_hash; built-in ones win. */
  async byCodeHash(): Promise<Map<string, ContractInterface>> {
    const map = new Map<string, ContractInterface>()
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
  async codeHashOf(domainId: number, contractId: string): Promise<string | null> {
    return (await this.hashesOf(domainId, contractId))?.source ?? null
  }

  private hashesOf(domainId: number, contractId: string, renew = false): Promise<CodeHashes | null> {
    const key = this.keyOf(domainId, contractId)
    const kept = this.codeHashes.get(key)
    if (kept && !renew && Date.now() - kept.at < CODE_HASH_TTL_MS) return kept.read
    const read = this.readHashes(domainId, contractId)
    this.codeHashes.set(key, { read, at: Date.now() })
    const drop = () => {
      if (this.codeHashes.get(key)?.read === read) this.codeHashes.delete(key)
    }
    read.then((hash) => hash === null && drop(), drop)
    return read
  }

  /** Records `source` as the contract's checked source hash, and `code` as the CodeHash read with it. */
  observe(domainId: number, contractId: string, source: string, code?: string | null): void {
    this.codeHashes.set(this.keyOf(domainId, contractId), {
      read: Promise.resolve({ source: source.toLowerCase(), code: code?.toLowerCase() ?? null }),
      at: Date.now(),
    })
  }

  /**
   * Reads the contract's checked code hash at `latest` now, with no
   * cache. Gives null when the domain has no such contract or the
   * answer's check did not pass.
   */
  async readCodeHash(domainId: number, contractId: string): Promise<string | null> {
    return (await this.readHashes(domainId, contractId))?.source ?? null
  }

  private async readHashes(domainId: number, contractId: string): Promise<CodeHashes | null> {
    const contracts = await (await this.gateway.client()).contracts(domainId)
    const answer = answerOf(await contracts.contract(contractId.toLowerCase(), 'latest'))
    if (verificationState({ check: answer.check ?? null }) !== 'verified') return null
    const source = answer.result?.sourceCodeHash?.toLowerCase()
    return source ? { source, code: answer.result?.codeHash?.toLowerCase() ?? null } : null
  }

  /**
   * The interface for one contract, or null when none is known for its
   * code. `ranCode` is the CodeHash of the code that wrote a receipt.
   * When the contract runs other code now, its interface does not fit
   * that receipt, so only one kept for `ranCode` is given.
   */
  async forContract(domainId: number, contractId: string, ranCode?: string): Promise<ContractInterface | null> {
    if (ranCode !== undefined) {
      const ran = ranCode.toLowerCase()
      let hashes = await this.hashesOf(domainId, contractId)
      // A reused hash can be from before an upgrade.
      if (hashes && hashes.code !== ran) hashes = await this.hashesOf(domainId, contractId, true)
      if (hashes?.code !== ran) return this.registry.interfaceOfCode(ran)
    }
    const current = (await this.forContracts(domainId, [contractId]))[contractId.toLowerCase()]
    return current ?? (ranCode === undefined ? null : this.registry.interfaceOfCode(ranCode))
  }

  /**
   * The interface for each input of a contract that has changed its
   * code, by `inputKey`: null when none is known for the code the
   * contract ran then, or that code cannot be told. The inputs of a
   * contract that has kept its code are left out. An event does not name
   * its code, so the code comes from the contract's deploy and upgrades,
   * as the gateway lists them.
   */
  async forInputs(
    domainId: number,
    inputs: { contractId: string; inputIndex: bigint }[]
  ): Promise<Map<string, ContractInterface | null>> {
    const out = new Map<string, ContractInterface | null>()
    const byContract = new Map<string, bigint[]>()
    for (const { contractId, inputIndex } of inputs) {
      const id = contractId.toLowerCase()
      byContract.set(id, [...(byContract.get(id) ?? []), inputIndex])
    }
    await Promise.all(
      [...byContract].map(async ([id, indexes]) => {
        try {
          const { changes, complete } = await this.historyOf(domainId, id, indexes.reduce((a, b) => (a > b ? a : b)))
          if (complete && changes.length < 2) return
          const read = new Map<string, Promise<ContractInterface | null>>()
          for (const index of indexes) {
            const change = changes.find((c) => c.index < index)
            if (change && !read.has(change.sendHash)) read.set(change.sendHash, this.forChange(domainId, id, change))
            out.set(inputKey(id, index), change ? await (read.get(change.sendHash) as Promise<ContractInterface | null>) : null)
          }
        } catch {
          for (const index of indexes) out.set(inputKey(id, index), null)
        }
      })
    )
    return out
  }

  /** The contract's deploy and upgrades. One read before is reused for the inputs it covers. */
  private historyOf(domainId: number, contractId: string, upTo: bigint): Promise<CodeHistory> {
    const key = this.keyOf(domainId, contractId)
    const kept = this.histories.get(key)
    if (kept && kept.upTo >= upTo) return kept.read
    const read = this.readHistory(domainId, contractId)
    this.histories.set(key, { read, upTo })
    read.catch(() => {
      if (this.histories.get(key)?.read === read) this.histories.delete(key)
    })
    return read
  }

  private async readHistory(domainId: number, contractId: string): Promise<CodeHistory> {
    const client = await this.gateway.client()
    const changes: CodeChange[] = []
    let cursor: string | null | undefined
    let pages = 0
    // Anyone can send an upgrade that fails, so the finalizes can fill more than one page.
    do {
      const { value } = await this.gateway.withTagFallback('pending', (toBatch) =>
        client.getInputs({
          domainId,
          contractId,
          inputKind: InputKind.CHUNKED_INPUT_FINALIZE,
          toBatch,
          limit: FINALIZE_PAGE_SIZE,
          cursor: cursor ?? undefined,
        })
      )
      const page = value.unverified
      for (const item of page.items) {
        if (item.receipt.status === 'SUCCESS') changes.push({ index: item.globalInputIndex, sendHash: item.sendHash })
      }
      cursor = page.nextCursor
      pages++
    } while (cursor && pages < FINALIZE_PAGE_LIMIT)
    return { changes: changes.sort((a, b) => (a.index < b.index ? 1 : -1)), complete: !cursor }
  }

  /** The interface for the code a deploy or an upgrade put in place. */
  private async forChange(domainId: number, contractId: string, change: CodeChange): Promise<ContractInterface | null> {
    const receipt = (await (await this.gateway.client()).getReceipt(change.sendHash)).unverified
    const code = describeReceipt(receipt).deployer?.codeHash
    return code ? this.forContract(domainId, contractId, code) : null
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
    const read = new Map<string, ContractInterface>()
    await Promise.all(
      ids.map(async (id) => {
        try {
          const hashes = await this.hashesOf(domainId, id)
          const codeHash = hashes?.source
          const iface = own.get(id)
          const match = codeHash
            ? iface?.code_hash.toLowerCase() === codeHash
              ? iface
              : byCode.get(codeHash)
            : undefined
          if (match) out[id] = match
          if (match && hashes?.code) read.set(hashes.code, match)
        } catch {
          // The contract's code could not be read; its events stay raw.
        }
      })
    )
    for (const [code, iface] of read) await this.keep(code, iface)
    return out
  }

  /** Keeps `iface` for its code, so what this code wrote can be read after an upgrade. A full storage costs no more than that. */
  async keep(code: string, iface: ContractInterface): Promise<void> {
    try {
      await this.registry.keepForCode(code, iface)
    } catch (err) {
      console.error('Failed to keep the interface for its code:', err)
    }
  }
}
