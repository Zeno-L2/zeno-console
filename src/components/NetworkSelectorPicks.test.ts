import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { toast } from 'vue-sonner'
import { ZenonService, useNetwork } from '../core'
import { STORAGE_KEY_CUSTOM_NODES } from '../config'
import NetworkSelector from './NetworkSelector.vue'

describe('NetworkSelector, one pick after another', () => {
  const HOME = 'ws://localhost:35998'
  const SLOW = 'wss://slow.example:35998'
  const DEAD = 'wss://dead.example:35998'
  /** Ends the connection attempt of each pick, in order. */
  let ends: ((reason?: Error) => void)[]

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(STORAGE_KEY_CUSTOM_NODES, JSON.stringify([SLOW, DEAD]))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    ends = []
    let url = HOME
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
      getNodeUrl: () => url,
      isConnected: () => true,
      ensureInitialized: async () => undefined,
      getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height: 5 }) } }),
      changeNode: (next: string) => {
        url = next
        return next === HOME ? Promise.resolve() : new Promise<void>((resolve, reject) => ends.push((reason) => (reason ? reject(reason) : resolve())))
      },
    } as never)
    useNetwork().currentNode.value = HOME
  })
  afterEach(() => vi.restoreAllMocks())

  it('shows how the last one went, and marks the node in use when that failed', async () => {
    const said = (['success', 'error', 'dismiss'] as const).map((kind) => vi.spyOn(toast, kind).mockReturnValue(1))
    const open = async () => {
      const wrapper = mount(NetworkSelector, { props: { currentNode: HOME } })
      await flushPromises()
      return wrapper
    }
    let w = await open()
    const row = (url: string) => w.findAll('[data-slot="item"]').find((item) => item.text().includes(url))!
    const marked = () => w.findAll('[data-slot="item"]').filter((item) => item.classes('border-primary/50')).map((item) => item.text().replace(/^.*Node\s*/, ''))
    const pick = async (url: string) => {
      // The row takes the click, or a button that covers it.
      const cover = row(url).find('button[aria-pressed]')
      await (cover.exists() ? cover : row(url)).trigger('click')
    }
    await pick(SLOW)
    // The selector sits in a popover, which can close and open between two picks.
    w.unmount()
    w = await open()
    await pick(DEAD)
    ends[0](new Error('Connection stopped'))
    await flushPromises()
    expect(said.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 1])
    expect(marked()).toEqual([DEAD])

    ends[1](new Error('Timeout after 8 seconds'))
    await flushPromises()
    expect(said.map((spy) => spy.mock.calls.length)).toEqual([0, 1, 1])
    expect(said[1].mock.calls[0][0]).toBe('Timeout after 8 seconds')
    expect(marked()).toEqual([HOME])
    w.unmount()
  })
})
