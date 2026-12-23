import type { AdminAction, TimedMethod } from './admin-actions'

/**
 * The changes that send several values at once. To change one of them,
 * the others have to be repeated exactly as Settlement stores them.
 */
const SEVERAL_VALUES: TimedMethod[] = ['SetPeripheryConfig', 'SetDomainConfig', 'RegisterDomain']

/** True for a change whose form can start from the values Settlement stores. */
export const startsFromStored = (action: AdminAction): boolean => SEVERAL_VALUES.includes(action.method)

/**
 * The texts of `action`'s form for the values in `stored`, which the
 * node returns under the names of the form's fields. The domain id is
 * left out: it says whose values they are.
 */
export function storedTexts(action: AdminAction, stored: object): Record<string, string> {
  const values = stored as Record<string, unknown>
  return Object.fromEntries(
    action.fields
      .filter((f) => f.key !== 'domainId')
      .map((f) => [f.key, f.type === 'hex' ? Buffer.from(values[f.key] as Uint8Array).toString('hex') : String(values[f.key])])
  )
}

/** The domain id typed as `text`, or null when it is not one a domain can have. */
export function typedDomainId(text: string | undefined): number | null {
  const t = (text ?? '').trim()
  const id = /^\d+$/.test(t) ? Number(t) : 0
  return id > 0 && id <= 0xffffffff ? id : null
}
