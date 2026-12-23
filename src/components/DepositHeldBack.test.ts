import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { ContractInterface } from 'zeno-client'
import { describeSimulation } from '@/core'
import { iface, simulation } from '@/core/composables/call-test-helpers'
import DepositHeldBack from './DepositHeldBack.vue'

const render = (over: Parameters<typeof simulation>[0], withInterface: ContractInterface | null = null) => {
  const w = mount(DepositHeldBack, { props: { details: describeSimulation(simulation(over), withInterface), disabled: false } })
  return { w, text: w.text().replace(/\s+/g, ' ') }
}

describe('DepositHeldBack', () => {
  it('names the error of the contract, with what the interface says about it and its fields', () => {
    const { text } = render({ status: 'REVERT', abortCode: 1, returnData: '000000000000002a' }, iface)
    expect(text).toContain('The contract refuses it with Overflow. The limit is reached.')
    expect(text).toMatch(/limit\s*42/)
    expect(text).not.toContain('error below')
  })

  it.each([
    [-3, 'A contract built with the contract SDK gives this code when it takes no deposit without a call.'],
    [7, "The contract's interface file, which the Overview tab takes, says what the code means."],
  ])('gives the abort code %s and what to make of it without an interface', (abortCode, meaning) => {
    const { text } = render({ status: 'REVERT', abortCode, returnData: '' })
    expect(text).toContain(`The contract refuses it with the abort code ${abortCode}. ${meaning}`)
    expect(text).not.toContain('error below')
  })

  it('gives the abort code when the interface does not fit the error', () => {
    const { text } = render({ status: 'REVERT', abortCode: 1, returnData: '00' }, iface)
    expect(text).toContain('The contract refuses it with the abort code 1.')
  })

  it('explains every other status', () => {
    const { text } = render({ status: 'STORAGE_QUOTA_EXCEEDED' })
    expect(text).toContain('STORAGE_QUOTA_EXCEEDED: The contract had no storage left')
    // The runtime gives it to a deposit for what the contract does, not for who sends it.
    expect(render({ status: 'UNAUTHORIZED' }).text).toContain('UNAUTHORIZED: The contract tried to write state that only the runtime may write.')
  })

  it('offers the deposit all the same, but not during another send', async () => {
    const { w } = render({ status: 'OUT_OF_GAS' })
    await w.find('button').trigger('click')
    expect(w.emitted('anyway')).toHaveLength(1)
    await w.setProps({ disabled: true })
    expect(w.find('button').attributes('disabled')).toBeDefined()
  })
})
