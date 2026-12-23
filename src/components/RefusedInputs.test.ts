import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { useFakeNode, useRecordedSettlement } from '../../test/helpers'
import RefusedInputs from './RefusedInputs.vue'

enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())

const none = { submitPaused: false, submitEndHeight: 0, relayPaused: false, relayEndHeight: 0 }

async function notice(status: number, own: Partial<typeof none> = {}) {
  useFakeNode()
  useRecordedSettlement({
    'embedded.settlement.getPauseState': { global: none, domains: [{ domainId: 2, status, ...none, ...own }] },
  })
  const w = mount(RefusedInputs, { props: { domainId: 2 } })
  await flushPromises()
  return w.find('[data-slot="refused-inputs"]')
}

describe('RefusedInputs', () => {
  it('says nothing while Settlement takes every input', async () => {
    expect((await notice(0)).exists()).toBe(false)
  })

  it('says what a paused domain refuses, what it still takes and where an amount goes', async () => {
    const text = (await notice(1)).text().replace(/\s+/g, ' ')
    expect(text).toContain('Domain 2 is paused')
    expect(text).toContain('refuses deposits, storage purchases, deploys, upgrades and calls that carry a value. A call without a value still goes through.')
    expect(text).toContain('goes back to the sender')
  })

  it('says that a submit pause refuses every call too, and until when', async () => {
    const text = (await notice(0, { submitPaused: true, submitEndHeight: 1200 })).text().replace(/\s+/g, ' ')
    expect(text).toContain('Until height 1200 at the latest, Settlement refuses every deposit, call,')
    expect(text).not.toContain('still goes through')
  })
})
