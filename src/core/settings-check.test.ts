import { describe, expect, it } from 'vitest'
import { isDomainId, isGatewayUrl, isNodeUrl, isRunnerUrl } from './settings-check'

describe('isNodeUrl', () => {
  it.each(['ws://localhost:35998', 'wss://node.example:35998'])('accepts %s', (url) => {
    expect(isNodeUrl(url)).toBe(true)
  })

  it.each(['http://node.example:35997', 'javascript:alert(1)', '', 'node.example', 42, null, undefined, {}])(
    'refuses %j',
    (value) => {
      expect(isNodeUrl(value)).toBe(false)
    }
  )
})

describe('isGatewayUrl', () => {
  it.each(['http://127.0.0.1:35999', 'https://gw.example', 'ws://gw.example', 'wss://gw.example'])('accepts %s', (url) => {
    expect(isGatewayUrl(url)).toBe(true)
  })

  it.each(['ftp://gw.example', 'file:///etc/hosts', 'javascript:alert(1)', 'data:text/plain,x', '', 'gw.example', 7, null])('refuses %j', (value) => {
    expect(isGatewayUrl(value)).toBe(false)
  })
})

describe('isRunnerUrl', () => {
  it.each(['http://127.0.0.1:8547', 'http://localhost:8547', 'http://[::1]:8547', 'http://127.0.0.1'])('accepts %s', (url) => {
    expect(isRunnerUrl(url)).toBe(true)
  })

  it.each([
    'https://127.0.0.1:8547',
    'http://127.0.0.2:8547',
    'http://runner.example:8547',
    'http://u:p@127.0.0.1:8547',
    'http://user@127.0.0.1:8547',
    'http://:secret@127.0.0.1:8547',
    'ws://127.0.0.1:8547',
    '',
    9,
    null,
  ])('refuses %j', (value) => {
    expect(isRunnerUrl(value)).toBe(false)
  })
})

describe('isDomainId', () => {
  it.each([0, 1, 4294967295])('accepts %d', (value) => {
    expect(isDomainId(value)).toBe(true)
  })

  it.each([-1, 1.5, 4294967296, NaN, '1', null, undefined])('refuses %j', (value) => {
    expect(isDomainId(value)).toBe(false)
  })
})
