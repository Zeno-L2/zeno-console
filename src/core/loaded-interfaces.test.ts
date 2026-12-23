import { beforeEach, describe, expect, it } from 'vitest'
import type { ContractInterface } from 'zeno-client'
import { knownInterfaces } from './interface-resolver'
import { STORAGE_KEY_LOADED_INTERFACES, keepLoadedInterface, loadedInterfaces } from './loaded-interfaces'

const iface = (codeHash: string): ContractInterface => ({ ...(knownInterfaces()[0] as ContractInterface), code_hash: codeHash })

describe('loaded interfaces', () => {
  beforeEach(() => localStorage.clear())

  it('keeps one interface for each module, the last one loaded', async () => {
    expect(await loadedInterfaces()).toEqual([])
    await keepLoadedInterface(iface('aa'.repeat(32)))
    await keepLoadedInterface(iface('bb'.repeat(32)))
    await keepLoadedInterface({ ...iface('AA'.repeat(32)), events: [] })
    const kept = await loadedInterfaces()
    expect(kept.map((i) => i.code_hash.toLowerCase())).toEqual(['aa'.repeat(32), 'bb'.repeat(32)])
    expect(kept[0].events).toEqual([])
  })

  it('leaves out a stored interface that no longer parses', async () => {
    await keepLoadedInterface(iface('aa'.repeat(32)))
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY_LOADED_INTERFACES) as string)
    localStorage.setItem(STORAGE_KEY_LOADED_INTERFACES, JSON.stringify({ old: { methods: 'x' }, ...stored }))
    expect((await loadedInterfaces()).map((i) => i.code_hash)).toEqual(['aa'.repeat(32)])
  })
})
