import { ZenoCodecError, parseInterface } from 'zeno-client'
import type { ContractInterface } from 'zeno-client'
import { storageService } from './storage/storage-service'
import type { StorageAdapter } from '../types'

export const STORAGE_KEY_CONTRACTS = 'zeno-contracts'
export const STORAGE_KEY_CODE_INTERFACES = 'zeno-code-interfaces'
/** At most this many interfaces are kept for code, so that they leave room in the storage. */
export const KEPT_INTERFACES = 100

/** A contract the user deployed or imported, with its interface when known. */
export interface RegisteredContract {
  contractId: string
  domainId: number
  name?: string
  /** The as-deployed `code_hash`, hex. */
  sourceCodeHash?: string
  deployer?: string
  iface?: ContractInterface
  /** The saved interface failed to parse and was removed; the user should import it again. */
  interfaceCleared?: boolean
  addedAt: number
}

/** A stored interface, or null when there is none or it no longer parses. */
function parsed(stored: unknown): ContractInterface | null {
  if (!stored) return null
  try {
    return parseInterface(stored)
  } catch (err) {
    if (!(err instanceof ZenoCodecError)) throw err
    return null
  }
}

/**
 * The contracts this browser knows, in local storage. The registry holds
 * ids and interface files, never keys and never state: every value the
 * console shows for a contract is read from the gateway.
 */
export class ContractRegistryService {
  private static instance: ContractRegistryService | null = null
  /** The last write of `keepForCode`. The next one waits for it, because each writes the whole list. */
  private keeping: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: StorageAdapter = storageService,
    private readonly now: () => number = Date.now
  ) {}

  static getInstance(): ContractRegistryService {
    if (!ContractRegistryService.instance) {
      ContractRegistryService.instance = new ContractRegistryService()
    }
    return ContractRegistryService.instance
  }

  /** Reads the map. A saved interface that no longer parses is removed and the map is written back once. */
  private async read(): Promise<Record<string, RegisteredContract>> {
    const stored = await this.storage.get<Record<string, RegisteredContract>>(STORAGE_KEY_CONTRACTS)
    const all: Record<string, RegisteredContract> =
      stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
    let changed = false
    for (const contract of Object.values(all)) {
      if (!contract || typeof contract !== 'object' || contract.iface === undefined) continue
      try {
        parseInterface(contract.iface)
      } catch (err) {
        if (!(err instanceof ZenoCodecError)) throw err
        delete contract.iface
        contract.interfaceCleared = true
        changed = true
      }
    }
    if (changed) await this.storage.set(STORAGE_KEY_CONTRACTS, all)
    return all
  }

  private key(domainId: number, contractId: string): string {
    return `${domainId}:${contractId.toLowerCase()}`
  }

  /** Newest first. */
  async list(domainId?: number): Promise<RegisteredContract[]> {
    const all = Object.values(await this.read())
    return all
      .filter(
        (c) =>
          c &&
          typeof c === 'object' &&
          !Array.isArray(c) &&
          (domainId === undefined || c.domainId === domainId)
      )
      .sort((a, b) => b.addedAt - a.addedAt)
  }

  async get(domainId: number, contractId: string): Promise<RegisteredContract | null> {
    return (await this.read())[this.key(domainId, contractId)] ?? null
  }

  /** Adds a contract, or merges new fields into the one already registered. */
  async add(contract: Omit<RegisteredContract, 'addedAt'>): Promise<RegisteredContract> {
    const all = await this.read()
    const key = this.key(contract.domainId, contract.contractId)
    const existing = all[key]
    const merged: RegisteredContract = {
      ...existing,
      ...Object.fromEntries(Object.entries(contract).filter(([, v]) => v !== undefined)),
      contractId: contract.contractId.toLowerCase(),
      addedAt: existing?.addedAt ?? this.now(),
    } as RegisteredContract
    all[key] = merged
    await this.storage.set(STORAGE_KEY_CONTRACTS, all)
    return merged
  }

  /**
   * Attaches an interface file to a contract after checking that its
   * `code_hash` is the contract's as-deployed hash. Throws when it is not.
   */
  async setInterface(
    domainId: number,
    contractId: string,
    iface: ContractInterface,
    sourceCodeHash: string
  ): Promise<RegisteredContract> {
    if (iface.code_hash.toLowerCase() !== sourceCodeHash.toLowerCase()) {
      throw new Error("The interface file belongs to a different module: its code_hash is not this contract's.")
    }
    return this.add({
      contractId,
      domainId,
      iface,
      interfaceCleared: false,
      sourceCodeHash: sourceCodeHash.toLowerCase(),
    })
  }

  private async readCodeInterfaces(): Promise<Record<string, ContractInterface>> {
    return (await this.storage.get<Record<string, ContractInterface>>(STORAGE_KEY_CODE_INTERFACES)) ?? {}
  }

  /** The interface kept for the code with this CodeHash. Null when there is none, or it no longer parses. */
  async interfaceOfCode(codeHash: string): Promise<ContractInterface | null> {
    return parsed((await this.readCodeInterfaces())[codeHash.toLowerCase()])
  }

  /** Every interface kept for code, without the ones that no longer parse. */
  async keptInterfaces(): Promise<ContractInterface[]> {
    return Object.values(await this.readCodeInterfaces()).flatMap((kept) => parsed(kept) ?? [])
  }

  /**
   * Keeps an interface for code, under its CodeHash or, before that is
   * known, its `code_hash`. An upgrade replaces the interface saved for
   * a contract, but the receipts and events of the old code can be read
   * only with the old one. The oldest go once there are more than
   * `KEPT_INTERFACES`.
   */
  keepForCode(codeHash: string, iface: ContractInterface): Promise<void> {
    const kept = this.keeping.then(() => this.writeCodeInterface(codeHash.toLowerCase(), iface))
    this.keeping = kept.catch(() => undefined)
    return kept
  }

  private async writeCodeInterface(key: string, iface: ContractInterface): Promise<void> {
    const all = Object.entries(await this.readCodeInterfaces())
    const source = iface.code_hash.toLowerCase()
    // Under the CodeHash it is also found by its code_hash, so one copy is enough.
    if (all.some(([k, kept]) => (k === key || key === source) && JSON.stringify(kept) === JSON.stringify(iface))) return
    const others = all.filter(([k]) => k !== key && k !== source)
    await this.storage.set(STORAGE_KEY_CODE_INTERFACES, Object.fromEntries([...others, [key, iface]].slice(-KEPT_INTERFACES)))
  }

  async rename(domainId: number, contractId: string, name: string): Promise<void> {
    const existing = await this.get(domainId, contractId)
    if (!existing) return
    await this.add({ ...existing, name })
  }

  async remove(domainId: number, contractId: string): Promise<void> {
    const all = await this.read()
    delete all[this.key(domainId, contractId)]
    await this.storage.set(STORAGE_KEY_CONTRACTS, all)
  }
}
