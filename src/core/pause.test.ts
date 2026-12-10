import { describe, expect, it } from 'vitest'
import { domainPhase, inForce, phaseOf } from './pause'

describe('pause phases', () => {
  describe('inForce', () => {
    it('needs the flag and a frontier below the end', () => {
      expect(inForce(true, 500, 100)).toBe(true)
      expect(inForce(true, 100, 100)).toBe(false)
      expect(inForce(true, 90, 100)).toBe(false)
      expect(inForce(false, 500, 100)).toBe(false)
    })
  })

  describe('phaseOf at frontier 100 with cooldown 60', () => {
    const at = (paused: boolean, end: number, cooldown: number | null = 60) => phaseOf(paused, end, 100, cooldown)

    it('is paused until the end while in force', () => {
      expect(at(true, 500)).toEqual({ kind: 'paused', until: 500 })
    })

    it('is a cooldown from the end until the end plus the cooldown', () => {
      expect(at(true, 90)).toEqual({ kind: 'cooldown', until: 150 })
      expect(at(false, 80)).toEqual({ kind: 'cooldown', until: 140 })
    })

    it('is active once the cooldown has passed and when no pause was ever set', () => {
      expect(at(false, 30)).toEqual({ kind: 'active' })
      expect(at(false, 0)).toEqual({ kind: 'active' })
      expect(at(true, 0)).toEqual({ kind: 'active' })
    })

    it('is a cooldown for one momentum less than the cooldown, and active at the last momentum', () => {
      expect(at(false, 41)).toEqual({ kind: 'cooldown', until: 101 })
      expect(at(false, 40)).toEqual({ kind: 'active' })
    })

    it('says the pause ended when the network cooldown is unknown', () => {
      expect(at(false, 80, null)).toEqual({ kind: 'ended', at: 80 })
    })
  })

  describe('domainPhase', () => {
    const paused = (until: number) => ({ kind: 'paused', until }) as const
    const cooldown = (until: number) => ({ kind: 'cooldown', until }) as const
    const active = { kind: 'active' } as const

    it('is paused when either scope is, until the later end', () => {
      expect(domainPhase(paused(500), active)).toEqual(paused(500))
      expect(domainPhase(active, paused(500))).toEqual(paused(500))
      expect(domainPhase(paused(500), paused(700))).toEqual(paused(700))
      expect(domainPhase(cooldown(140), paused(500))).toEqual(paused(500))
    })

    it('is a cooldown when either scope is and neither is paused, until the later end', () => {
      expect(domainPhase(cooldown(140), active)).toEqual(cooldown(140))
      expect(domainPhase(cooldown(140), cooldown(160))).toEqual(cooldown(160))
    })

    it('is its own phase otherwise', () => {
      expect(domainPhase(active, active)).toEqual(active)
      expect(domainPhase(active, { kind: 'ended', at: 80 })).toEqual({ kind: 'ended', at: 80 })
    })
  })
})
