import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { useNetwork } from '@/core'
import { StubProvider } from '@/core/stub-provider'
import { useWalletProvider } from '@/core/composables/useWalletProvider'
import NetworkMismatchAlert from './NetworkMismatchAlert.vue'

const ACCOUNT = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'

describe('NetworkMismatchAlert', () => {
  let stub: StubProvider

  beforeEach(async () => {
    stub = new StubProvider()
    stub.results.getAccounts = []
    window.zenon = stub
    const network = useNetwork()
    network.chainId.value = 1
    network.currentNode.value = 'ws://localhost:35998'
    network.isInitialized.value = true
    await useWalletProvider().connect()
  })

  afterEach(async () => {
    await useWalletProvider().disconnect()
    delete window.zenon
    useNetwork().isInitialized.value = false
  })

  it('stays hidden when the wallet and the console agree', async () => {
    stub.results.getAccounts = [ACCOUNT]
    await useWalletProvider().connect()
    const wrapper = mount(NetworkMismatchAlert)
    expect(wrapper.find('[data-slot="network-mismatch"]').exists()).toBe(false)
  })

  it('names both chain ids when the wallet is on another chain', async () => {
    stub.results.getAccounts = [ACCOUNT]
    stub.results.getChainId = 69
    await useWalletProvider().connect()
    const wrapper = mount(NetworkMismatchAlert)
    const alert = wrapper.find('[data-slot="network-mismatch"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('69')
    expect(alert.text()).toContain('The wallet is on a different network')
    expect(alert.classes()).toContain('text-destructive')
  })

  it.each([
    ['the same node', 'ws://localhost:35998'],
    ['another node', 'wss://wallet.example:35998'],
  ])("compares the wallet's chain with the node's own, over %s", async (_, walletNode) => {
    // The wallet and the console both still hold chain 1, what they start with.
    stub.results.getAccounts = [ACCOUNT]
    stub.results.getNodeUrl = walletNode
    useNetwork().nodeChainId.value = 69
    await useWalletProvider().connect()
    const alert = mount(NetworkMismatchAlert).find('[data-slot="network-mismatch"]')
    const text = alert.text().replace(/\s+/g, ' ')
    expect(text).toMatch(/^The wallet is on a different network/)
    expect(text).toContain("The wallet signs for chain id 1, but the console's node is on chain 69, so the console sends nothing.")
    expect(text.includes("The wallet's node is")).toBe(walletNode !== 'ws://localhost:35998')
    expect(alert.classes()).toContain('text-destructive')
    useNetwork().nodeChainId.value = null
  })

  it.each([1, null])('does not call another node another network, on chain %s', async (nodeChain) => {
    stub.results.getAccounts = [ACCOUNT]
    stub.results.getNodeUrl = 'wss://wallet.example:35998'
    useNetwork().nodeChainId.value = nodeChain
    await useWalletProvider().connect()
    const alert = mount(NetworkMismatchAlert).find('[data-slot="network-mismatch"]')
    const text = alert.text().replace(/\s+/g, ' ')
    expect(text).toMatch(/^The wallet uses another node/)
    expect(text).toContain("The wallet's node is wss://wallet.example:35998, but the console reads from ws://localhost:35998.")
    expect(text).not.toContain('different network')
    expect(alert.classes()).not.toContain('text-destructive')
    useNetwork().nodeChainId.value = null
  })

  it.each([
    [69, "set the console to it: open Select node in the top bar and change the chain id."],
    [1, 'so switch the wallet.'],
    [7, null],
    [null, null],
  ])('says which side to change when the node is on chain %s', async (nodeChain, advice) => {
    stub.results.getAccounts = [ACCOUNT]
    stub.results.getChainId = 69
    useNetwork().nodeChainId.value = nodeChain
    await useWalletProvider().connect()
    const text = mount(NetworkMismatchAlert).find('[data-slot="network-mismatch"]').text().replace(/\s+/g, ' ')
    expect(text).toContain('The wallet signs for chain id 69, but the console is set to 1.')
    if (advice) expect(text).toContain(advice)
    else expect(text).not.toContain('Your node is on')
    useNetwork().nodeChainId.value = null
  })

  it('stays hidden while the console holds placeholder values', async () => {
    useNetwork().isInitialized.value = false
    stub.results.getAccounts = [ACCOUNT]
    stub.results.getChainId = 69
    await useWalletProvider().connect()
    const wrapper = mount(NetworkMismatchAlert)
    await flushPromises()
    expect(wrapper.find('[data-slot="network-mismatch"]').exists()).toBe(false)
  })

  it('appears when the console network changes under a connected wallet', async () => {
    stub.results.getAccounts = [ACCOUNT]
    await useWalletProvider().connect()
    const wrapper = mount(NetworkMismatchAlert)
    expect(wrapper.find('[data-slot="network-mismatch"]').exists()).toBe(false)
    useNetwork().chainId.value = 5
    await flushPromises()
    expect(wrapper.find('[data-slot="network-mismatch"]').exists()).toBe(true)
  })
})
