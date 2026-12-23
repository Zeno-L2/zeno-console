import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import PauseBanner from './PauseBanner.vue'

const banner = (submitEndHeight: number) =>
  mount(PauseBanner, {
    props: {
      pause: { global: { submitPaused: true, relayPaused: false, submitEndHeight, relayEndHeight: 0 }, domains: [] } as never,
      frontierHeight: 100,
    },
  })

describe('PauseBanner', () => {
  it('shows no banner for a flag still set after its end height', () => {
    expect(banner(90).find('[data-slot="pause-banner"]').exists()).toBe(false)
  })

  it('lists a scope in force with its end height', () => {
    const w = banner(500)
    expect(w.find('[data-slot="pause-banner"]').exists()).toBe(true)
    expect(w.text()).toContain('Inputs and batches paused, ends at height 500')
  })

  it('reads each scope of a domain against its own end height', () => {
    const w = mount(PauseBanner, {
      props: {
        pause: {
          global: null,
          domains: [{ domainId: 3, submitPaused: true, relayPaused: true, submitEndHeight: 90, relayEndHeight: 500 }],
        } as never,
        frontierHeight: 100,
      },
    })
    expect(w.text()).toContain('Relay paused, ends at height 500')
    expect(w.text()).not.toContain('Inputs and batches paused')
  })
})
