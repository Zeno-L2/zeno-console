import { vi } from 'vitest'
import { Zenon, settlement } from 'znn-typescript-sdk'
import { GatewayClient, selectorOf, sha3 } from 'zeno-client'
import type { ContractInterface, SimulateResult } from 'zeno-client'
import { AccountService } from '../account-service'
import type { NodeBlock } from '../account-service'
import { GatewayService } from '../gateway-service'
import { SettlementService } from '../settlement-service'
import { StubProvider } from '../stub-provider'
import { wire } from '../../../test/replay-client'
import { ZenonService } from '../zenon-service'
import { useNetwork } from './useNetwork'
import { useWalletProvider } from './useWalletProvider'

export const CONTRACT_ID = '11'.repeat(32)
export const ADDRESS = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

export const selectorHex = (name: string) => hex(selectorOf(name))

/** A version-1 runtimeConfig with the WASM defaults, but for `over`. */
export const runtimeConfig = (over: { maxCallPayload?: number; maxInputGas?: bigint } = {}) => Buffer.from(settlement.encodeRuntimeConfig({
  maxCallPayload: 8192, maxInputGas: 100_000_000n, maxReturnData: 4096, maxExecutionResult: 32768,
  maxStateValueSize: 16384, maxEventsPerExecution: 64, maxEventDataSize: 1024, maxTopicsPerEvent: 4,
  maxOutboxPerExecution: 32, maxChunkedPayload: 262144, storageFees: 0, ...over,
}))

export const DOMAIN_RUNTIME_CONFIG = runtimeConfig()

/** A hand-written interface in the interface_version 1 shape. */
export const iface: ContractInterface = {
  interface_version: 1,
  encoding: 'zeno-selector-v1',
  code_hash: '00'.repeat(32),
  methods: [
    {
      name: 'add',
      selector: selectorHex('add'),
      payable: true,
      readonly: false,
      inputs: [{ name: 'amount', type: 'u64' }],
      outputs: [{ name: 'total', type: 'u64' }],
    },
    {
      name: 'get',
      selector: selectorHex('get'),
      payable: false,
      readonly: true,
      inputs: [],
      outputs: [{ name: 'total', type: 'u64' }],
    },
  ],
  on_deposit: null,
  events: [
    {
      name: 'Added',
      topic: hex(sha3(new TextEncoder().encode('Added'))),
      fields: [{ name: 'amount', type: 'u64', indexed: false }],
    },
  ],
  errors: [{ code: 1, name: 'Overflow', fields: [{ name: 'limit', type: 'u64' }], description: 'The limit is reached.' }],
  storage: [],
}

export const simulation = (over: Partial<SimulateResult> = {}): SimulateResult => ({
  domainId: 1,
  batchId: 3n,
  postStateRoot: '',
  verified: false,
  simulated: true,
  inputIndex: 14n,
  momentumHeight: 100n,
  momentumTime: 1n,
  momentumHash: '',
  status: 'SUCCESS',
  gasUsed: 4000n,
  abortCode: 0,
  contractId: CONTRACT_ID,
  codeHash: '22'.repeat(32),
  returnData: '0000000000000009',
  events: [],
  outbox: [],
  stateDiff: [],
  ...over,
})

export interface SimulateRig {
  requests: { method: string; params: unknown[] }[]
  /** What zeno_simulate answers, per tag. A missing tag answers -32002. */
  answers: Record<string, SimulateResult | { code: number; message: string }>
}

/** Settlement takes every token: each has its record in every domain. */
export const stubTakenTokens = () => vi.spyOn(SettlementService.prototype, 'getAssetInfo').mockResolvedValue({} as never)

/** A gateway whose zeno_simulate answers from `rig.answers`, behind the real GatewayClient. */
export function useSimulateGateway(): SimulateRig {
  stubTakenTokens()
  const rig: SimulateRig = { requests: [], answers: { latest: simulation() } }
  const client = {
    async sendRequest(method: string, params: unknown[] = []) {
      rig.requests.push({ method, params })
      if (method === 'zeno_simulate') {
        const tag = (params[2] as string | undefined) ?? 'latest'
        const answer = rig.answers[tag] ?? { code: -32002, message: 'tag is not served' }
        if ('code' in answer) throw answer
        return wire(answer)
      }
      throw { code: -32601, message: `unexpected ${method}` }
    },
  }
  const service = new GatewayService({ getBatch: async () => null } as never)
  vi.spyOn(service, 'client').mockResolvedValue(new GatewayClient(client as never))
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service)
  return rig
}

