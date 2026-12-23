import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { l1Caller, selectorOf, sha3 } from 'zeno-client'
import type { ContractInterface, ReceiptResult } from 'zeno-client'
import { Address as AddressText, TooltipProvider } from 'nom-ui-vue'
import { Address, QSR_ZTS, TokenStandard, settlement } from 'znn-typescript-sdk'
import { AccountService } from '@/core'
import { result } from '../../test/replay-client'
import type { ReceiptCheck } from '../core/tx-tracker-service'
import ReceiptView from './ReceiptView.vue'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

const iface: ContractInterface = {
  interface_version: 1,
  encoding: 'zeno-selector-v1',
  code_hash: '00'.repeat(32),
  methods: [
    {
      name: 'add',
      selector: hex(selectorOf('add')),
      payable: false,
      readonly: false,
      inputs: [{ name: 'amount', type: 'u64' }],
      outputs: [{ name: 'total', type: 'u64' }],
    },
  ],
  on_deposit: null,
  events: [
    { name: 'Added', topic: hex(sha3(new TextEncoder().encode('Added'))), fields: [{ name: 'amount', type: 'u64', indexed: false }] },
  ],
  errors: [{ code: 1, name: 'Overflow', fields: [{ name: 'limit', type: 'u64' }], description: 'The limit is reached.' }],
  storage: [],
}

const base = (): ReceiptResult => structuredClone(result<ReceiptResult>('getReceipt success'))
const source = '00'.repeat(32)
const withdrawal = {
  outboxId: '11'.repeat(32),
  sourceContract: source,
  inputIndex: 11n,
  outboxIndex: 0,
  kind: 'L1_WITHDRAWAL',
  targetContract: null,
  recipient: 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth',
  assetId: '22'.repeat(32),
  amount: '50000000000',
  payload: '',
}
const event = { contractId: '11'.repeat(32), inputIndex: 1n, eventIndex: 0, topics: [hex(sha3(new TextEncoder().encode('Added')))], data: '0000000000000005' }

const finalize = (): ReceiptResult => ({ ...base(), events: [event], outbox: [withdrawal] }) as unknown as ReceiptResult
const call = (): ReceiptResult =>
  ({
    ...base(),
    returnData: '0000000000000009',
    input: { kind: 'CallL2', inputKind: 0, sourceAccountBlockHash: source, payload: hex(selectorOf('add')) + '0000000000000005' },
  }) as unknown as ReceiptResult
const revert = (): ReceiptResult =>
  ({
    ...call(),
    receipt: { ...base().receipt, status: 'REVERT', abortCode: 1 },
    returnData: '000000000000002a',
    outbox: [withdrawal],
  }) as unknown as ReceiptResult

const view = (receipt: ReceiptResult, proof: ReceiptCheck) =>
  mount({ render: () => h(TooltipProvider, null, () => h(ReceiptView, { receipt, iface, proof })) })

const COMMON = ['Batch', 'Input index', 'Gas used', 'Abort code', 'Contract', 'Input', 'Events']
const cases: [string, () => ReceiptResult, string[]][] = [
  ['a deploy or upgrade finalize', finalize, [...COMMON, 'Deploy or upgrade', 'Return data']],
  ['a call', call, [...COMMON, 'Method', 'Return value']],
  ['a revert', revert, [...COMMON, 'Method', 'Overflow']],
]

