import { computed, inject, onScopeDispose, shallowRef } from 'vue'
import type { Component } from 'vue'
import { routeLocationKey, useRoute } from 'vue-router'
import {
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  BoxesIcon,
  FileCode2Icon,
  GaugeIcon,
  GlobeIcon,
  InboxIcon,
  LayoutDashboardIcon,
  ShieldIcon,
  SquareTerminalIcon,
  UploadIcon,
  ZapIcon,
} from '@lucide/vue'
import { useDomains, useNetwork } from '@/core'
import { isAdminAddress } from '@/core/admin-gate'
import { useWalletProvider } from '@/core/composables/useWalletProvider'

export type NavGroup = 'Explore' | 'Domain' | 'Build' | 'Manage'

export interface NavItem {
  to: string
  label: string
  match: RegExp[]
  icon: Component
  /** The sidebar section the item sits under. */
  group: NavGroup
  /** Shown only with a connected wallet, or only to the configured administrator. */
  requires?: 'wallet' | 'admin'
}

const pageDomain = shallowRef<(() => number | null) | null>(null)

/** Tells the sidebar the domain of a page whose address names none, while the caller is mounted. */
export function useNavPageDomain(domainId: () => number | null) {
  pageDomain.value = domainId
  onScopeDispose(() => {
    if (pageDomain.value === domainId) pageDomain.value = null
  })
}

/**
 * The domain the sidebar points at: the one the current page is about, which its path names or
 * its `?domain=`, or which the page told through useNavPageDomain. Otherwise, and outside a
 * router, it is the default domain.
 */
export function useNavDomain() {
  const route = inject(routeLocationKey, null)
  const { defaultDomainId } = useDomains()
  return computed(() => {
    const id = route?.params.domainId ?? route?.query.domain
    if (typeof id === 'string' && /^\d+$/.test(id)) return Number(id)
    return pageDomain.value?.() ?? defaultDomainId.value
  })
}

/**
 * Every page the visitor may see, in sidebar order. The Domain items, Deploy and Withdrawals
 * point at the domain from useNavDomain. Detail pages light the item of the list they belong to.
 */
export function useNavItems() {
  const network = useNetwork()
  const wallet = useWalletProvider()
  const domainId = useNavDomain()
  const { defaultDomainId } = useDomains()
  return computed<NavItem[]>(() => {
    const domain = `/domains/${domainId.value}`
    // Without it these pages open with the default domain, and a deploy there is paid for.
    const query = domainId.value === defaultDomainId.value ? '' : `?domain=${domainId.value}`
    const items: NavItem[] = [
      { to: '/', label: 'Dashboard', match: [/^\/$/], icon: LayoutDashboardIcon, group: 'Explore' },
      { to: '/network', label: 'Network', match: [/^\/network/], icon: GlobeIcon, group: 'Explore' },
      {
        to: domain,
        label: 'Overview',
        match: [/^\/domains\/\d+\/?$/],
        icon: GaugeIcon,
        group: 'Domain',
      },
      {
        to: `${domain}/batches`,
        label: 'Batches',
        match: [/^\/domains\/\d+\/batches/, /^\/batches\//],
        icon: BoxesIcon,
        group: 'Domain',
      },
      {
        to: `${domain}/inputs`,
        label: 'Inputs',
        match: [/^\/domains\/\d+\/inputs/, /^\/tx\//, /^\/address\//],
        icon: InboxIcon,
        group: 'Domain',
      },
      {
        to: `${domain}/events`,
        label: 'Events',
        match: [/^\/domains\/\d+\/events/],
        icon: ZapIcon,
        group: 'Domain',
      },
      {
        to: `${domain}/outbox`,
        label: 'Outbox',
        match: [/^\/domains\/\d+\/outbox/, /^\/outbox\//],
        icon: ArrowUpFromLineIcon,
        group: 'Domain',
      },
      {
        to: `${domain}/contracts`,
        label: 'Contracts',
        match: [/^\/domains\/\d+\/contracts/, /^\/contracts\//],
        icon: FileCode2Icon,
        group: 'Domain',
      },
      {
        to: '/playground',
        label: 'Playground',
        match: [/^\/playground/],
        icon: SquareTerminalIcon,
        group: 'Build',
      },
      { to: `/deploy${query}`, label: 'Deploy', match: [/^\/deploy/], icon: UploadIcon, group: 'Build' },
      {
        to: `/withdrawals${query}`,
        label: 'Withdrawals',
        match: [/^\/withdrawals/],
        requires: 'wallet',
        icon: ArrowDownToLineIcon,
        group: 'Manage',
      },
      {
        to: '/admin',
        label: 'Admin',
        match: [/^\/admin/],
        requires: 'admin',
        icon: ShieldIcon,
        group: 'Manage',
      },
    ]
    const isAdmin = isAdminAddress(wallet.address.value, network.rules.value?.administrator ?? null)
    return items.filter(
      (item) =>
        !item.requires ||
        (item.requires === 'wallet' ? wallet.isConnected.value : isAdmin)
    )
  })
}

export function useNavActive() {
  const route = useRoute()
  return (item: NavItem) => item.match.some((pattern) => pattern.test(route.path))
}
