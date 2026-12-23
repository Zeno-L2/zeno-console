import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_NODE_URL, STORAGE_KEY_SELECTED_NODE } from '../config'
import { ZenonService } from './zenon-service'

/** A service that opens no connection, holding the default node. */
const service = () => {
  const instance = Object.create(ZenonService.prototype) as { nodeUrl: string; applyPersistedConfig(): Promise<void> }
  instance.nodeUrl = DEFAULT_NODE_URL
  return instance
}

describe('ZenonService stored node', () => {
  beforeEach(() => localStorage.clear())

  it.each([42, '', 'javascript:alert(1)', 'http://node.example:35997'])('keeps the default node for a stored %j', async (stored) => {
    localStorage.setItem(STORAGE_KEY_SELECTED_NODE, JSON.stringify(stored))
    const s = service()
    await s.applyPersistedConfig()
    expect(s.nodeUrl).toBe(DEFAULT_NODE_URL)
  })

  it('adopts a stored ws or wss node', async () => {
    localStorage.setItem(STORAGE_KEY_SELECTED_NODE, JSON.stringify('wss://node.example:35998'))
    const s = service()
    await s.applyPersistedConfig()
    expect(s.nodeUrl).toBe('wss://node.example:35998')
  })
})

describe('ZenonService connection', () => {
  it('shares one attempt, and makes another after it failed', async () => {
    const connect = vi.fn().mockRejectedValueOnce(new Error('Timeout after 8 seconds')).mockResolvedValue(undefined)
    const s = Object.assign(service(), { zenon: { initialize: connect }, isInitialized: false, initializePromise: null }) as unknown as ZenonService
    const both = await Promise.allSettled([s.ensureInitialized(), s.ensureInitialized()])
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(connect).toHaveBeenCalledTimes(1)
    expect(s.isConnected()).toBe(false)

    await Promise.all([s.ensureInitialized(), s.ensureInitialized()])
    expect(connect).toHaveBeenCalledTimes(2)
    expect(s.isConnected()).toBe(true)
    await s.ensureInitialized()
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('keeps a newer attempt when an older one fails', async () => {
    const waiting: { resolve: () => void; reject: (reason: Error) => void }[] = []
    const connect = vi.fn(() => new Promise<void>((resolve, reject) => waiting.push({ resolve, reject })))
    const s = Object.assign(service(), { zenon: { initialize: connect, clearConnection: vi.fn() }, isInitialized: false, initializePromise: null }) as unknown as ZenonService
    const older = s.ensureInitialized()
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    s.disconnect()
    const newer = s.ensureInitialized()
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    waiting[0].reject(new Error('Connection stopped'))
    await expect(older).rejects.toThrow('Connection stopped')
    const third = s.ensureInitialized()
    waiting[1].resolve()
    await Promise.all([newer, third])
    expect(connect).toHaveBeenCalledTimes(2)
  })
})
