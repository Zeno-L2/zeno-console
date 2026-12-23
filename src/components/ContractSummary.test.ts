import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { Progress } from 'nom-ui-vue'
import ContractSummary from './ContractSummary.vue'

const view = (quota: { used: bigint; purchased: bigint } | null) =>
  ({
    batchId: 4n,
    check: { proofs: 1, rootChecked: true, pathsChecked: true },
    result: { codeHash: 'aa', sourceCodeHash: 'bb', upgradePolicy: 'IMMUTABLE', owner: null, nativeAddress: null, quota },
  }) as never

describe('ContractSummary', () => {
  it('shows hashes, policy, batch, tag and quota', () => {
    const w = mount(ContractSummary, { props: { view: view({ used: 5n, purchased: 10n }), answeredTag: 'latest' } })
    const text = w.text()
    expect(text).toContain('IMMUTABLE')
    expect(text).toContain('Batch 4')
    expect(text).toContain('latest')
    expect(text).toContain('5 / 10 bytes')
    expect(text).toContain('None')
  })

  it('shows a quota of 2^64 - 1 bytes in full and the used share as a percentage', () => {
    const max = 2n ** 64n - 1n
    const full = mount(ContractSummary, { props: { view: view({ used: max, purchased: max }), answeredTag: 'latest' } })
    expect(full.text()).toContain('18446744073709551615 / 18446744073709551615 bytes')
    expect(full.findComponent(Progress).props('modelValue')).toBe(100)
    const third = mount(ContractSummary, { props: { view: view({ used: 1n, purchased: 3n }), answeredTag: 'latest' } })
    expect(third.findComponent(Progress).props('modelValue')).toBe(33.33)
  })

  it.each([
    ['none is bought', 0n, 0n, 'latest', true],
    ['all of it is used', 10n, 10n, 'pending', true],
    ['some is left', 9n, 10n, 'latest', false],
    ['none was bought at the last final batch', 0n, 0n, 'finalized', false],
  ] as const)('says what a contract without storage cannot do when %s: %s of %s bytes at %s', (_name, used, purchased, answeredTag, said) => {
    const w = mount(ContractSummary, { props: { view: view({ used, purchased }), answeredTag } })
    const note = w.find('[data-slot="no-storage-left"]')
    expect(note.exists()).toBe(said)
    // The Manage tab shows only while a wallet is connected.
    if (said) expect(note.text().replace(/\s+/g, ' ')).toMatch(/until more storage is bought\. With a wallet connected, the Manage tab offers it\.$/)
  })

  it('omits the quota when the contract has none', () => {
    const w = mount(ContractSummary, { props: { view: view(null), answeredTag: 'pending' } })
    expect(w.text()).not.toContain('Storage quota')
  })

  it('renders no card body for a view with no result', () => {
    const empty = { batchId: 4n, check: { rootChecked: false }, result: null } as never
    const w = mount(ContractSummary, { props: { view: empty, answeredTag: 'latest' } })
    expect(w.text()).not.toContain('CodeHash')
  })
})
