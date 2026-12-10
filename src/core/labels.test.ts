import { describe, expect, it } from 'vitest'
import { describeAsset } from './labels'

const ZNN_ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'

describe('describeAsset', () => {
  it('shows a ZNN amount in display units', () => {
    expect(describeAsset(ZNN_ASSET, '100000000')).toMatchObject({ symbol: 'ZNN', value: '1' })
  })

  it('shows no amount as zero', () => {
    expect(describeAsset(ZNN_ASSET, null)).toMatchObject({ symbol: 'ZNN', value: '0' })
  })

  it.each(['12x', '', '-1', '1e3', ' 1', '0x10'])('shows %j as malformed without throwing', (amount) => {
    expect(describeAsset(ZNN_ASSET, amount)).toMatchObject({ symbol: undefined, value: 'Malformed amount' })
  })

  it('shows a malformed amount of an unknown asset with the asset text', () => {
    expect(describeAsset('nope', 'x')).toEqual({ symbol: undefined, value: 'Malformed amount', zts: 'nope' })
  })
})
