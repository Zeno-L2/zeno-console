import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { STORAGE_KEY_CUSTOM_NODES } from '../config'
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
