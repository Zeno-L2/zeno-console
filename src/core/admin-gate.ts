/**
 * The gate hides controls and blocks sends. Settlement enforces the
 * check on chain.
 */
export function isAdminAddress(address: string | null | undefined, administrator: string | null): boolean {
  return Boolean(address) && Boolean(administrator) && address === administrator
}
