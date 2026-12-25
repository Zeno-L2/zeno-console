import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import TimeChallengeTable from './TimeChallengeTable.vue'

describe('TimeChallengeTable', () => {
  it('lets the method and countdown cells wrap long values', () => {
    const challenges = [{ methodName: 'SetPeripheryConfig'.repeat(8), paramsHash: 'ab', challengeStartHeight: 1, dueHeight: 50, expiresAtHeight: 2000, isExpired: false }]
    const w = mount(TimeChallengeTable, { props: { challenges: challenges as never, frontierHeight: 10 } })
    const cells = w.findAll('tbody td')
    for (const cell of [cells[0], cells[4]]) {
      expect(cell.classes()).toContain('whitespace-normal')
      expect(cell.classes()).not.toContain('whitespace-nowrap')
    }
  })

  const row = (frontierHeight: number, over: Record<string, unknown> = {}) => {
    const c = { methodName: 'SetDomainConfig/3', paramsHash: 'ab', challengeStartHeight: 1, dueHeight: 50, expiresAtHeight: 100, isExpired: false, ...over }
    const w = mount(TimeChallengeTable, { props: { challenges: [c] as never, frontierHeight } })
    return w.findAll('tbody td').map((cell) => cell.text())
  }

  it('shows the last valid height and what remains', () => {
    expect(row(10)[3]).toBe('100')
    expect(row(10)[4]).toBe('40 momentums, about 7 min')
    expect(row(10, { dueHeight: 8650, expiresAtHeight: 17291 })[4]).toBe('8640 momentums, about 24 hours')
    expect(row(60)[4]).toBe('Ready to apply before height 100')
    expect(row(99)[4]).toBe('Ready to apply before height 100')
  })

  it('reads Lapsed at or past the expiry height, or when the node marks it expired', () => {
    expect(row(100)[4]).toBe('Lapsed')
    expect(row(500)[4]).toBe('Lapsed')
    expect(row(60, { isExpired: true })[4]).toBe('Lapsed')
  })
})
