// 全局组合建议解析（纯函数）：模型输出容错/归一化/非法代码过滤
import { describe, it, expect } from 'vitest'
import {
  formatDrawdownBrief,
  formatDrawdownDetail,
  formatDrawdownPrompt,
  parsePortfolioPlan
} from '../src/main/portfolioPlan'
import { analyzeDrawdownCycles } from '../src/main/analyzer/metrics'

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
    expect(p!.categories).toEqual({})
    expect(p!.tranches).toEqual([])
    expect(p!.riskRules).toEqual([])
    expect(p!.scenario).toBeNull()
  })

  it('解析每只基金的简短理由与详细分析（含清仓 weightPct=0）', () => {
    const p = parsePortfolioPlan(
      JSON.stringify({
        cashPct: 60,
        allocations: [
          {
            code: '012414',
            weightPct: 40,
            reason: '减仓一半：跌破20日线',
            analysis: '近20日收益转负 -3.2%，收盘跌破20日线 1.5%，超额 -2.1%。'
          },
          {
            code: '012857',
            weightPct: 0,
            reason: '清仓：趋势破坏',
            analysis: '近20日 -8.0% 且位于20日线下方 4.2%，触发止损。'
          }
        ],
        reason: '趋势走弱，降低仓位。'
      }),
      CODES
    )
    expect(p).not.toBeNull()
    expect(p!.weights['012857']).toBe(0)
    expect(p!.categories['012414']).toEqual({
      category: null,
      reason: '减仓一半：跌破20日线',
      analysis: '近20日收益转负 -3.2%，收盘跌破20日线 1.5%，超额 -2.1%。'
    })
    expect(p!.categories['012857']!.reason).toBe('清仓：趋势破坏')
    expect(p!.categories['012857']!.analysis).toContain('触发止损')
  })

  it('权重+现金不足 100 时不放大基金权重，余额计入现金（避免把持有变成加仓）', () => {
    const p = parsePortfolioPlan(
      JSON.stringify({
        cashPct: 12,
        allocations: [
          { code: '012414', weightPct: 30 },
          { code: '012857', weightPct: 20 }
        ]
      }),
      CODES
    )
    expect(p).not.toBeNull()
    expect(p!.weights).toEqual({ '012414': 30, '012857': 20 })
    expect(p!.cashPct).toBe(50)
  })

  it('权重+现金超过 100 时等比压缩', () => {
    const p = parsePortfolioPlan(
      JSON.stringify({
        cashPct: 20,
        allocations: [
          { code: '012414', weightPct: 60 },
          { code: '012857', weightPct: 40 }
        ]
      }),
      CODES
    )
    expect(p).not.toBeNull()
    expect(p!.weights['012414']).toBeCloseTo(50, 1)
    expect(p!.weights['012857']).toBeCloseTo(33.33, 1)
    expect(p!.cashPct).toBeCloseTo(16.67, 1)
  })
})

describe('formatDrawdownBrief / formatDrawdownPrompt（历史回撤-修复规律）', () => {
  it('输出历次见底回撤区间、修复时长、当前位置与分段明细', () => {
    // 先铺 55 个交易日上涨段，保证样本天数达到统计要求（≥60）
    const prefix = Array.from({ length: 55 }, (_, i) => 0.5 + (i * 0.5) / 54)
    const values = [...prefix, 1.0, 0.85, 1.0, 1.2, 0.9, 1.2, 1.4, 1.25]
    const start = Date.UTC(2020, 0, 1)
    const nav = values.map((v, i) => ({
      date: new Date(start + i * 86400000).toISOString().slice(0, 10),
      nav: +v.toFixed(4)
    }))
    const s = analyzeDrawdownCycles(nav, 10)
    expect(s.sampleDays).toBeGreaterThanOrEqual(60)
    const brief = formatDrawdownBrief(s)
    expect(brief).toContain('已修复 2 段')
    expect(brief).toContain('-15.0%~-25.0%')
    expect(brief).toContain('当前回撤 -10.7%')
    expect(brief).toContain('尚浅于历史已修复回撤的见底区间')
    expect(brief).toContain('平均下跌')
    expect(brief).toContain('平均修复')
    expect(brief).toContain('当前自')
    expect(brief).toContain('起跌，至今')
    const prompt = formatDrawdownPrompt(s)
    expect(prompt).toContain('最深 -15.0%')
    expect(prompt).toContain('起跌→')
    expect(prompt).toContain('见底（下跌')
    expect(prompt).toContain('修复回前高（用时')
    expect(prompt).not.toContain('尚未修复')
    const detail = formatDrawdownDetail(s)
    expect(detail).toContain('\n历史各段（最近 2 段）：\n1. ')
    expect(detail).toContain('\n2. ')
  })

  it('样本不足时明确提示，不编造规律', () => {
    const s = analyzeDrawdownCycles([
      { date: '2020-01-01', nav: 1.0 },
      { date: '2020-01-02', nav: 0.9 }
    ])
    expect(formatDrawdownBrief(s)).toContain('样本不足')
    expect(formatDrawdownPrompt(s)).toContain('样本不足')
  })
})