describe('ReceiptView unchecked marks', () => {
  it.each(cases)('marks every field of %s until the receipt is verified', (_name, make, labels) => {
    const w = view(make(), { state: 'bound' })
    const text = w.text()
    for (const label of labels) expect(text, label).toContain(`${label} (unchecked)`)
    expect(text).toContain('Domain')
    expect(text).not.toContain('Domain (unchecked)')
    expect(text).not.toContain('Sender (unchecked)')
    w.unmount()
  })

  it.each(cases)('marks nothing of %s once the receipt is verified', (_name, make) => {
    const w = view(make(), { state: 'verified' })
    expect(w.text()).not.toContain('(unchecked)')
    w.unmount()
  })

  it('renders a refund amount that is not a number as malformed, without throwing', () => {
    vi.spyOn(AccountService.prototype, 'getToken').mockResolvedValue(null)
    const znn = '00'.repeat(22) + '14e66318c6318c6318c6'
    const receipt = { ...revert(), outbox: [{ ...withdrawal, assetId: znn, amount: 'x' }] } as unknown as ReceiptResult
    const w = view(receipt, { state: 'verified' })
    expect(w.find('[data-slot="status-explanation"]').text()).toContain('Malformed amount')
    w.unmount()
  })

  it('names the token of a refund, for QSR and for any other token', async () => {
    const refundOf = async (zts: TokenStandard, amount: string) => {
      const assetId = settlement.assetIdFromZts(zts).toString()
      const w = view({ ...revert(), outbox: [{ ...withdrawal, assetId, amount }] } as unknown as ReceiptResult, { state: 'verified' })
      await flushPromises()
      return w.find('[data-slot="status-explanation"] [data-slot="asset-amount"]').text()
    }
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken: async () => ({ symbol: 'TEST', decimals: 6 }) } as never)
    expect(await refundOf(QSR_ZTS, '250000000')).toContain('QSR')
    const test = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex'))
    expect(await refundOf(test, '1500000')).toMatch(/^1\.5TESTzts1/)
    vi.restoreAllMocks()
  })

  it('says what the 32 bytes of a token and of the sender stand for, in an event, an error and a return value', () => {
    const sender = 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth'
    const caller = l1Caller(Address.parse(sender)).toString()
    const qsr = settlement.assetIdFromZts(QSR_ZTS).toString()
    const fields = [
      { name: 'account', type: 'hash' },
      { name: 'asset', type: 'assetId' },
    ]
    const naming: ContractInterface = {
      ...iface,
      methods: [{ ...iface.methods[0], outputs: fields }],
      events: [{ ...iface.events[0], fields: fields.map((f) => ({ ...f, indexed: true })) }],
      errors: [{ ...iface.errors[0], fields }],
    }
    const meanings = (receipt: ReceiptResult) => {
      const w = mount({
        render: () => h(TooltipProvider, null, () => h(ReceiptView, { receipt: { ...receipt, sender }, iface: naming, proof: { state: 'verified' } })),
      })
      const shown = w.findAll('[data-slot="value-meaning"]').map((m) => {
        const address = m.findComponent(AddressText)
        return address.exists() ? address.props('address') : m.text()
      })
      w.unmount()
      return shown
    }
    const emitted = { ...event, topics: [event.topics[0], caller, qsr], data: '' }
    expect(meanings({ ...finalize(), events: [emitted] } as unknown as ReceiptResult)).toEqual([sender, 'Token QSR'])
    expect(meanings({ ...revert(), returnData: caller + qsr } as unknown as ReceiptResult)).toEqual([sender, 'Token QSR'])
    expect(meanings({ ...call(), returnData: caller + qsr } as unknown as ReceiptResult)).toEqual([sender, 'Token QSR'])
  })

  it('shows what a send carried: its deposit, its arguments and the bytes it bought', async () => {
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken: async () => ({ symbol: 'TEST', decimals: 6 }) } as never)
    const test = settlement.assetIdFromZts(TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex'))).toString()
    const paid = { ...call(), input: { ...call().input, depositAsset: test, depositAmount: '1500000' } } as unknown as ReceiptResult
    for (const state of ['bound', 'verified'] as const) {
      const mark = state === 'bound' ? ' (unchecked)' : ''
      const w = view(paid, { state })
      await flushPromises()
      expect(w.find('[data-slot="receipt-deposit"]').text()).toMatch(new RegExp(`^Deposit${mark.replace(/[()]/g, '\\$&')}1\\.5TESTzts1`))
      expect(w.find('[data-slot="receipt-args"]').text()).toBe(`Arguments${mark}amount5`)
      w.unmount()
    }
    const znn = '00'.repeat(22) + '14e66318c6318c6318c6'
    const alone = view({ ...revert(), input: { ...call().input, depositAsset: znn, depositAmount: '100000000' }, outbox: [{ ...withdrawal, assetId: znn, amount: '100000000' }] } as unknown as ReceiptResult, { state: 'verified' })
    expect(alone.findAll('[data-slot="asset-amount"]')).toHaveLength(2)
    expect(alone.find('[data-slot="asset-amount"] .invisible').exists()).toBe(false)
    alone.unmount()
    const bought = { ...base(), input: { kind: 'BuyStorage', inputKind: 2, sourceAccountBlockHash: source, bytes: '1024' } } as unknown as ReceiptResult
    const w = view(bought, { state: 'verified' })
    expect(w.text()).toContain('Bytes bought1024')
    expect(w.find('[data-slot="receipt-deposit"]').exists()).toBe(false)
    expect(w.find('[data-slot="receipt-args"]').exists()).toBe(false)
    expect(view(call(), { state: 'verified' }).text()).not.toContain('Bytes bought')
    w.unmount()
    vi.restoreAllMocks()
  })

  it('marks the refund and outbox sentences', () => {
    const bound = view(revert(), { state: 'bound' })
    const refund = bound.find('[data-slot="status-explanation"] p:nth-child(2)').text()
    expect(refund).toContain('refunded')
    expect(refund.endsWith(' (unchecked)')).toBe(true)
    bound.unmount()

    const outbox = view(finalize(), { state: 'bound' })
    const sentence = outbox.findAll('p').find((p) => p.text().includes('outbox'))?.text() ?? ''
    expect(sentence).toContain('outbox')
    expect(sentence.endsWith(' (unchecked)')).toBe(true)
    outbox.unmount()

    const verified = view(revert(), { state: 'verified' })
    expect(verified.find('[data-slot="status-explanation"]').text()).not.toContain('(unchecked)')
    verified.unmount()
  })

  it('marks Domain and Sender while the bindings are unchecked', () => {
    const w = view(call(), { state: 'waiting', reason: 'x', bindingsChecked: false })
    expect(w.text()).toContain('Domain (unchecked)')
    expect(w.text()).toContain('Sender (unchecked)')
    w.unmount()
  })

  it('marks only the tag for a held latest copy that passed', () => {
    const w = view(call(), { state: 'waiting', reason: 'x', bindingsChecked: true, latestChecked: true })
    const text = w.text()
    expect(text).toContain('read at latest (unchecked)')
    expect(text).not.toContain('SUCCESS (unchecked)')
    expect(text).not.toContain('Gas used (unchecked)')
    expect(text).not.toContain('Events (unchecked)')
    w.unmount()
  })
})

