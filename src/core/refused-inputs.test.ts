import { describe, expect, it } from 'vitest'
import { settlement } from 'znn-typescript-sdk'
import { refusedInputs } from './refused-inputs'

const { ACTIVE, PAUSED } = settlement.DomainStatus
const none = { submitPaused: false, submitEndHeight: 0, relayPaused: false, relayEndHeight: 0 }
const submit = (end: number) => ({ ...none, submitPaused: true, submitEndHeight: end })

describe('refusedInputs of domain 3 at frontier 100', () => {
  const read = (global: typeof none | null, own: typeof none, status: number = ACTIVE, domainId = 3) =>
    refusedInputs(3, { global, domains: [{ domainId: 1, status: PAUSED, ...submit(900) }, { domainId, status, ...own }] } as never, 100)

  it.each([
    ['nothing is paused', none, none, ACTIVE, null],
    ['its own submit pause is in force', none, submit(500), ACTIVE, { kind: 'all', until: 500 }],
    ['the submit pause of every domain is in force', submit(400), none, ACTIVE, { kind: 'all', until: 400 }],
    ['both are, until the later end', submit(400), submit(500), ACTIVE, { kind: 'all', until: 500 }],
    ['a submit pause is past its end', submit(100), submit(90), ACTIVE, null],
    ['only relaying is paused', { ...none, relayPaused: true, relayEndHeight: 500 }, none, ACTIVE, null],
    ['its status is paused', none, none, PAUSED, { kind: 'value' }],
    ['a submit pause is in force on top of the status', none, submit(500), PAUSED, { kind: 'all', until: 500 }],
    ['no pause was ever set', null, none, ACTIVE, null],
  ])('when %s', (_name, global, own, status, expected) => {
    expect(read(global, own, status)).toEqual(expected)
  })

  it('says nothing of a domain the node does not list', () => {
    expect(read(null, none, PAUSED, 4)).toBeNull()
  })
})
