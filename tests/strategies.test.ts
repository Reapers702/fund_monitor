// 多策略注册表与自主策略提示词单测
import { describe, it, expect } from 'vitest'
import {
  STRATEGY_LIST,
  DEFAULT_STRATEGIES,
  normalizeStrategies,
  strategyMeta,
  isStrategyId,
  getStrategy
} from '../src/main/analyzer/strategies'
import { RULE_SYSTEM_PROMPT } from '../src/main/analyzer/strategies/rule'
import { AUTONOMOUS_SYSTEM_PROMPT } from '../src/main/analyzer/strategies/autonomous'
import { TREND_SYSTEM_PROMPT } from '../src/main/analyzer/strategies/trend'
import { evaluateAdviceReviews } from '../src/main/analyzer/review'

describe('strategies（策略注册表）', () => {
  it('内置三个策略：rule / autonomous / trend，默认只启用 rule', () => {
    expect(STRATEGY_LIST.map((s) => s.id)).toEqual(['rule', 'autonomous', 'trend'])
    expect(DEFAULT_STRATEGIES).toEqual(['rule'])
    expect(isStrategyId('rule')).toBe(true)
    expect(isStrategyId('autonomous')).toBe(true)
    expect(isStrategyId('trend')).toBe(true)
    expect(isStrategyId('other')).toBe(false)
  })

  it('normalizeStrategies 去重、过滤非法值，空/非法回退默认', () => {
    expect(normalizeStrategies(['rule', 'autonomous', 'rule'])).toEqual(['rule', 'autonomous'])
    expect(normalizeStrategies(['autonomous', 'bogus'])).toEqual(['autonomous'])
    expect(normalizeStrategies([])).toEqual(['rule'])
    expect(normalizeStrategies(undefined)).toEqual(['rule'])
    expect(normalizeStrategies('rule')).toEqual(['rule'])
  })

  it('规则策略 temperature=0 可复现，自主策略温度更高', () => {
    expect(strategyMeta('rule').temperature).toBe(0)
    expect(strategyMeta('autonomous').temperature).toBeGreaterThan(0)
  })

  it('未知策略 id 回退为可展示的兜底元数据', () => {
    const m = strategyMeta('foo')
    expect(m.name).toBe('foo')
    expect(m.temperature).toBe(0)
  })

  it('趋势策略：右侧趋势 + 低换手（7天赎回费），不注入规则分但接收池内排名', () => {
    const trend = getStrategy('trend')
    expect(trend.meta.id).toBe('trend')
    expect(trend.meta.temperature).toBe(0)
    expect(trend.includeRuleBlock).toBe(false)
    expect(trend.includePolicyThresholds).toBe(true)
    expect(trend.includePoolRanking).toBe(true)
    expect(TREND_SYSTEM_PROMPT).toContain('近 20 日收益 > 0')
    expect(TREND_SYSTEM_PROMPT).toContain('20 日均线')
    expect(TREND_SYSTEM_PROMPT).toContain('1.5%')
  })

  it('策略运行时能力开关隔离：规则策略吃规则分/阈值，自主策略都不吃', () => {
    const rule = getStrategy('rule')
    const auto = getStrategy('autonomous')
    expect(rule.includeRuleBlock).toBe(true)
    expect(rule.includePolicyThresholds).toBe(true)
    expect(auto.includeRuleBlock).toBe(false)
    expect(auto.includePolicyThresholds).toBe(false)
    expect(
      rule.systemPrompt({
        takeProfitPct: 12,
        stopLossPct: 10,
        trailingGivebackPp: 4,
        overTargetReducePct: 5,
        leftBuyValuationPct: 20
      })
    ).toBe(RULE_SYSTEM_PROMPT)
    expect(
      auto.systemPrompt({
        takeProfitPct: 12,
        stopLossPct: 10,
        trailingGivebackPp: 4,
        overTargetReducePct: 5,
        leftBuyValuationPct: 20
      })
    ).toBe(AUTONOMOUS_SYSTEM_PROMPT)
  })
})

describe('AUTONOMOUS_SYSTEM_PROMPT（自主策略提示词）', () => {
  it('不设固定阈值，强调独立判断与多空自检', () => {
    expect(AUTONOMOUS_SYSTEM_PROMPT).toContain('不给你任何固定阈值')
    expect(AUTONOMOUS_SYSTEM_PROMPT).toContain('多空双方的辩论')
    expect(AUTONOMOUS_SYSTEM_PROMPT).not.toContain('止盈线 12%')
    expect(AUTONOMOUS_SYSTEM_PROMPT).not.toContain('止损线')
  })

  it('输出 JSON 结构与规则策略一致（便于同屏对比与复盘）', () => {
    expect(AUTONOMOUS_SYSTEM_PROMPT).toContain(
      '{"action":"add|reduce|hold","confidence":0~100,"reason"'
    )
    expect(AUTONOMOUS_SYSTEM_PROMPT).toContain('suggestedPct')
    expect(RULE_SYSTEM_PROMPT).toContain('{"action":"add|reduce|hold","confidence":0~100,"reason"')
  })
})

describe('复盘按策略标记', () => {
  it('review item 带上 strategy（缺省按 rule）', () => {
    const nav = [
      { date: '2026-01-01', nav: 1 },
      { date: '2026-01-02', nav: 1.1 },
      { date: '2026-01-03', nav: 1.2 }
    ]
    const r = evaluateAdviceReviews(
      [
        { id: 1, tradeDate: '2026-01-01', action: 'add', confidence: 60, strategy: 'autonomous' },
        { id: 2, tradeDate: '2026-01-01', action: 'hold', confidence: 50 }
      ],
      nav,
      [1]
    )
    expect(r.items[0].strategy).toBe('autonomous')
    expect(r.items[1].strategy).toBe('rule')
  })
})
