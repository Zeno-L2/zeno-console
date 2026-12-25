import { describe, expect, it } from 'vitest'
import { waitText } from './wait-text'

describe('waitText', () => {
  it.each([
    [6, '6 momentums, about 1 min'],
    [40, '40 momentums, about 7 min'],
    [714, '714 momentums, about 119 min'],
    [720, '720 momentums, about 2 hours'],
    [8640, '8640 momentums, about 24 hours'],
    [17280, '17280 momentums, about 48 hours'],
    [25560, '25560 momentums, about 71 hours'],
    [25919, '25919 momentums, about 3 days'],
    [29880, '29880 momentums, about 3.5 days'],
    [60480, '60480 momentums, about 7 days'],
  ])('%i', (momentums, text) => {
    expect(waitText(momentums)).toBe(text)
  })
})
