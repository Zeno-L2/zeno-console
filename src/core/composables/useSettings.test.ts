import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_LOCAL_RUNNER_URL, STORAGE_KEY_SETTINGS } from '../../config'
import { DEFAULT_SETTINGS, useSettings } from './useSettings'

describe('useSettings', () => {
  beforeEach(async () => {
    localStorage.clear()
    await useSettings().reset()
  })

  it('loads the defaults when nothing is stored', async () => {
    const s = useSettings()
    await s.load()
    expect(s.settings.value).toEqual(DEFAULT_SETTINGS)
    expect(DEFAULT_SETTINGS).not.toHaveProperty('adminAddress')
    expect(s.isLoaded.value).toBe(true)
  })

  it('persists an update and merges it with the current settings', async () => {
    const s = useSettings()
    await s.update({ gatewayUrl: 'https://gw.example', domainId: 4 })
    expect(s.settings.value).toEqual({ ...DEFAULT_SETTINGS, gatewayUrl: 'https://gw.example', domainId: 4 })
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY_SETTINGS) ?? '{}').domainId).toBe(4)
  })

  it('reads stored settings and fills in fields added later', async () => {
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify({ gatewayUrl: 'https://stored.example' }))
    const s = useSettings()
    await s.load()
    expect(s.settings.value.gatewayUrl).toBe('https://stored.example')
    expect(s.settings.value.domainId).toBe(DEFAULT_SETTINGS.domainId)
    expect(s.settings.value.localRunnerUrl).toBe(DEFAULT_LOCAL_RUNNER_URL)
  })

  it('replaces each stored value that fails its check with the default and drops other keys', async () => {
    localStorage.setItem(
      STORAGE_KEY_SETTINGS,
      JSON.stringify({ gatewayUrl: 42, domainId: -1, localRunnerUrl: 'http://evil.example', extra: 1 })
    )
    const s = useSettings()
    await s.load()
    expect(s.settings.value).toEqual(DEFAULT_SETTINGS)
    expect(s.settings.value).not.toHaveProperty('extra')
  })

  it.each(['"x"', 'null', '[1]'])('takes the defaults for a stored %s', async (raw) => {
    localStorage.setItem(STORAGE_KEY_SETTINGS, raw)
    const s = useSettings()
    await s.load()
    expect(s.settings.value).toEqual(DEFAULT_SETTINGS)
  })

  it('keeps valid stored values', async () => {
    const stored = { gatewayUrl: 'wss://gw.example', domainId: 7, localRunnerUrl: 'http://[::1]:9000' }
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(stored))
    const s = useSettings()
    await s.load()
    expect(s.settings.value).toEqual(stored)
  })

  it('restores the defaults and clears the stored value', async () => {
    const s = useSettings()
    await s.update({ domainId: 9 })
    await s.reset()
    expect(s.settings.value).toEqual(DEFAULT_SETTINGS)
    expect(localStorage.getItem(STORAGE_KEY_SETTINGS)).toBeNull()
  })
})
