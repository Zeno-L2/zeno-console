import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import type { Ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { useDomains, useSettings } from '@/core'
import { DEVNET_ADMIN, connectWallet, disconnectWallet, setNodeChain } from '@/core/composables/call-test-helpers'
import { useNavDomain, useNavItems, useNavPageDomain } from './nav'

const OTHER = 'z1qqjnwjjn286nmtnl8jehrndlqjkqlyvrcvrgy9'

function items() {
  let list: ReturnType<typeof useNavItems> | null = null
  mount({
    setup: () => {
      list = useNavItems()
      return () => null
    },
  })
  return list as unknown as ReturnType<typeof useNavItems>
}

const targets = (list: ReturnType<typeof useNavItems>) => list.value.map((i) => i.to)

describe('useNavItems', () => {
  afterEach(async () => {
    await useSettings().reset()
    await disconnectWallet()
    await setNodeChain(null)
  })

  it('shows the public items in sidebar order with no wallet', () => {
    expect(items().value.map((i) => `${i.group}:${i.label}`)).toEqual([
      'Explore:Dashboard',
      'Explore:Network',
      'Domain:Overview',
      'Domain:Batches',
      'Domain:Inputs',
      'Domain:Events',
      'Domain:Outbox',
      'Domain:Contracts',
      'Build:Playground',
      'Build:Deploy',
    ])
  })

  it('points every Domain item at the default domain outside a router', () => {
    const id = useDomains().defaultDomainId.value
    const domain = items().value.filter((i) => i.group === 'Domain')
    expect(domain.map((i) => i.to)).toEqual([
      `/domains/${id}`,
      `/domains/${id}/batches`,
      `/domains/${id}/inputs`,
      `/domains/${id}/events`,
      `/domains/${id}/outbox`,
      `/domains/${id}/contracts`,
    ])
  })

  it('points every Domain item at the domain the current route names', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/batches/:domainId(\\d+)/:batchId(\\d+)', component: { render: () => null } },
        { path: '/:pathMatch(.*)*', component: { render: () => null } },
      ],
    })
    await router.push('/batches/7/12')
    let list: ReturnType<typeof useNavItems> | null = null
    mount({ setup: () => { list = useNavItems(); return () => null } }, { global: { plugins: [router] } })
    const domain = (list as unknown as ReturnType<typeof useNavItems>).value.filter((i) => i.group === 'Domain')
    expect(domain.every((i) => i.to.startsWith('/domains/7'))).toBe(true)
  })

  it.each([
    ['/domains/7', 7, '?domain=7'],
    ['/deploy?domain=7', 7, '?domain=7'],
    ['/withdrawals?domain=7', 7, '?domain=7'],
    ['/domains/1/batches', 1, ''],
    ['/deploy?domain=x', 1, ''],
    ['/deploy?domain=2&domain=3', 1, ''],
    ['/network', 1, ''],
  ])('at %s points the Domain items, Deploy and Withdrawals at domain %i', async (url, id, query) => {
    await setNodeChain(69)
    await connectWallet()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/domains/:domainId(\\d+)/:page?', component: { render: () => null } },
        { path: '/:pathMatch(.*)*', component: { render: () => null } },
      ],
    })
    await router.push(url)
    let list: ReturnType<typeof useNavItems> | null = null
    mount({ setup: () => { list = useNavItems(); return () => null } }, { global: { plugins: [router] } })
    expect(useDomains().defaultDomainId.value).toBe(1)
    const to = targets(list as unknown as ReturnType<typeof useNavItems>)
    expect(to.filter((t) => t.startsWith('/domains/'))).toHaveLength(6)
    expect(to.every((t) => !t.startsWith('/domains/') || t.startsWith(`/domains/${id}`))).toBe(true)
    expect(to).toContain(`/deploy${query}`)
    expect(to).toContain(`/withdrawals${query}`)
  })

  it('takes the domain a page tells while that page is mounted, unless the address names one', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }] })
    await router.push('/tx/ab')
    let domain: ReturnType<typeof useNavDomain> | null = null
    mount({ setup: () => { domain = useNavDomain(); return () => null } }, { global: { plugins: [router] } })
    const now = () => (domain as unknown as ReturnType<typeof useNavDomain>).value
    const page = (id: Ref<number | null>) => mount({ setup: () => { useNavPageDomain(() => id.value); return () => null } })
    const first = ref<number | null>(null)
    const a = page(first)
    expect(now()).toBe(1)
    first.value = 7
    expect(now()).toBe(7)
    // The next page can be there before the last one is gone.
    const b = page(ref(9))
    a.unmount()
    expect(now()).toBe(9)
    await router.push('/deploy?domain=3')
    expect(now()).toBe(3)
    await router.push('/')
    b.unmount()
    expect(now()).toBe(1)
  })

  it('adds Withdrawals, not Admin, for a connected wallet that is not the administrator', async () => {
    await setNodeChain(69)
    await connectWallet()
    const list = targets(items())
    expect(list).toContain('/withdrawals')
    expect(list).not.toContain('/admin')
  })

  it('adds Admin once the connected address is the network administrator, giving twelve items', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    const list = items()
    expect(list.value).toHaveLength(12)
    expect(list.value.at(-1)?.to).toBe('/admin')
  })

  it('hides Admin on a chain the console does not know', async () => {
    await setNodeChain(7)
    await connectWallet(DEVNET_ADMIN)
    expect(targets(items())).not.toContain('/admin')
  })

  it('ignores a stored administrator address in the settings', async () => {
    await setNodeChain(69)
    await useSettings().update({ adminAddress: OTHER } as never)
    await connectWallet(OTHER)
    expect(targets(items())).not.toContain('/admin')
  })

  it('hides Admin and Withdrawals when no wallet is connected', async () => {
    await setNodeChain(69)
    const list = targets(items())
    expect(list).not.toContain('/admin')
    expect(list).not.toContain('/withdrawals')
  })

  it('hides Admin again after the wallet disconnects', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    const list = items()
    expect(targets(list)).toContain('/admin')
    await disconnectWallet()
    expect(targets(list)).not.toContain('/admin')
  })

  it('keeps no nav entry pointing at the temporary contracts workbench routes', () => {
    const list = items().value
    expect(list.some((i) => i.to === '/contracts')).toBe(false)
  })
})
