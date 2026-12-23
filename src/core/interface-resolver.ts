import { InputKind, WASM_DEPLOYER, parseInterface } from 'zeno-client'
import type { ContractInterface, EventItem } from 'zeno-client'
import { ContractRegistryService } from './contract-registry-service'
import { GatewayService } from './gateway-service'
import { describeReceipt } from './receipt'
import type { ReceiptDetails } from './receipt'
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

/** A contract's deploy and upgrades are read in pages of this size, and at most this many pages at a time. */
const CHANGE_PAGE_SIZE = 100
const CHANGE_PAGE_LIMIT = 5

/** The two hashes of a contract's code, both from one checked answer. */
interface CodeHashes {
  /** SHA3-256 of the module as deployed: the `code_hash` of its interface. */
  source: string
  /** The CodeHash, which a receipt names. */
  code: string | null
  /** The batch they were read at. */
  batchId: bigint
}

/** A deploy or an upgrade: an input that gave a contract its code. */
interface CodeChange {
  index: bigint
  batchId: bigint
  sendHash: string
}

/** The interfaces this browser knows, read once for one question. */
interface KnownInterfaces {
  /** Saved for a contract of the domain, by its id in lower case. */
  own: Map<string, ContractInterface>
  /** All of them, by `code_hash`. */
  byCode: Map<string, ContractInterface>
}

/** What a contract ran since a batch: its code at `current`'s batch, and every change since, oldest first. */
interface CodeSpan {
  current: CodeHashes | null
  changes: CodeChange[]
}

/**
 * An event with the interface of the code that emitted it: null when
 * none is known for that code, undefined when the console cannot tell
 * the code, or not yet while `isReading`.
 */
export type EventRow = EventItem & { iface?: ContractInterface | null; isReading?: boolean }

/** The promise kept under `key`, or the one of `read`, which is kept until it fails. */
function remember<T>(kept: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const before = kept.get(key)
  if (before) return before
  const next = read()
  kept.set(key, next)
  next.catch(() => kept.delete(key))
  return next
}

