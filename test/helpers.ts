import { vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import type { Component } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { RouterView, createMemoryHistory, createRouter } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import { GatewayClient } from 'zeno-client'
import type { SendSource, SettlementSource } from 'zeno-client'
import { TokenStandard } from 'znn-typescript-sdk'
import { AccountService, GatewayService, SettlementService, ZenonService } from '@/core'
import { call, decoded, recordedSends, replayClient, settlementFromGateway } from './replay-client'
import type { RecordedCall } from './replay-client'
import { fakeZenonService } from './rpc-fixture'

/**
 * One GatewayService whose client replays the recorded gateway. Its
 * default Settlement holds entries built from the gateway's own
 * answers, so a Verified badge shows the client's checks ran, not
 * that the gateway is honest.
 */
export const gatewayService = new GatewayService({ getBatch: async () => null } as never)

export function useRecordedGateway(
  extra: RecordedCall[] = [],
  settlement: SettlementSource = settlementFromGateway(),
  sends: SendSource = recordedSends
) {
  const { client, requests } = replayClient(extra)
  vi.spyOn(gatewayService, 'client').mockResolvedValue(new GatewayClient(client, { settlement, sends }))
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(gatewayService)
  return requests
}

/** A SettlementService that answers from the recorded L1 results. */
export function useRecordedSettlement(overrides: Record<string, unknown> = {}) {
  const { service, calls } = fakeZenonService(1000, overrides)
  const settlement = new SettlementService(service)
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue(settlement)
  return { settlement, calls }
}

export interface PageRoute {
  path: string
  component: Component
  children?: RouteRecordRaw[]
}

/** Matches every path, so links to pages a test does not mount resolve without router warnings. */
export const anyRoute: RouteRecordRaw = { path: '/:pathMatch(.*)*', component: { render: () => null } }

/** Mounts a routed page inside the tooltip provider the badges need. */
export async function mountAt(url: string, routes: RouteRecordRaw[], root?: Component) {
  const router = createRouter({ history: createMemoryHistory(), routes: [...routes, anyRoute] })
  await router.push(url)
  await router.isReady()
  const wrapper = mount(
    root ?? { render: () => h(TooltipProvider, null, () => h(RouterView)) },
    { global: { plugins: [router] }, attachTo: document.body }
  )
  await flushPromises()
  return { wrapper, router }
}

/** Settlement's own account with a balance of `count` tokens. */
export function holdTokens(count: number) {
  const zts = (i: number) => TokenStandard.fromCore(Buffer.from((i + 1).toString(16).padStart(20, '0'), 'hex')).toString()
  const balanceInfoMap = Object.fromEntries(Array.from({ length: count }, (_, i) => [zts(i), { balance: 1n }]))
  vi.spyOn(AccountService.prototype, 'getAccountInfo').mockResolvedValue({ balanceInfoMap } as never)
}

/** A ZenonService that answers the node checks the shell makes, without a connection. */
export function useFakeNode(height = 1000) {
  const node = {
    ensureInitialized: async () => undefined,
    getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height }) } }),
    getNodeUrl: () => 'ws://node.example:35998',
    getChainId: () => 1,
    getNetworkId: () => 1,
    isConnected: () => true,
  }
  vi.spyOn(ZenonService, 'getInstance').mockReturnValue(node as never)
  return node
}

/**
 * A gateway whose client is a hand-made object, for list pages that are
 * asserted on the filter they send. `getHead` answers the recorded head.
 */
export function useFakeClient(methods: Record<string, unknown>) {
  const head = decoded(call('getHead').response.result)
  const client = { getHead: vi.fn(async () => ({ unverified: head })), ...methods }
  vi.spyOn(gatewayService, 'client').mockResolvedValue(client as never)
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(gatewayService)
  return client as Record<string, ReturnType<typeof vi.fn>>
}
