import { TokenStandard, settlement } from 'znn-typescript-sdk'

/** The asset id of a token standard, as the withdraw call takes it. */
export const assetIdOf = (zts: string): string =>
  settlement.assetIdFromZts(TokenStandard.parse(zts)).toString()
