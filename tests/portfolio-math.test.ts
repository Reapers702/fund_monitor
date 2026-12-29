import { describe, it, expect } from 'vitest'
import {
  avgCostAfter,
  breakevenAddAmount,
  buildPlannedAmounts,
  buildTranches,
  floorYuan100,
  reboundNeededAfterPct,
  reboundNeededPct,
  roundYuan100
} from '../src/main/portfolioMath'

describe('金额取整', () => {
  it('买入/卖出向下取整到 100，测算值四舍五入到 100', () => {
    expect(floorYuan100(4299.99)).toBe(4200)
    expect(floorYuan100(4300)).toBe(4300)
    expect(floorYuan100(99)).toBe(0)
    expect(floorYuan100(-5)).toBe(0)
    expect(roundYuan100(4349)).toBe(4300)
    expect(roundYuan100(4351)).toBe(4400)
  })
})

describe('buildPlannedAmounts：把目标金额换成可执行买卖额', () => {
  it('卖出不超过持仓、买入按 100 元取整', () => {
    const { rows, capped } = buildPlannedAmounts(
      [
        { code: 'A', currentValue: 10000, targetAmount: 0 },
        { code: 'B', currentValue: 0, targetAmount: 3333 }
      ],
      null
    )
    expect(capped).toBe(false)
    expect(rows[0]).toMatchObject({ buyAmount: 0, sellAmount: 10000, targetAmount: 0 })
    expect(rows[1].buyAmount).toBe(3300)
    expect(rows[1].targetAmount).toBe(3300)
  })

  it('买入总额超过「可用资金 + 卖出回款」时按比例削减，卖出不受影响', () => {
    const { rows, capped } = buildPlannedAmounts(
      [
        { code: 'A', currentValue: 10000, targetAmount: 5000 }, // 卖 5000
        { code: 'B', currentValue: 0, targetAmount: 10000 } // 想买 10000
      ],
      2000
    )
    expect(capped).toBe(true)
    expect(rows[0].sellAmount).toBe(5000)
    // 资金 = 2000 现金 + 5000 卖出 = 7000，买入被压到 7000
    expect(rows[1].buyAmount).toBe(7000)
    expect(rows[1].targetAmount).toBe(7000)
  })

  it('可用资金充足或未设置时不做削减', () => {
    const a = buildPlannedAmounts([{ code: 'B', currentValue: 0, targetAmount: 5000 }], 8000)
    expect(a.capped).toBe(false)
    expect(a.rows[0].buyAmount).toBe(5000)
    const b = buildPlannedAmounts([{ code: 'B', currentValue: 0, targetAmount: 5000 }], null)
    expect(b.capped).toBe(false)
    expect(b.rows[0].buyAmount).toBe(5000)
  })
})

describe('回本测算', () => {
  it('回本所需涨幅 = 成本/市值 − 1', () => {
    expect(reboundNeededPct(12000, 10000)).toBeCloseTo(20, 5)
    expect(reboundNeededPct(0, 10000)).toBeNull()
    expect(reboundNeededPct(12000, 0)).toBeNull()
  })

  it('反弹 r% 时需追加 A = (C−V)/r − V', () => {
    // 成本 12000、市值 10000：反弹 10% 需再加 10000；反弹 20% 刚好回本（0）；反弹 5% 需 30000
    expect(breakevenAddAmount(12000, 10000, 10)).toBe(10000)
    expect(breakevenAddAmount(12000, 10000, 20)).toBe(0)
    expect(breakevenAddAmount(12000, 10000, 5)).toBe(30000)
  })

  it('追加后成本与回本涨幅', () => {
    const avg = avgCostAfter(12000, 10000, 1, 4000)
    expect(avg).toBeCloseTo(16000 / 14000, 6)
    expect(reboundNeededAfterPct(avg!, 1)).toBeCloseTo((16000 / 14000 - 1) * 100, 5)
  })
})

describe('buildTranches：校准到每只基金的计划买入额', () => {
  const label = (m: number): string => `2026-${String(m).padStart(2, '0')}`

  it('各月金额之和精确等于买入额，余数补到最后一月', () => {
    const out = buildTranches(
      [
        {
          month: 1,
          amount: 5000,
          allocations: [
            { code: 'A', amount: 2000 },
            { code: 'B', amount: 3000 }
          ]
        },
        { month: 2, amount: 5000, allocations: [{ code: 'A', amount: 2000 }] },
        { month: 3, amount: 5000, allocations: [{ code: 'A', amount: 2000 }] }
      ],
      { A: 4300, B: 0 },
      12,
      label
    )
    const sumA = out.reduce(
      (s, t) => s + t.allocations.filter((a) => a.code === 'A').reduce((x, a) => x + a.amount, 0),
      0
    )
    expect(sumA).toBe(4300)
    expect(out.map((t) => t.month)).toEqual(['2026-01', '2026-02', '2026-03'])
    expect(out[0].allocations[0].code).toBe('A')
    // 每月金额与明细合计一致
    for (const t of out) {
      expect(t.amount).toBe(t.allocations.reduce((s, a) => s + a.amount, 0))
    }
  })

  it('模型没给分批计划时按月均摊；超过期限的月份被丢弃', () => {
    const even = buildTranches([], { A: 1200 }, 12, label)
    expect(even).toHaveLength(12)
    expect(even.every((t) => t.amount === 100)).toBe(true)

    const capped = buildTranches(
      [
        { month: 2, amount: 1000, allocations: [{ code: 'A', amount: 1000 }] },
        { month: 9, amount: 1000, allocations: [{ code: 'A', amount: 1000 }] }
      ],
      { A: 2000 },
      6,
      label
    )
    expect(capped.map((t) => t.month)).toEqual(['2026-02'])
    expect(capped[0].amount).toBe(2000)
  })

  it('没有买入需求的基金不进入分批计划', () => {
    const out = buildTranches(
      [{ month: 1, amount: 3000, allocations: [{ code: 'A', amount: 3000 }] }],
      { A: 0 },
      12,
      label
    )
    expect(out).toEqual([])
  })
})
