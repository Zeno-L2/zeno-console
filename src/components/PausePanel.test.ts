import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { useSettings, useSettlement } from '@/core'
import { DEVNET_ADMIN, connectWallet, disconnectWallet, setNodeChain } from '@/core/composables/call-test-helpers'
import PausePanel from './PausePanel.vue'

enableAutoUnmount(afterEach)

/** One entry of Settlement's pause state, for the batch submission scope. */
const submit = (submitPaused: boolean, submitEndHeight: number) => ({ submitPaused, submitEndHeight, relayPaused: false, relayEndHeight: 0 })

describe('PausePanel', () => {
  const onChain = useSettlement()

  beforeEach(async () => {
    // A devnet, whose cooldown is 60 momentums.
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    onChain.frontierHeight.value = 1000
  })
  afterEach(async () => {
    onChain.pause.value = null
    await useSettings().reset()
    await disconnectWallet()
    await setNodeChain(null)
  })

  /** The panel over a pause state, with its radio buttons `picks` clicked. */
  async function render(global: ReturnType<typeof submit> | null, own: ReturnType<typeof submit> | null, ...picks: string[]) {
    onChain.pause.value = { global, domains: own ? [{ domainId: 1, status: 0, ...own }] : [] } as never
    const w = mount(PausePanel)
    for (const pick of picks) await w.find(pick).trigger('click')
    await flushPromises()
    return w
  }
  const note = (w: Awaited<ReturnType<typeof render>>) => w.find('[data-slot="pause-note"]')
  const disabled = (w: Awaited<ReturnType<typeof render>>, label: string) =>
    w.findAll('button').find((b) => b.text() === label)!.attributes('disabled') !== undefined

  it.each([
    ['its own pause', null, submit(true, 1200), [], 'Paused until height 1200 at the latest. A resume ends it now.'],
    ['the pause of every domain', submit(true, 1300), null, [], 'Every domain is paused until height 1300 at the latest. Only a resume of every domain ends that pause.'],
    ['both pauses', submit(true, 1300), submit(true, 1200), [], 'Every domain is paused until height 1300 at the latest. Only a resume of every domain ends that pause.'],
    ['its own cooldown', null, submit(false, 990), [], 'Settlement refuses a new pause before height 1050, the end of the cooldown after the last one.'],
    ['a pause that lapsed', null, submit(true, 990), [], 'Settlement refuses a new pause before height 1050, the end of the cooldown after the last one.'],
    ['the cooldown of every domain', submit(false, 995), submit(false, 990), [], 'Settlement refuses a new pause before height 1055, the end of the cooldown after the last one.'],
    ['a pause of every domain, chosen', submit(true, 1300), null, ['#t-global'], 'Paused until height 1300 at the latest. A resume ends it now.'],
  ])('names %s and disables neither button', async (_name, global, own, picks, text) => {
    const w = await render(global, own, ...picks)
    expect(note(w).text()).toBe(text)
    expect(disabled(w, 'Pause')).toBe(false)
    expect(disabled(w, 'Resume')).toBe(false)
  })

  it.each([
    ['nothing was paused', null, null, []],
    ['the cooldown is over', null, submit(false, 940), []],
    ['only the other scope is paused', null, submit(true, 1200), ['#s-relay']],
    ['only a domain is paused and every domain is chosen', null, submit(true, 1200), ['#t-global']],
  ])('shows no note when %s', async (_name, global, own, picks) => {
    expect(note(await render(global, own, ...picks)).exists()).toBe(false)
  })

  it('asks for the confirmation before a relay pause, not before a resume', async () => {
    const w = await render(null, null, '#s-relay')
    expect(disabled(w, 'Pause')).toBe(true)
    expect(disabled(w, 'Resume')).toBe(false)
    await w.find('#relay-confirm').trigger('click')
    expect(disabled(w, 'Pause')).toBe(false)
  })

  it('needs a domain id for both sends', async () => {
    const w = await render(null, submit(true, 1200))
    await w.find('#pause-domain').setValue('')
    expect(disabled(w, 'Pause')).toBe(true)
    expect(disabled(w, 'Resume')).toBe(true)
    expect(note(w).exists()).toBe(false)
  })
})