describe('parsePortfolioPlan（长期修复风格）', () => {
  const CODES2 = ['012414', '012857']

  it('解析分类/分批/认错条件/情景，并归一化权重', () => {
    const p = parsePortfolioPlan(
      JSON.stringify({
        cashPct: 40,
        allocations: [
          {
            code: '012414',
            weightPct: 30,
            category: 'dip',
            reason: '回撤深、长期年化尚可',
            analysis: '年化 +6.2%，当前回撤 -18%，估值分位 22%。'
          },
          { code: '012857', weightPct: 30, category: 'keep', reason: '长期稳健' }
        ],
        tranches: [
          {
            month: 1,
            amount: 5000,
            allocations: [
              { code: '012414', amount: 3000 },
              { code: '012857', amount: 2000 }
            ]
          },
          { month: 2, allocations: [{ code: '012414', amount: 4000 }] }
        ],
        riskRules: ['连续两季跑输基准即停止摊薄', '跌破120日线且20日未修复'],
        scenario: { base: '一年内修复大部分浮亏', bear: '继续下跌则提高现金' },
        marketView: '震荡筑底',
        reason: '质地分化'
      }),
      CODES2
    )
    expect(p).not.toBeNull()
    expect(p!.cashPct).toBe(40)
    expect(p!.weights).toEqual({ '012414': 30, '012857': 30 })
    expect(p!.categories['012414']).toEqual({
      category: 'dip',
      reason: '回撤深、长期年化尚可',
      analysis: '年化 +6.2%，当前回撤 -18%，估值分位 22%。'
    })
    expect(p!.categories['012857']!.category).toBe('keep')
    expect(p!.categories['012857']!.analysis).toBeNull()
    expect(p!.tranches).toHaveLength(2)
    expect(p!.tranches[0].amount).toBe(5000)
    // 第二个月没给 amount：用分配明细合计兜底
    expect(p!.tranches[1].amount).toBe(4000)
    expect(p!.riskRules).toHaveLength(2)
    expect(p!.scenario!.base).toContain('修复')
  })

  it('非法分类回退 null、未知代码/非法月份/非正金额被丢弃', () => {
    const p = parsePortfolioPlan(
      JSON.stringify({
        cashPct: 50,
        allocations: [
          { code: '012414', weightPct: 50, category: 'hold', reason: 'x' },
          { code: '999999', weightPct: 30, category: 'dip' }
        ],
        tranches: [
          { month: 0, amount: 1000 },
          { month: 99, amount: 1000 },
          { month: 3, amount: 0, allocations: [{ code: '999999', amount: 1000 }] }
        ]
      }),
      CODES2
    )
    expect(p).not.toBeNull()
    expect(p!.weights['999999']).toBeUndefined()
    expect(p!.categories['012414']).toEqual({ category: null, reason: 'x', analysis: null })
    expect(p!.tranches).toEqual([])
  })

  it('分批计划最多保留 12 期，按月份升序', () => {
    const tranches = Array.from({ length: 15 }, (_, i) => ({ month: 15 - i, amount: 1000 }))
    const p = parsePortfolioPlan(
      JSON.stringify({ cashPct: 100, allocations: [], tranches }),
      CODES2
    )
    expect(p!.tranches).toHaveLength(12)
    expect(p!.tranches[0].month).toBe(1)
    expect(p!.tranches[11].month).toBe(12)
  })
})
