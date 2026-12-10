import { beforeEach, describe, expect, it } from 'vitest'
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
