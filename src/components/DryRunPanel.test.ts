import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { ZNN_ZTS, settlement } from 'znn-typescript-sdk'
import { parseInterface } from 'zeno-client'
import { ref } from 'vue'
import { useSettings } from '@/core'
import { useDryRun } from '@/core/composables/useDryRun'
import { serveCommand } from '@/core/local-runner'
import DryRunPanel from './DryRunPanel.vue'

const fixture = (name: string) => readFileSync(join(__dirname, '../../test/fixtures', name))
const vault = () => parseInterface(JSON.parse(fixture('vault.interface.json').toString('utf8')))
const MODULE = Uint8Array.from(fixture('vault.wasm'))
const ZNN_ASSET = settlement.assetIdFromZts(ZNN_ZTS).toString()
const CONTRACT = 'ab'.repeat(32)

// SHA3-256 of the event name and canonical encodings, computed independently of zeno-client.
const DEPOSITED_TOPIC = 'c051ad8548248b8eb443710f48ac39cd1fa8bc890227edc63abb664fe1ddb6f9'
const DEPOSITED_1000_DATA = '00000000000000000000000000000000000000000000000000000000000003e8'

const receipt = (over: Record<string, unknown> = {}) => ({
  status: 'SUCCESS',
  gasUsed: 100,
  abortCode: 0,
  contractId: CONTRACT,
  codeHash: '22'.repeat(32),
  returnData: '',
  events: [],
  outbox: [],
  stateDiff: [],
  claimedDeposit: '0',
  ...over,
})
const ok = (r: unknown, extra: Record<string, unknown> = {}) => ({ ok: true, receipt: r, ...extra })

function render(props: Record<string, unknown> = {}) {
  const wrapper = mount({
    render: () =>
      h(TooltipProvider, null, () =>
        h(DryRunPanel, { moduleBytes: MODULE, iface: vault(), ...props } as never)
      ),
  })
  return wrapper
}

const click = async (w: ReturnType<typeof mount>, label: string) => {
  const button = w.findAll('button').find((b) => b.text() === label)
  if (!button) throw new Error(`no ${label} button`)
  await button.trigger('click')
  await flushPromises()
}

