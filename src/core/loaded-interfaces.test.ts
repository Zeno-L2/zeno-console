import { beforeEach, describe, expect, it } from 'vitest'
import type { ContractInterface } from 'zeno-client'
import { knownInterfaces } from './interface-resolver'
import { LOADED_INTERFACES, STORAGE_KEY_LOADED_INTERFACES, keepLoadedInterface, loadedInterfaces } from './loaded-interfaces'

const iface = (codeHash: string): ContractInterface => ({ ...(knownInterfaces()[0] as ContractInterface), code_hash: codeHash })

describe('loaded interfaces', () => {
  beforeEach(() => localStorage.clear())

  it('keeps one interface for each module, the last one loaded', async () => {
    expect(await loadedInterfaces()).toEqual([])
    await keepLoadedInterface(iface('aa'.repeat(32)))
    await keepLoadedInterface(iface('bb'.repeat(32)))
    await keepLoadedInterface({ ...iface('AA'.repeat(32)), events: [] })
    const kept = await loadedInterfaces()
    expect(kept.map((i) => i.code_hash.toLowerCase())).toEqual(['bb'.repeat(32), 'aa'.repeat(32)])
    expect(kept[1].events).toEqual([])
  })

  it('drops the ones loaded first when there are too many', async () => {
    const hash = (n: number) => n.toString(16).padStart(64, '0')
    for (let n = 0; n < LOADED_INTERFACES - 1; n++) await keepLoadedInterface(iface(hash(n)))
    await keepLoadedInterface(iface(hash(0)))
    await keepLoadedInterface(iface(hash(100)))
    await keepLoadedInterface(iface(hash(101)))
    const kept = (await loadedInterfaces()).map((i) => i.code_hash)
    expect(kept).toHaveLength(LOADED_INTERFACES)
    expect(kept).toEqual(expect.arrayContaining([hash(0), hash(2), hash(101)]))
    expect(kept).not.toContain(hash(1))
  })

  it('leaves out a stored interface that no longer parses', async () => {
    await keepLoadedInterface(iface('aa'.repeat(32)))
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY_LOADED_INTERFACES) as string)
    localStorage.setItem(STORAGE_KEY_LOADED_INTERFACES, JSON.stringify({ old: { methods: 'x' }, ...stored }))
    expect((await loadedInterfaces()).map((i) => i.code_hash)).toEqual(['aa'.repeat(32)])
  })
})