describe('ReceiptView deploy or upgrade', () => {
  it('names both hashes and marks the item unchecked until the receipt is verified', () => {
    const bound = view(finalize(), { state: 'bound' })
    expect(bound.text()).toContain('Deploy or upgrade (unchecked)')
    expect(bound.text()).toContain('code_hash (deploy) or previous CodeHash (upgrade)')
    expect(bound.text()).toContain('CodeHash')
    bound.unmount()
    const verified = view(finalize(), { state: 'verified' })
    expect(verified.text()).toContain('Deploy or upgrade')
    expect(verified.text()).not.toContain('Deploy or upgrade (unchecked)')
    verified.unmount()
  })
})

describe('ReceiptView badge', () => {
  const stateOf = (proof: ReceiptCheck) =>
    view(call(), proof).find('[data-slot="verification-badge"]').attributes('data-state')

  it('shows Verified only for a verified receipt', () => {
    expect(stateOf({ state: 'verified' })).toBe('verified')
  })

  it('shows Pending for a bound or waiting receipt', () => {
    expect(stateOf({ state: 'bound' })).toBe('pending')
    expect(stateOf({ state: 'waiting', reason: 'x', bindingsChecked: true })).toBe('pending')
  })

  it('shows Inconsistent for a failed receipt', () => {
    expect(stateOf({ state: 'failed', reason: 'x' })).toBe('inconsistent')
  })
})
