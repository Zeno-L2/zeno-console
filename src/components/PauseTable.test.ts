import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import PauseTable from './PauseTable.vue'

const state = (submitPaused: boolean, submitEndHeight: number) => ({
  submitPaused,
  relayPaused: false,
  submitEndHeight,
  relayEndHeight: 0,
})

function cells(
  global: ReturnType<typeof state> | null,
  domains: (ReturnType<typeof state> & { domainId: number; status?: number })[],
  cooldown: number | null = 60
) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const w = mount(PauseTable, {
    props: { pause: { global, domains } as never, domainIds: [3], frontierHeight: 100, cooldown },
    global: { plugins: [router] },
  })
  expect(w.findAll('th').map((th) => th.text())).toEqual(['Scope', 'Inputs and batches', 'Relay'])
  const submit = (slot: string) => w.find(`[data-slot="${slot}"]`).findAll('td')[1].text()
  return { global: submit('pause-global'), domain: submit('pause-3') }
}

describe('PauseTable', () => {
  it('shows a scope in force, in cooldown, ended and active', () => {
    expect(cells(state(true, 500), []).global).toBe('Paused, ends at height 500')
    expect(cells(state(true, 90), []).global).toBe('Cooldown, ends at height 150')
    expect(cells(state(false, 80), []).global).toBe('Cooldown, ends at height 140')
    expect(cells(state(false, 30), []).global).toBe('Active')
    expect(cells(state(false, 0), []).global).toBe('Active')
    expect(cells(state(false, 80), [], null).global).toBe('Ended at height 80')
  })

  it('shows a domain with no pause of its own under the global phase', () => {
    expect(cells(state(true, 500), []).domain).toBe('Paused, ends at height 500')
    expect(cells(state(false, 80), []).domain).toBe('Cooldown, ends at height 140')
  })

  it.each([
    ['instead of Active', state(false, 0), 'Domain paused'],
    ['after a cooldown', state(false, 80), 'Cooldown, ends at height 140Domain paused'],
    ['not while a pause refuses every input anyway', state(true, 500), 'Paused, ends at height 500'],
  ])('says that the status of a domain is paused, %s', (_name, own, expected) => {
    expect(cells(null, [{ domainId: 3, status: 1, ...own }]).domain).toBe(expected)
    expect(cells(null, [{ domainId: 3, status: 0, ...own }]).domain).not.toContain('Domain paused')
  })

  it('keeps a domain pause in force while the global scope is in cooldown', () => {
    const own = { domainId: 3, ...state(true, 500) }
    expect(cells(state(false, 80), [own]).domain).toBe('Paused, ends at height 500')
  })
})
