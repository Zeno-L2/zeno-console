import { afterEach, expect, it } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { useDomains } from '@/core'
import { CONTRACT_ID, iface, runtimeConfig } from '@/core/composables/call-test-helpers'
import CallTab from './CallTab.vue'

enableAutoUnmount(afterEach)

it('shows the payload limit of the domain, not the default', () => {
  const { domains } = useDomains()
  domains.value = [{ domainId: 2, runtimeConfig: runtimeConfig({ maxCallPayload: 100 }) }] as never
  const payload = (domainId: number) =>
    mount(CallTab, { props: { domainId, contractId: CONTRACT_ID, iface, features: null, tag: 'latest' } }).text()
  expect(payload(2)).toContain('0 / 100 bytes')
  expect(payload(1)).toContain('0 / 8192 bytes')
  domains.value = []
})