function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const group = groups.get(keyOf(item))
    if (group) group.push(item)
    else groups.set(keyOf(item), [item])
  }
  return groups
}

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
  // By the same key, what a contract ran from the batch `from` to the
  // input `upTo`. That stays true whatever comes later.
  private readonly spans = new Map<string, { read: Promise<CodeSpan | null>; from: bigint; upTo: bigint }>()
  // By the same key, the code a contract was deployed with.
  private readonly deployed = new Map<string, Promise<{ source: string; code: string } | null>>()
  // By `gateway URL|send hash`, what the receipt of a deploy or an upgrade returned.
  private readonly returned = new Map<string, Promise<ReceiptDetails['deployer']>>()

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
    this.spans.clear()
    this.deployed.clear()
    this.returned.clear()
  }

  /** Every known interface by code_hash; built-in ones win. */
  async byCodeHash(): Promise<Map<string, ContractInterface>> {
    const map = new Map<string, ContractInterface>()
    for (const contract of await this.registry.list()) {
      if (contract.iface) map.set(contract.iface.code_hash.toLowerCase(), contract.iface)
    }
    for (const iface of await this.registry.keptInterfaces()) {
      const hash = iface.code_hash.toLowerCase()
      if (!map.has(hash)) map.set(hash, iface)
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

  /** Records `source` as the contract's checked source hash at `batchId`, and `code` as the CodeHash read with it. */
  observe(domainId: number, contractId: string, source: string, code?: string | null, batchId = 0n): void {
    this.codeHashes.set(this.keyOf(domainId, contractId), {
      read: Promise.resolve({ source: source.toLowerCase(), code: code?.toLowerCase() ?? null, batchId }),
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
    return source ? { source, code: answer.result?.codeHash?.toLowerCase() ?? null, batchId: answer.batchId } : null
  }

  /**
   * The interface for one contract, or null when none is known for its
   * code. With a receipt it is the one for the code that wrote it,
   * which is not the contract's code any more after an upgrade. It
   * throws when a read fails that could have found one.
   */
  async forContract(
    domainId: number,
    contractId: string,
    ran?: { codeHash: string; batchId: bigint }
  ): Promise<ContractInterface | null> {
    const id = contractId.toLowerCase()
    if (!ran) return (await this.forContracts(domainId, [id]))[id] ?? null
    const code = ran.codeHash.toLowerCase()
    // An input that reached no contract ran no code, and its receipt says so with zeros.
    if (/^0*$/.test(code)) return null
    return this.forCode(await this.readKnown(domainId), domainId, id, code, ran.batchId)
  }

  private async readKnown(domainId: number): Promise<KnownInterfaces> {
    const saved = await this.registry.list(domainId)
    const own = new Map(saved.flatMap((c) => (c.iface ? [[c.contractId.toLowerCase(), c.iface] as const] : [])))
    return { own, byCode: await this.byCodeHash() }
  }

  /** The interface for the module with the `code_hash` `source`: the contract's own one when it is for that module. */
  private match({ own, byCode }: KnownInterfaces, id: string, source: string): ContractInterface | undefined {
    const iface = own.get(id)
    return iface?.code_hash.toLowerCase() === source ? iface : byCode.get(source)
  }

  /**
   * The interface for code that the contract runs, or ran at the batch
   * `ranAt`, by its CodeHash. An interface kept for this code names its
   * `code_hash`, so only code that is new here needs the gateway.
   */
  private async forCode(
    known: KnownInterfaces,
    domainId: number,
    id: string,
    code: string,
    ranAt = 0n
  ): Promise<ContractInterface | null> {
    const kept = await this.registry.interfaceOfCode(code)
    const source = kept?.code_hash.toLowerCase() ?? (await this.sourceOf(domainId, id, code, ranAt))
    return source === undefined ? this.forDeployed(known, domainId, id, code) : this.forSource(known, id, source, code)
  }

  /** The interface for code with both of its hashes known. It is kept for the CodeHash. */
  private async forSource(
    known: KnownInterfaces,
    id: string,
    source: string,
    code: string | null
  ): Promise<ContractInterface | null> {
    const iface = this.match(known, id, source)
    if (iface && code) await this.keep(code, iface)
    return iface ?? null
  }

  /** The `code_hash` of `code`, when the contract still runs it. */
  private async sourceOf(domainId: number, id: string, code: string, ranAt: bigint): Promise<string | undefined> {
    let now = await this.hashesOf(domainId, id)
    // A reused hash can be from before an upgrade.
    if (now && now.code !== code && now.batchId < ranAt) now = await this.hashesOf(domainId, id, true)
    return now?.code === code ? now.source : undefined
  }

  /**
   * The interface for replaced code, when it is the code the contract
   * was deployed with. The receipt of the deploy names its `code_hash`
   * beside the CodeHash, so a browser that has not met that code can
   * still find its interface.
   */
  private async forDeployed(known: KnownInterfaces, domainId: number, id: string, code: string): Promise<ContractInterface | null> {
    const deploy = await remember(this.deployed, this.keyOf(domainId, id), () => this.readDeployed(domainId, id))
    const iface = deploy?.code === code ? known.byCode.get(deploy.source) : undefined
    if (iface) await this.keep(code, iface)
    return iface ?? null
  }

  private async readDeployed(domainId: number, id: string): Promise<{ source: string; code: string } | null> {
    const changes = await this.changesSince(domainId, id, 0n)
    if (!changes) return null
    if (changes.length === 0) throw new Error('The deploy is not listed yet.')
    const { sendHash } = changes[0]
    const client = await this.gateway.client()
    const receipt = (await client.getReceipt(sendHash)).unverified
    // What it names is kept for the code, so it has to pass the console's check first.
    if (!(await client.verifyReceipt(sendHash, receipt))) throw new Error('The receipt of the deploy is not checked yet.')
    const { deployer } = describeReceipt(receipt)
    return deployer ? { source: deployer.first, code: deployer.codeHash } : null
  }

  /**
   * Finds the interface of the code that emitted each event, and hands
   * the events of one code to `tell` once it is there: null when none
   * is known for that code, undefined when the code cannot be told. An
   * event does not name its code. An upgrade names the code it
   * replaced, so the upgrades since the oldest event tell the code of
   * each, as the gateway lists them.
   */
  async forEvents(
    domainId: number,
    items: EventItem[],
    tell: (events: EventItem[], iface: EventRow['iface']) => void
  ): Promise<void> {
    const byContract = groupBy(items, (item) => item.contractId.toLowerCase())
    const known = await this.readKnown(domainId)
    await Promise.all(
      [...byContract].map(async ([id, events]) => {
        const span = await this.spanOf(domainId, id, events).catch(() => null)
        if (!span) return tell(events, undefined)
        // Up to the next change, all of them are from the same code.
        const upTo = groupBy(events, (event) => span.changes.find((c) => c.index > event.inputIndex))
        await Promise.all(
          [...upTo].map(async ([next, group]) =>
            tell(group, await this.forCodeBefore(known, domainId, id, span, next).catch(() => undefined))
          )
        )
      })
    )
  }

  /** The interface for the code in place before `next`, or now when there is no such change. Undefined when that code cannot be told. */
  private async forCodeBefore(
    known: KnownInterfaces,
    domainId: number,
    id: string,
    { current, changes }: CodeSpan,
    next: CodeChange | undefined
  ): Promise<EventRow['iface']> {
    // Once the code is told, a failed read only means that no interface is known for it.
    const none = () => null
    for (const change of next ? changes.slice(changes.indexOf(next)) : []) {
      const replaced = await this.returnedBy(change)
      if (replaced) return this.forCode(known, domainId, id, replaced.first).catch(none)
    }
    // `current` is from an accepted batch, and the last change can be in a later one.
    for (const change of changes.filter((c) => !current || c.batchId > current.batchId).reverse()) {
      const placed = await this.returnedBy(change)
      if (placed) return this.forCode(known, domainId, id, placed.codeHash, change.batchId).catch(none)
    }
    return current ? this.forSource(known, id, current.source, current.code) : undefined
  }

  /** The code a change replaced and the one it put in place. Undefined for a change of owner, which can be sent in chunks too. */
  private returnedBy(change: CodeChange): Promise<ReceiptDetails['deployer']> {
    return remember(this.returned, `${this.gateway.getUrl()}|${change.sendHash}`, async () => {
      const client = await this.gateway.client()
      return describeReceipt((await client.getReceipt(change.sendHash)).unverified).deployer
    })
  }

  /** What the contract ran since the oldest of `events`, read once for all events it covers once their batches are accepted. */
  private spanOf(domainId: number, id: string, events: EventItem[]): Promise<CodeSpan | null> {
    const batches = events.map((e) => e.batchId)
    const from = batches.reduce((a, b) => (b < a ? b : a))
    const last = batches.reduce((a, b) => (b > a ? b : a))
    const upTo = events.reduce((a, e) => (e.inputIndex > a ? e.inputIndex : a), 0n)
    const key = this.keyOf(domainId, id)
    const kept = this.spans.get(key)
    if (kept && kept.from <= from && kept.upTo >= upTo) return kept.read
    const read = this.readSpan(domainId, id, from, last)
    this.spans.set(key, { read, from, upTo })
    const drop = () => {
      if (this.spans.get(key)?.read === read) this.spans.delete(key)
    }
    // Until a batch is accepted, an upgrade in it can go and come back in another one.
    read.then((span) => span && (span.current?.batchId ?? -1n) < last && drop(), drop)
    return read
  }

  private async readSpan(domainId: number, id: string, from: bigint, last: bigint): Promise<CodeSpan | null> {
    const current = await this.hashesOf(domainId, id)
    // A reused hash can be older than the events, and there is none before the deploy is accepted. What changed since then counts too.
    const since = current?.batchId ?? 0n
    const changes = await this.changesSince(domainId, id, since < from ? since : from, last)
    return changes && { current, changes }
  }

  /**
   * The contract's deploy and upgrades from `fromBatch` on, oldest
   * first. Null when that is more than the console reads. Throws when
   * the answer ends before the batch `last`: a pending batch can be
   * withdrawn between two reads, with an upgrade in it.
   */
  private async changesSince(
    domainId: number,
    contractId: string,
    fromBatch: bigint,
    last = 0n
  ): Promise<CodeChange[] | null> {
    const client = await this.gateway.client()
    const changes: CodeChange[] = []
    let cursor: string | undefined
    // The gateway looks through a limited number of the contract's inputs for one page.
    for (let pages = 0; pages < CHANGE_PAGE_LIMIT; pages++) {
      const { value } = await this.gateway.withTagFallback('pending', (toBatch) =>
        client.getInputs({
          domainId,
          contractId,
          inputKind: InputKind.CHUNKED_INPUT_FINALIZE,
          fromBatch,
          toBatch,
          limit: CHANGE_PAGE_SIZE,
          cursor,
        })
      )
      const { items, nextCursor, batchId: answered } = value.unverified
      if (answered === null || answered < last) throw new Error('The gateway is behind the events.')
      for (const { globalInputIndex: index, batchId, sendHash, receipt, input } of items) {
        // Sent to another target, such an input is a call.
        const toDeployer = input?.targetContract === WASM_DEPLOYER.toString()
        if (receipt.status === 'SUCCESS' && toDeployer) changes.push({ index, batchId, sendHash })
      }
      if (!nextCursor) return changes.sort((a, b) => (a.index < b.index ? -1 : 1))
      cursor = nextCursor
    }
    return null
  }

  /**
   * Interfaces for several contracts of one domain, by lower-case
   * contract id. A contract whose code hash cannot be read or checked
   * is left out, so its events stay raw.
   */
  async forContracts(domainId: number, contractIds: string[]): Promise<Record<string, ContractInterface>> {
    const ids = [...new Set(contractIds.map((id) => id.toLowerCase()))]
    const known = await this.readKnown(domainId)
    const out: Record<string, ContractInterface> = {}
    await Promise.all(
      ids.map(async (id) => {
        try {
          const hashes = await this.hashesOf(domainId, id)
          const match = hashes && this.match(known, id, hashes.source)
          if (match) out[id] = match
          if (match && hashes.code) await this.keep(hashes.code, match)
        } catch {
          // The contract's code could not be read; its events stay raw.
        }
      })
    )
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
