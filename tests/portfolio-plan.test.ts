// 全局组合建议解析（纯函数）：模型输出容错/归一化/非法代码过滤
import { describe, it, expect } from 'vitest'
import { parsePortfolioPlan } from '../src/main/portfolioPlan'

const CODES = ['012414', '012857', '001594']

describe('parsePortfolioPlan', () => {
  it('解析合法 JSON，输出目标权重与现金', () => {
    const p = parsePortfolioPlan(
      '{"cashPct":30,"allocations":[{"code":"012414","weightPct":40},{"code":"012857","weightPct":30}],"marketView":"防守","reason":"趋势向上"}',
      CODES
    )
    expect(p).not.toBeNull()
    expect(p!.cashPct).toBe(30)
    expect(p!.weights).toEqual({ '012414': 40, '012857': 30 })
    expect(p!.marketView).toBe('防守')
  })

  it('权重合计不等于 100 时归一化；忽略未知代码与非法数字', () => {
    const p = parsePortfolioPlan(
      JSON.stringify({
        cashPct: 20,
        allocations: [
          { code: '012414', weightPct: 40 },
          { code: '999999', weightPct: 50 },
          { code: '012857', weightPct: 'abc' }
        ],
        reason: 'x'
      }),
      CODES
    )
    expect(p).not.toBeNull()
    expect(p!.cashPct + Object.values(p!.weights).reduce((a, b) => a + b, 0)).toBeCloseTo(100, 1)
    expect(p!.weights['999999']).toBeUndefined()
    expect(Object.keys(p!.weights)).toEqual(['012414'])
  })

  it('空/非法 JSON 返回 null；全 0 视为 100% 现金', () => {
    expect(parsePortfolioPlan('not json', CODES)).toBeNull()
    expect(parsePortfolioPlan('{}', CODES)).toBeNull()
    const p = parsePortfolioPlan('{"cashPct":0,"allocations":[]}', CODES)
    expect(p!.cashPct).toBe(100)
    expect(p!.weights).toEqual({})
  })
})
