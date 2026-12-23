import { afterEach, describe, expect, it, vi } from 'vitest'
import { NotFoundError, TagUnavailableError, UnknownDomainError, UnsupportedProfileError } from 'zeno-client'
import { GatewayService } from '../gateway-service'
import type { Router } from 'vue-router'
import { gatewayService } from '../../../test/helpers'
import { useDomains } from './useDomains'
import { useSearch } from './useSearch'

const HASH = 'ab'.repeat(32)
const ADDRESS = `z1${'q'.repeat(38)}`

const notFound = () => new NotFoundError('not found', -32004)
const tagUnavailable = () => new TagUnavailableError('tag unavailable', -32005)

interface Probes {
  getReceipt?: () => Promise<unknown>
  contract?: () => Promise<unknown>
  getOutboxProof?: () => Promise<unknown>
}

/** A gateway whose three probes answer as given; an omitted probe answers NotFoundError. */
function serve(probes: Probes = {}) {
  const miss = async () => {
    throw notFound()
  }
  const contract = vi.fn(probes.contract ?? miss)
  const contracts = vi.fn(async () => ({ contract }))
  const client = {
    getReceipt: vi.fn(probes.getReceipt ?? miss),
    getOutboxProof: vi.fn(probes.getOutboxProof ?? miss),
    contracts,
  }
  vi.spyOn(gatewayService, 'client').mockResolvedValue(client as never)
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(gatewayService)
  return { ...client, contract }
}

function fakeRouter() {
  const push = vi.fn(async () => undefined)
  return { router: { push } as unknown as Router, push }
}

