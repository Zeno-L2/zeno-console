import type { Router } from 'vue-router'
import { NotFoundError, TagUnavailableError, UnknownDomainError, UnsupportedProfileError } from 'zeno-client'
import { GatewayService } from '../gateway-service'
import { answerOf } from '../verification'
import { useDomains } from './useDomains'

const ADDRESS_PATTERN = /^z1[0-9a-z]{38}$/
const HASH_PATTERN = /^[0-9a-f]{64}$/
const NUMBER_PATTERN = /^\d+$/

/** found: routed. none: every probe answered no match. retry: no match, and a probe answered TagUnavailableError. */
export type SearchOutcome = 'found' | 'none' | 'retry'

type Probe = 'match' | 'miss' | 'busy'

/**
 * Runs one probe. A match is true, an answer of no match is false. Every other
 * error goes to `otherwise`, which rethrows it for want of a better answer, so a
 * dropped connection is not read as no match.
 */
async function probe(
  lookup: () => Promise<boolean>,
  otherwise: (err: unknown) => Probe | Promise<Probe> = (err) => {
    throw err
  }
): Promise<Probe> {
  try {
    return (await lookup()) ? 'match' : 'miss'
  } catch (err) {
    if (err instanceof NotFoundError) return 'miss'
    if (err instanceof TagUnavailableError) return 'busy'
    return otherwise(err)
  }
}

/** A new domain has no contracts, and a read of one fails as long as no batch is accepted. */
async function hasNoBatch(domainId: number): Promise<boolean> {
  return (await (await GatewayService.getInstance().client()).getHead(domainId)).unverified.latest === null
}

/** Classifies a query and routes to it. */
export function useSearch() {
  const { domains, defaultDomainId } = useDomains()

  /** `domainId` is the domain the user is in, which a batch number and an address are looked up in. */
  async function navigate(router: Router, rawQuery: string, domainId = defaultDomainId.value): Promise<SearchOutcome> {
    const query = rawQuery.trim()
    if (ADDRESS_PATTERN.test(query)) {
      await router.push(domainId === defaultDomainId.value ? `/address/${query}` : `/address/${query}?domain=${domainId}`)
      return 'found'
    }
    if (NUMBER_PATTERN.test(query)) {
      await router.push(`/batches/${domainId}/${query}`)
      return 'found'
    }
    const id = query.toLowerCase()
    if (!HASH_PATTERN.test(id)) return 'none'

    const gateway = GatewayService.getInstance()
    /** The domains whose contracts could not be read, such as an inconsistent one. The others are still asked. */
    const unread = new Map<number, unknown>()
    const contractIn = (domain: number): [() => Promise<boolean>, string, (err: unknown) => Promise<Probe>] => [
      async () => answerOf(await (await (await gateway.client()).contracts(domain)).contract(id)).result?.codeHash != null,
      `/contracts/${domain}/${id}`,
      async (err) => {
        // A domain without the contracts profile, or one the gateway does not serve, has no contracts.
        if (err instanceof UnsupportedProfileError || err instanceof UnknownDomainError) return 'miss'
        const isEmpty = await hasNoBatch(domain).catch(() => false)
        if (!isEmpty) unread.set(domain, err)
        return 'miss'
      },
    ]
    const others = domains.value.map((d) => d.domainId).filter((other) => other !== domainId)
    // A 64-hex query may be a send hash, a contract id or an outbox id, tried in that order. Only a
    // contract id needs its domain, so the other domains are asked when nothing else matches.
    const targets: [() => Promise<boolean>, string, ((err: unknown) => Promise<Probe>)?][] = [
      [async () => !!(await (await gateway.client()).getReceipt(id)), `/tx/${id}`],
      contractIn(domainId),
      [async () => !!(await (await gateway.client()).getOutboxProof(id)), `/outbox/${id}`],
      ...others.map(contractIn),
    ]

    let busy = false
    for (const [lookup, path, otherwise] of targets) {
      const result = await probe(lookup, otherwise)
      if (result === 'match') {
        await router.push(path)
        return 'found'
      }
      if (result === 'busy') busy = true
    }
    if (busy) return 'retry'
    if (unread.size > 0) {
      const [cause] = unread.values()
      const which = `domain${unread.size > 1 ? 's' : ''} ${[...unread.keys()].join(', ')}`
      throw new Error(`No match, and ${which} could not be searched: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    return 'none'
  }

  return { navigate }
}
