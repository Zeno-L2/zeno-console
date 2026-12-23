import { ZenoCodecError, parseInterface } from 'zeno-client'
import type { ContractInterface } from 'zeno-client'
import { storageService } from './storage/storage-service'

export const STORAGE_KEY_LOADED_INTERFACES = 'zeno-loaded-interfaces'

const read = async (): Promise<Record<string, ContractInterface>> =>
  (await storageService.get<Record<string, ContractInterface>>(STORAGE_KEY_LOADED_INTERFACES)) ?? {}

/** At most this many are kept, so that they leave room in the storage. */
export const LOADED_INTERFACES = 50

/**
 * Keeps the interface file loaded with a module, by the module's
 * `code_hash`. A deploy's contract is known only once the receipt of its
 * finalize is here. The one loaded first goes when there are too many.
 */
export async function keepLoadedInterface(iface: ContractInterface): Promise<void> {
  const hash = iface.code_hash.toLowerCase()
  const others = Object.entries(await read()).filter(([key]) => key !== hash)
  await storageService.set(STORAGE_KEY_LOADED_INTERFACES, Object.fromEntries([...others, [hash, iface]].slice(-LOADED_INTERFACES)))
}

/** Every interface kept by `keepLoadedInterface`. One that no longer parses is left out. */
export async function loadedInterfaces(): Promise<ContractInterface[]> {
  return Object.values(await read()).flatMap((iface) => {
    try {
      return [parseInterface(iface)]
    } catch (err) {
      if (!(err instanceof ZenoCodecError)) throw err
      return []
    }
  })
}