describe('useSearch', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const { defaultDomainId } = useDomains()

  it('routes an address without probing the gateway', async () => {
    const probes = serve()
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, ADDRESS)).toBe('found')
    expect(push).toHaveBeenCalledWith(`/address/${ADDRESS}`)
    expect(probes.getReceipt).not.toHaveBeenCalled()
  })

  it('routes a number to that batch of the default domain', async () => {
    serve()
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, ' 42 ')).toBe('found')
    expect(push).toHaveBeenCalledWith(`/batches/${defaultDomainId.value}/42`)
  })

  it('looks a number and an address up in the domain the user is in', async () => {
    serve()
    const { router, push } = fakeRouter()
    await useSearch().navigate(router, '42', 7)
    await useSearch().navigate(router, ADDRESS, 7)
    expect(push.mock.calls).toEqual([['/batches/7/42'], [`/address/${ADDRESS}?domain=7`]])
  })

  it("finds a contract in the user's domain first, then in the other domains after every other match", async () => {
    const { domains } = useDomains()
    domains.value = [1, 2, 7].map((domainId) => ({ domainId })) as never
    let home = 7
    const asked: unknown[] = []
    const probes = serve()
    probes.contracts.mockImplementation((async (domainId: number) => ({
      contract: async () => {
        asked.push(domainId)
        if (domainId !== home) throw notFound()
        return { result: { codeHash: 'cd'.repeat(32) } }
      },
    })) as never)
    probes.getOutboxProof.mockImplementation(async () => {
      asked.push('outbox')
      throw notFound()
    })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH, 7)).toBe('found')
    expect(asked).toEqual([7])
    expect(push).toHaveBeenLastCalledWith(`/contracts/7/${HASH}`)

    home = 2
    asked.length = 0
    expect(await useSearch().navigate(router, HASH, 7)).toBe('found')
    expect(asked).toEqual([7, 'outbox', 1, 2])
    expect(push).toHaveBeenLastCalledWith(`/contracts/2/${HASH}`)

    home = 0
    asked.length = 0
    expect(await useSearch().navigate(router, HASH, 7)).toBe('none')
    expect(asked).toEqual([7, 'outbox', 1, 2])
    domains.value = []
  })

  describe('with a domain whose contracts cannot be read', () => {
    const { domains } = useDomains()
    afterEach(() => {
      domains.value = []
    })

    /** Domains 1, 2 and 3. Reading a contract of `broken` fails, and `home` holds the one searched for. */
    function serveBroken(broken: number[], home: number, latest: unknown = { batchId: 4n }) {
      domains.value = [1, 2, 3].map((domainId) => ({ domainId })) as never
      const probes = serve()
      probes.contracts.mockImplementation((async (domainId: number) => ({
        contract: async () => {
          if (broken.includes(domainId)) throw new Error(`domain ${domainId} is inconsistent`)
          if (domainId !== home) throw notFound()
          return { result: { codeHash: 'cd'.repeat(32) } }
        },
      })) as never)
      const getHead = vi.fn(async () => ({ unverified: { latest } }))
      Object.assign(probes, { getHead })
      vi.spyOn(gatewayService, 'client').mockResolvedValue({ ...probes, getHead } as never)
      return getHead
    }

    it('still finds a contract of another domain, from there and from here', async () => {
      serveBroken([2], 3)
      for (const from of [1, 2]) {
        const { router, push } = fakeRouter()
        expect(await useSearch().navigate(router, HASH, from)).toBe('found')
        expect(push).toHaveBeenCalledWith(`/contracts/3/${HASH}`)
      }
    })

    it('says which could not be searched when nothing else matches', async () => {
      serveBroken([2], 0)
      await expect(useSearch().navigate(fakeRouter().router, HASH, 1)).rejects.toThrow(
        'No match, and domain 2 could not be searched: domain 2 is inconsistent'
      )
      serveBroken([1, 3], 0)
      await expect(useSearch().navigate(fakeRouter().router, HASH, 1)).rejects.toThrow('and domains 1, 3 could not be searched: domain 1')
      serveBroken([2], 0).mockRejectedValue(new Error('down'))
      await expect(useSearch().navigate(fakeRouter().router, HASH, 1)).rejects.toThrow('domain 2 could not be searched')
    })

    it('counts a domain without a batch as one without contracts', async () => {
      const getHead = serveBroken([2], 0, null)
      for (const from of [1, 2]) expect(await useSearch().navigate(fakeRouter().router, HASH, from)).toBe('none')
      expect(getHead.mock.calls).toEqual([[2], [2]])
    })
  })

  it('routes a send hash to the receipt page', async () => {
    serve({ getReceipt: async () => ({ sendHash: HASH }) })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('found')
    expect(push).toHaveBeenCalledWith(`/tx/${HASH}`)
  })

  it('lower-cases an upper-case 64-hex id before probing and routing', async () => {
    const probes = serve({ getReceipt: async () => ({ sendHash: HASH }) })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH.toUpperCase())).toBe('found')
    expect(probes.getReceipt).toHaveBeenCalledWith(HASH)
    expect(push).toHaveBeenCalledWith(`/tx/${HASH}`)
  })

  it('routes a contract id with a code hash to the contract page of the default domain', async () => {
    const probes = serve({ contract: async () => ({ result: { codeHash: 'cd'.repeat(32) } }) })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('found')
    expect(push).toHaveBeenCalledWith(`/contracts/${defaultDomainId.value}/${HASH}`)
    expect(probes.contract).toHaveBeenCalledWith(HASH)
  })

  it('routes a contract answer whose root was not checked, read from unverified', async () => {
    serve({
      contract: async () => ({
        unverified: { result: { codeHash: 'cd'.repeat(32) } },
        check: { proofs: 1, rootChecked: false, pathsChecked: true },
      }),
    })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('found')
    expect(push).toHaveBeenCalledWith(`/contracts/${defaultDomainId.value}/${HASH}`)
  })

  it('does not route a contract answer with a null code hash', async () => {
    serve({ contract: async () => ({ result: { codeHash: null } }) })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('none')
    expect(push).not.toHaveBeenCalled()
  })

  it('routes an outbox id to the outbox page', async () => {
    serve({ getOutboxProof: async () => ({ outboxId: HASH }) })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('found')
    expect(push).toHaveBeenCalledWith(`/outbox/${HASH}`)
  })

  it('rethrows a transport error', async () => {
    serve({
      getReceipt: async () => {
        throw new TypeError('Failed to fetch')
      },
    })
    const { router, push } = fakeRouter()
    await expect(useSearch().navigate(router, HASH)).rejects.toThrow('Failed to fetch')
    expect(push).not.toHaveBeenCalled()
  })

  it('rethrows a transport error from a later probe', async () => {
    serve({
      getOutboxProof: async () => {
        throw new TypeError('Failed to fetch')
      },
    })
    await expect(useSearch().navigate(fakeRouter().router, HASH)).rejects.toThrow('Failed to fetch')
  })

  it('resolves none when every probe answers NotFoundError', async () => {
    const probes = serve()
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('none')
    expect(probes.getReceipt).toHaveBeenCalledOnce()
    expect(probes.contract).toHaveBeenCalledOnce()
    expect(probes.getOutboxProof).toHaveBeenCalledOnce()
    expect(push).not.toHaveBeenCalled()
  })

  it('resolves none when the contract probe answers UnsupportedProfileError and the others NotFoundError', async () => {
    serve({
      contract: async () => {
        throw new UnsupportedProfileError('contracts', 1)
      },
    })
    expect(await useSearch().navigate(fakeRouter().router, HASH)).toBe('none')
  })

  it('resolves none when the contract probe answers UnknownDomainError', async () => {
    serve({
      contract: async () => {
        throw new UnknownDomainError('unknown domain', -32001)
      },
    })
    expect(await useSearch().navigate(fakeRouter().router, HASH)).toBe('none')
  })

  it('resolves retry when getOutboxProof answers TagUnavailableError and nothing else matches', async () => {
    serve({
      getOutboxProof: async () => {
        throw tagUnavailable()
      },
    })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('retry')
    expect(push).not.toHaveBeenCalled()
  })

  it('routes a later match even when an earlier probe answered TagUnavailableError', async () => {
    serve({
      getReceipt: async () => {
        throw tagUnavailable()
      },
      getOutboxProof: async () => ({ outboxId: HASH }),
    })
    const { router, push } = fakeRouter()
    expect(await useSearch().navigate(router, HASH)).toBe('found')
    expect(push).toHaveBeenCalledWith(`/outbox/${HASH}`)
  })

  it('resolves none for text that is no address, number or 64-hex id, without probing', async () => {
    const probes = serve()
    for (const query of ['', 'hello', 'ab'.repeat(31), `z1${'q'.repeat(37)}`, '-5', '1.5']) {
      expect(await useSearch().navigate(fakeRouter().router, query)).toBe('none')
    }
    expect(probes.getReceipt).not.toHaveBeenCalled()
  })
})
