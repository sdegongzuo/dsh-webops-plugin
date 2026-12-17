import { describe, expect, it } from 'vitest'
import { CROSS_LAYER_WARNING } from './cross-layer.ts'

describe('cross layer warning', () => {
  it('只说明没有互斥，不宣称已经串行', () => {
    expect(CROSS_LAYER_WARNING).toContain('simultaneous start is not prevented')
    expect(CROSS_LAYER_WARNING).toContain('Reads are unchanged')
    expect(CROSS_LAYER_WARNING).not.toMatch(/mutex|acquired|serialized/i)
  })
})