describe('DryRunPanel', () => {
  beforeEach(async () => {
    await useSettings().reset()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows the start command when the runner does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch')))
    )
    const w = render()
    await click(w, 'Run')
    expect(w.text()).toContain('zeno-exec is not answering')
    expect(w.find('pre').text()).toBe(serveCommand(window.location.origin, useSettings().settings.value.localRunnerUrl))
  })

  describe('the session token', () => {
    const fetchRecording = (answer: () => Response | Promise<Response>) => {
      const fn = vi.fn(async () => answer())
      vi.stubGlobal('fetch', fn)
      return fn
    }
    const authOf = (fn: ReturnType<typeof fetchRecording>) =>
      fn.mock.calls.map((c) => ((c as unknown as [string, RequestInit])[1].headers as Record<string, string>).Authorization)

    it('sends the typed token and keeps it across a remount without storing it', async () => {
      const fn = fetchRecording(() => new Response('unauthorized', { status: 401 }))
      const w = render()
      await w.find('#dry-run-token').setValue('t0k')
      await click(w, 'Run')
      expect(authOf(fn)).toEqual(['Bearer t0k'])
      w.unmount()
      const again = render()
      expect((again.find('#dry-run-token').element as HTMLInputElement).value).toBe('t0k')
      for (const store of [localStorage, sessionStorage]) {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i) as string
          expect(`${key}=${store.getItem(key)}`).not.toContain('t0k')
        }
      }
      again.unmount()
      useDryRun(ref(null), ref(null)).token.value = ''
    })

    it('holds the token in a password field the browser does not remember', () => {
      const input = render().find('#dry-run-token')
      expect(input.attributes('type')).toBe('password')
      expect(input.attributes('autocomplete')).toBe('off')
    })

    it('shows the token alert and no unreachable alert for a 401', async () => {
      fetchRecording(() => new Response('unauthorized', { status: 401 }))
      const w = render()
      await click(w, 'Run')
      expect(w.find('[data-slot="token-refused"]').text()).toContain('zeno-exec refused the session token')
      expect(w.text()).not.toContain('zeno-exec is not answering')
    })
  })

  it('adds --listen to the start command for a runner URL on another local port', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch')))
    )
    await useSettings().update({ localRunnerUrl: 'http://127.0.0.1:9000' })
    const w = render()
    await click(w, 'Run')
    expect(w.find('pre').text()).toContain('--listen 127.0.0.1:9000')
  })

  it('shows the allow-origin flag when the console runs on a LAN origin', async () => {
    const happy = (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM
    const original = window.location.href
    happy.setURL('http://192.168.1.5:5173/deploy')
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Promise.reject(new TypeError('Failed to fetch')))
      )
      const w = render()
      await click(w, 'Run')
      expect(w.find('pre').text()).toBe('zeno-exec serve --allow-origin http://192.168.1.5:5173')
    } finally {
      happy.setURL(original)
    }
  })

  it('shows a step problem only after the first run attempt', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    const w = render()
    await click(w, 'Add deposit')
    expect(w.text()).not.toContain('Enter the deposit in base units')
    await click(w, 'Run')
    expect(w.text()).toContain('Enter the deposit in base units')
  })

  it('runs the steps with the plasma limit that is typed, and says what is wrong with one', async () => {
    const posts: { commands: { plasmaLimit?: number }[] }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/v1/version')) return Response.json({ version: '1.0.0', revision: 'abcdef0123456789', modified: false })
        posts.push(JSON.parse(init?.body as string))
        const deploy = ok(receipt(), { contractId: CONTRACT })
        const spent = ok(receipt({ status: 'OUT_OF_GAS', gasUsed: 20_000_000 }))
        return Response.json({ results: posts.length === 1 ? [deploy] : [deploy, ok(receipt()), spent] })
      })
    )
    const w = render({ iface: null })
    expect(w.find('label[for="dry-run-plasma"]').text()).toBe('Plasma limit (L2 gas)')
    expect(w.text()).toContain('One run has 200,000,000 in all')
    const limit = w.find('#dry-run-plasma')
    expect((limit.element as HTMLInputElement).value).toBe('10000000')
    await click(w, 'Add call')
    await limit.setValue('200000000')
    expect(w.text()).toContain('The plasma limit is above MaxInputGas 100000000.')
    await limit.setValue('20000000')
    expect(w.text()).not.toContain('MaxInputGas')
    await click(w, 'Run')
    await vi.waitFor(() => expect(w.findAll('[data-slot="dry-run-row"]')).toHaveLength(3))
    expect(posts[1].commands[2].plasmaLimit).toBe(20_000_000)
    expect(w.findAll('[data-slot="dry-run-row"]')[2].text()).toContain('with a higher plasma limit')
  })

  it('gives each call step its own argument ids', async () => {
    const w = render()
    await click(w, 'Add call')
    await click(w, 'Add call')
    const ids = w.findAll('[id$="-arg-asset"]').map((e) => e.attributes('id'))
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
  })

  it('offers the withdraw arguments for a call and the asset id for a deposit', async () => {
    const w = render()
    await click(w, 'Add call')
    expect(w.text()).toContain('withdraw')
    expect(w.text()).toContain('l1_recipient')
    await click(w, 'Add deposit')
    expect(w.text()).toContain(ZNN_ASSET)
  })

  it('shows each row of a successful run with its status and the decoded event', async () => {
    const deposited = {
      contractId: CONTRACT,
      inputIndex: 2,
      eventIndex: 0,
      topics: [DEPOSITED_TOPIC, 'aa'.repeat(32), 'bb'.repeat(32)],
      data: DEPOSITED_1000_DATA,
    }
    const deploy = ok(receipt(), { contractId: CONTRACT })
    const answers = [[deploy], [deploy, ok(receipt()), ok(receipt({ events: [deposited] }))]]
    let posts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/v1/version')
          ? new Response(
              JSON.stringify({ version: '1.0.0', revision: 'abcdef0123456789', modified: false })
            )
          : new Response(JSON.stringify({ results: answers[posts++] }))
      )
    )
    const w = render()
    await click(w, 'Add deposit')
    await w.find('#step-1-amount').setValue('1000')
    await click(w, 'Run')
    await vi.waitFor(() => expect(w.text()).toContain('Deposited'))
    expect(w.text()).toContain('Deploy')
    expect(w.text()).toContain('Buy 65536 bytes of storage')
    expect(w.text()).toContain('Deposit')
    expect(w.text()).toContain('SUCCESS')
    expect(w.text()).toContain('zeno-exec 1.0.0 (abcdef012345)')
  })

  it('lists what a step would pay out, and apart from it the deposit that comes back', async () => {
    const to = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
    const message = { outboxId: null, sourceContract: CONTRACT, inputIndex: 3, outboxIndex: 0, targetContract: null, payload: '', kind: 'L1_WITHDRAWAL', recipient: to }
    const refund = { ...message, sourceContract: '00'.repeat(32), recipient: 'z1qqqszqgpqyqszqgpqyqszqgpqyqszqgpd6w0ct' }
    const other = '00'.repeat(22) + '00112233445566778899'
    const deploy = ok(receipt(), { contractId: CONTRACT })
    const answers = [
      [deploy],
      [
        deploy,
        ok(receipt()),
        ok(
          receipt({
            outbox: [
              { ...message, assetId: ZNN_ASSET, amount: '250000000' },
              { ...message, kind: 'L1_BURN', recipient: null, assetId: ZNN_ASSET, amount: '7' },
              { ...message, kind: 'L2_DELIVERY', recipient: null, assetId: null, amount: null },
              { ...message, assetId: other, amount: '1500000' },
              { ...refund, assetId: ZNN_ASSET, amount: '100000000' },
            ],
          })
        ),
        ok(receipt({ status: 'REVERT', abortCode: 2, outbox: [{ ...refund, assetId: other, amount: '300' }] })),
      ],
    ]
    let posts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(url.endsWith('/v1/version') ? { version: '1.0.0', revision: 'abcdef0123456789', modified: false } : { results: answers[posts++] })
      )
    )
    const w = render({ iface: null })
    await click(w, 'Add call')
    await click(w, 'Add call')
    await click(w, 'Run')
    await vi.waitFor(() => expect(w.findAll('[data-slot="dry-run-row"]')).toHaveLength(4))
    const lists = (slot: string) => w.findAll('[data-slot="dry-run-row"]').map((r) => r.findAll(`[data-slot="${slot}"] p`).map((p) => p.text()))
    const paid = lists('dry-run-withdrawals')
    expect(paid.map((l) => l.length)).toEqual([0, 0, 3, 0])
    expect(paid[2][0]).toBe('Withdrawals to L1')
    expect(paid[2][1]).toMatch(/^2\.5\s*ZNN\s*to z1qxem/)
    expect(paid[2][2]).toMatch(/^1500000 base units of\s*zts1.*to z1qxem/)
    const returned = lists('dry-run-refunds')
    expect(returned.map((l) => l.length)).toEqual([0, 0, 2, 2])
    expect(returned[2][0]).toBe('Deposit returned to the sender')
    expect(returned[2][1]).toMatch(/^1\s*ZNN$/)
    expect(returned[3][1]).toMatch(/^300 base units of\s*zts1/)
  })
})