/**
 * Stubs the adapter's node reads: chain `chain`, and every send shown
 * as the stub wallet's own, with the contents of the latest send whose
 * reply names the requested height. Settlement takes every token.
 */
export function stubNodeReads(chain = 1): void {
  stubTakenTokens()
  const service = AccountService.prototype
  vi.spyOn(service, 'getNodeChainId').mockResolvedValue(chain)
  vi.spyOn(service, 'getBlockAt').mockImplementation(async (_address, height) => {
    const stub = window.zenon as StubProvider
    const send = [...stub.sent]
      .reverse()
      .find((entry) => (entry.reply as { height?: unknown } | undefined)?.height === height)
    const reply = send?.reply as { hash?: string } | undefined
    if (!send || !reply?.hash) return null
    const block = send.block as Omit<NodeBlock, 'hash' | 'address'>
    return {
      hash: reply.hash,
      height,
      address: (stub.results.getAccounts as string[])[0],
      toAddress: block.toAddress,
      tokenStandard: block.tokenStandard,
      amount: block.amount,
      data: block.data,
    }
  })
  vi.spyOn(service, 'getFrontierBlockHeight').mockResolvedValue(0)
  vi.spyOn(service, 'getBlockByHash').mockResolvedValue(null)
}

/** Connects a stub wallet and returns it. */
export async function connectWallet(address = ADDRESS): Promise<StubProvider> {
  Zenon.setChainID(1)
  stubNodeReads()
  const stub = new StubProvider()
  stub.results.getAccounts = [address]
  window.zenon = stub
  await useWalletProvider().connect()
  return stub
}

export async function disconnectWallet(): Promise<void> {
  const stub = window.zenon as StubProvider | undefined
  if (stub) stub.results.getAccounts = []
  await useWalletProvider().disconnect()
  delete window.zenon
}

export interface StateRig {
  requests: { method: string; params: unknown[] }[]
  /** What zeno_getStateAt answers, per tag. A missing tag answers -32002. */
  answers: Record<string, { present: boolean; value: string | null; batchId?: bigint; verified?: boolean } | { code: number; message: string }>
}

/** A gateway whose zeno_getStateAt answers from `rig.answers`, behind the real GatewayClient. */
export function useStateGateway(): StateRig {
  const rig: StateRig = { requests: [], answers: { latest: { present: false, value: null } } }
  const client = {
    async sendRequest(method: string, params: unknown[] = []) {
      rig.requests.push({ method, params })
      if (method === 'zeno_getStateAt') {
        const tag = (params[2] as string | undefined) ?? 'latest'
        const answer = rig.answers[tag] ?? { code: -32002, message: 'tag is not served' }
        if ('code' in answer) throw answer
        return {
          domainId: params[0],
          batchId: (answer.batchId ?? 7n).toString(),
          verified: answer.verified ?? true,
          postStateRoot: '',
          path: params[1],
          present: answer.present,
          value: answer.value,
        }
      }
      throw { code: -32601, message: `unexpected ${method}` }
    },
  }
  const service = new GatewayService({ getBatch: async () => null } as never)
  vi.spyOn(service, 'client').mockResolvedValue(new GatewayClient(client as never))
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service)
  return rig
}

/** An interface with a counter item and a vault-style map keyed by account and asset. */
export const stateIface: ContractInterface = {
  ...iface,
  storage: [
    { name: 'count', kind: 'item', namespace: '0x01', key: [], hashed: false, value: 'u64', description: 'An absent leaf is 0.' },
    {
      name: 'balances',
      kind: 'map',
      namespace: '0x02',
      key: [
        { name: 'account', type: 'hash' },
        { name: 'asset', type: 'bytes32' },
      ],
      hashed: true,
      value: 'u256',
      description: 'An absent leaf is a zero balance.',
    },
  ],
}

/** The devnet administrator's address (chain 69 in NETWORK_RULES). */
export const DEVNET_ADMIN = 'z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d'

/**
 * Makes the node report `chain` as its chain identifier, or none for
 * null, by running a connection check over a fake frontier momentum.
 */
export async function setNodeChain(chain: number | null): Promise<void> {
  const spy = vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
    ensureInitialized: async () => undefined,
    getZenon: () => ({
      ledger: { getFrontierMomentum: async () => ({ height: 1, chainIdentifier: chain ?? undefined }) },
    }),
  } as never)
  try {
    await useNetwork().checkConnection()
  } finally {
    spy.mockRestore()
  }
}
