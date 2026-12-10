import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import type { VerificationInput } from '../core/verification'
import VerificationBadge from './VerificationBadge.vue'

const render = (props: VerificationInput) =>
  mount({ render: () => h(TooltipProvider, null, () => h(VerificationBadge, props)) })

describe('VerificationBadge', () => {
  const stateOf = (w: ReturnType<typeof render>) =>
    w.find('[data-slot="verification-badge"]').attributes('data-state')

  it('shows Gateway for a value with no check', () => {
    const w = render({ check: null })
    expect(w.text()).toBe('Gateway')
    expect(stateOf(w)).toBe('gateway')
  })

  it('shows Verified when the root was checked', () => {
    const w = render({ check: { rootChecked: true } })
    expect(w.text()).toBe('Verified')
    expect(stateOf(w)).toBe('verified')
  })

  it('shows Pending when the root was not checked', () => {
    const w = render({ check: { rootChecked: false } })
    expect(w.text()).toBe('Pending')
    expect(stateOf(w)).toBe('pending')
  })

  it('shows Inconsistent when the domain is inconsistent', () => {
    const w = render({ check: { rootChecked: true }, domainStatus: 'INCONSISTENT' })
    expect(w.text()).toBe('Inconsistent')
  })

  it('shows Inconsistent when a check failed', () => {
    const w = render({ check: null, failed: true })
    expect(w.text()).toBe('Inconsistent')
    expect(stateOf(w)).toBe('inconsistent')
  })
})
