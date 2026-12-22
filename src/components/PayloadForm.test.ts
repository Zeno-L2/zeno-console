import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { Address, TooltipProvider } from 'nom-ui-vue'
import PayloadForm from './PayloadForm.vue'

const ADDRESS = 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth'
const CALLER = 'b0ebd11e758ddc06bc598e4d693943a807f9e9838b2840946e2c4c2f6ace00fa'
const ZNN = 'zts1znnxxxxxxxxxxxxx9z4ulx'
const params = [
  { name: 'account', type: 'hash' },
  { name: 'asset', type: 'bytes32' },
  { name: 'count', type: 'u64' },
  { name: 'tag', type: 'bytes16' },
]

function render(modelValue: string[], fields: { name: string; type: string }[] = params, showErrors = false) {
  return mount({
    render: () => h(TooltipProvider, null, () => h(PayloadForm, { params: fields, modelValue, showErrors } as never)),
  })
}

describe('PayloadForm problems', () => {
  const params = [
    { name: 'tag', type: 'bytes4' },
    { name: 'open', type: 'bool' },
    { name: 'title', type: 'string' },
  ]
  /** The problem under each field, null where none shows. */
  const problems = (w: ReturnType<typeof render>) =>
    w.findAll('[data-slot="field"]').map((f) => {
      const shown = f.find('[data-slot="field-error"]')
      expect(f.find('input').attributes('aria-invalid')).toBe(shown.exists() ? 'true' : undefined)
      return shown.exists() ? shown.text() : null
    })

  it('names the problem of a field that holds text, and of no empty one', () => {
    expect(problems(render(['food', '', ''], params))).toEqual(['Enter bytes as hex.', null, null])
    expect(problems(render(['666f6f', 'yes', 'x'], params))).toEqual(['Enter 4 bytes (8 hex digits).', 'Enter true or false.', null])
    expect(problems(render(['666f6f64', 'true', ''], params))).toEqual([null, null, null])
  })

  it('names the problem of every field when the form asks to validate', () => {
    expect(problems(render(['', ' ', ''], params, true))).toEqual(['Enter 4 bytes (8 hex digits).', 'Enter true or false.', null])
  })
})

describe('PayloadForm 32-byte fields', () => {
  it('shows a hint under an empty 32-byte field only', () => {
    const w = render(['', '', '', ''])
    const hints = w.findAll('[data-slot="key-hint"]')
    expect(hints).toHaveLength(2)
    expect(hints[0].text()).toContain('z1 address')
    expect(hints[0].text()).toContain('zts1 token standard')
  })

  it('shows what an address and a token standard resolved to', () => {
    const w = render([ADDRESS, ZNN, '', ''])
    const lines = w.findAll('[data-slot="resolved"]')
    expect(lines).toHaveLength(2)
    expect(lines[0].text()).toContain('Resolved: caller of')
    expect(lines[0].findAllComponents(Address).map((a: { props: (k: string) => unknown }) => String(a.props('address')))).toEqual([ADDRESS, CALLER])
    expect(lines[1].text()).toContain('Resolved: asset id of')
    expect(w.find('[data-slot="key-hint"]').exists()).toBe(false)
  })

  it('shows no resolved line for plain hex', () => {
    const w = render([CALLER, '', '', ''])
    expect(w.findAll('[data-slot="resolved"]')).toHaveLength(0)
  })

  it('offers ZNN and QSR on the asset field and fills the token standard', async () => {
    const w = render(['', '', '', ''])
    const shortcuts = w.findAll('[data-slot="asset-shortcuts"]')
    expect(shortcuts).toHaveLength(1)
    const buttons = shortcuts[0].findAll('button')
    expect(buttons.map((b) => b.text())).toEqual(['ZNN', 'QSR'])
    await buttons[0].trigger('click')
    const form = w.findComponent(PayloadForm)
    expect(form.emitted('update:modelValue')?.[0]).toEqual([['', ZNN, '', '']])
    await buttons[1].trigger('click')
    expect(form.emitted('update:modelValue')?.[1]).toEqual([['', 'zts1qsrxxxxxxxxxxxxxmrhjll', '', '']])
  })
})

describe('PayloadForm assetId fields', () => {
  const assetParams = [
    { name: 'token', type: 'assetId' },
    { name: 'note', type: 'bytes32' },
  ]

  it('offers ZNN and QSR on every assetId field, whatever its name', async () => {
    const w = render(['', ''], assetParams)
    const shortcuts = w.findAll('[data-slot="asset-shortcuts"]')
    expect(shortcuts).toHaveLength(1)
    const buttons = shortcuts[0].findAll('button')
    expect(buttons.map((b) => b.text())).toEqual(['ZNN', 'QSR'])
    await buttons[0].trigger('click')
    expect(w.findComponent(PayloadForm).emitted('update:modelValue')?.[0]).toEqual([[ZNN, '']])
  })

  it('hints at hex or a zts1 token standard under an empty assetId field', () => {
    const w = render(['', ''], assetParams)
    const hints = w.findAll('[data-slot="key-hint"]')
    expect(hints).toHaveLength(2)
    expect(hints[0].text()).toBe('An asset id as hex, or a zts1 token standard.')
    expect(hints[1].text()).toContain('z1 address')
  })

  const ZNN_ASSET = '0000000000000000000000000000000000000000000014e66318c6318c6318c6'

  it('shows the full token standard and the full asset id a zts1 entry signs', () => {
    const line = render([ZNN, ''], assetParams).find('[data-slot="resolved"]')
    expect(line.text()).toContain(ZNN)
    expect(line.text()).toContain(ZNN_ASSET)
  })

  it('shows the token standard behind a canonical hex asset id, in full', () => {
    const line = render([`0x${ZNN_ASSET}`, ''], assetParams).find('[data-slot="resolved"]')
    expect(line.exists()).toBe(true)
    expect(line.text()).toContain(ZNN)
    expect(line.text()).toContain(ZNN_ASSET)
  })

  it('shows no resolved token for a non-canonical hex asset id', () => {
    const w = render(['11'.repeat(32), ''], assetParams)
    expect(w.findAll('[data-slot="resolved"]')).toHaveLength(0)
  })

  it('shows the asset id a token standard resolved to, and never a caller', () => {
    const asset = render([ZNN, ''], assetParams)
    const lines = asset.findAll('[data-slot="resolved"]')
    expect(lines).toHaveLength(1)
    expect(lines[0].text()).toContain('Resolved: asset id of')
    const address = render([ADDRESS, ''], assetParams)
    expect(address.findAll('[data-slot="resolved"]')).toHaveLength(0)
    expect(address.text()).not.toContain('caller')
  })
})
