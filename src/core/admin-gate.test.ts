import { describe, expect, it } from 'vitest'
import { isAdminAddress } from './admin-gate'

const ADMIN = 'z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d'

describe('isAdminAddress', () => {
  it('accepts exactly the administrator', () => {
    expect(isAdminAddress(ADMIN, ADMIN)).toBe(true)
  })

  it('refuses another account', () => {
    expect(isAdminAddress('z1qqvwzz2xq7q5gwk6uhcddgrpxlfcyzc8rsu82s', ADMIN)).toBe(false)
  })

  it('refuses every account when the administrator is unknown', () => {
    expect(isAdminAddress(ADMIN, null)).toBe(false)
    expect(isAdminAddress(ADMIN, '')).toBe(false)
    expect(isAdminAddress(null, null)).toBe(false)
    expect(isAdminAddress(undefined, null)).toBe(false)
    expect(isAdminAddress('', '')).toBe(false)
  })

  it('refuses no account and an account that differs in case or padding', () => {
    expect(isAdminAddress(null, ADMIN)).toBe(false)
    expect(isAdminAddress(undefined, ADMIN)).toBe(false)
    expect(isAdminAddress(ADMIN.toUpperCase(), ADMIN)).toBe(false)
    expect(isAdminAddress(` ${ADMIN} `, ADMIN)).toBe(false)
    expect(isAdminAddress(ADMIN, ` ${ADMIN} `)).toBe(false)
  })
})
