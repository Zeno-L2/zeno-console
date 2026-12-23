import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { STORAGE_KEY_CUSTOM_NODES } from '../config'
import { useFakeNode } from '../../test/helpers'
import NetworkSelector from './NetworkSelector.vue'

const render = async () => {
  const wrapper = mount(NetworkSelector, { props: { currentNode: 'ws://localhost:35998' } })
  await flushPromises()
  return wrapper
}

describe('NetworkSelector stored custom nodes', () => {
  beforeEach(() => localStorage.clear())

  it('lists only the stored nodes that are ws or wss URLs', async () => {
    localStorage.setItem(STORAGE_KEY_CUSTOM_NODES, JSON.stringify(['wss://a.example:35998', 42, 'javascript:x']))
    const w = await render()
    expect(w.text()).toContain('wss://a.example:35998')
    expect(w.text()).not.toContain('javascript:x')
    expect(w.text().match(/Custom Node(?! URL)/g)).toHaveLength(1)
    w.unmount()
  })

  it('lists no custom node for a stored object', async () => {
    localStorage.setItem(STORAGE_KEY_CUSTOM_NODES, JSON.stringify({ 0: 'wss://a.example:35998' }))
    const w = await render()
    expect(w.text()).not.toContain('wss://a.example:35998')
    expect(w.text()).not.toMatch(/Custom Node(?! URL)/)
    w.unmount()
  })

  it('does not save a typed custom node that is no ws or wss URL', async () => {
    const w = await render()
    const input = w.find('#custom-node')
    await input.setValue('ws://')
    await input.trigger('keyup.enter')
    await flushPromises()
    expect(localStorage.getItem(STORAGE_KEY_CUSTOM_NODES)).toBeNull()
    expect((input.element as HTMLInputElement).value).toBe('ws://')
    w.unmount()
  })
})

describe('NetworkSelector controls', () => {
  const LOCAL = 'ws://localhost:35998'
  const OTHER = 'wss://a.example:35998'
  let picked: string[]

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(STORAGE_KEY_CUSTOM_NODES, JSON.stringify([OTHER]))
    picked = []
    Object.assign(useFakeNode(), { changeNode: async (url: string) => void picked.push(url) })
  })
  afterEach(() => vi.restoreAllMocks())

  const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY_CUSTOM_NODES)!)
  const button = (w: Awaited<ReturnType<typeof render>>, name: string) => w.find(`button[aria-label="${name}"]`)
  const inUse = (w: Awaited<ReturnType<typeof render>>) =>
    w.findAll('button[aria-pressed]').map((b) => [b.attributes('aria-label'), b.attributes('aria-pressed')])

  it('has a button for each node, which says whether it is in use', async () => {
    const w = await render()
    expect(inUse(w)).toEqual([[`Default Node ${LOCAL}`, 'true'], [`Custom Node ${OTHER}`, 'false']])
    await button(w, `Custom Node ${OTHER}`).trigger('click')
    await flushPromises()
    expect(picked).toEqual([OTHER])
    expect(inUse(w)).toEqual([[`Default Node ${LOCAL}`, 'false'], [`Custom Node ${OTHER}`, 'true']])
    w.unmount()
  })

  it('names every button, and removes a node without a switch to it', async () => {
    const w = await render()
    expect(w.findAll('button').filter((b) => !b.attributes('aria-label') && b.text() === '')).toEqual([])
    await button(w, `Remove ${OTHER}`).trigger('click')
    await flushPromises()
    expect(picked).toEqual([])
    expect(stored()).toEqual([])
    expect(inUse(w)).toHaveLength(1)
    w.unmount()
  })

  it('says why it does not take an address, until that changes', async () => {
    const w = await render()
    const input = w.find('#custom-node')
    const problem = () => [w.find('[role="alert"]').exists() && w.find('[role="alert"]').text(), input.attributes('aria-invalid')]
    expect(problem()).toEqual([false, undefined])
    // The last one has a port no address can have.
    for (const typed of ['127.0.0.1:35998', 'http://127.0.0.1:35997', 'wss://node.example:359988']) {
      await input.setValue(typed)
      expect(problem()).toEqual([false, undefined])
      await button(w, 'Use this node').trigger('click')
      expect(problem()).toEqual(['Enter a full ws:// or wss:// address, such as wss://node.example:35998', 'true'])
    }
    await input.setValue('  ')
    await input.trigger('keyup.enter')
    expect(problem()).toEqual([false, undefined])
    expect(picked).toEqual([])

    await input.setValue(' ws://127.0.0.1:35998 ')
    await input.trigger('keyup.enter')
    await flushPromises()
    expect(picked).toEqual(['ws://127.0.0.1:35998'])
    expect(stored()).toEqual([OTHER, 'ws://127.0.0.1:35998'])
    expect((input.element as HTMLInputElement).value).toBe('')
    w.unmount()
  })
})
