// 策略注册表（唯一需要改动的接入点）
// analyze.ts / config / UI 只通过这里取策略元数据与运行时实现，不直接依赖具体策略文件。
import { ruleStrategy } from './rule'
import { autonomousStrategy } from './autonomous'
import { trendStrategy } from './trend'
import type { StrategyId, StrategyMeta, StrategyRuntime } from './types'

export * from './types'
export { RULE_SYSTEM_PROMPT, buildRuleSystemPrompt, ruleStrategy } from './rule'
export { AUTONOMOUS_SYSTEM_PROMPT, autonomousStrategy } from './autonomous'
export { TREND_SYSTEM_PROMPT, trendStrategy } from './trend'

/** 注册表：Record<StrategyId, ...> 保证新增 StrategyId 后忘注册会编译报错 */
const REGISTRY: Record<StrategyId, StrategyRuntime> = {
  rule: ruleStrategy,
  autonomous: autonomousStrategy,
  trend: trendStrategy
}

/** 展示/执行顺序 */
const ORDER: StrategyId[] = ['rule', 'autonomous', 'trend']

export const STRATEGY_LIST: StrategyMeta[] = ORDER.map((id) => REGISTRY[id].meta)
export const DEFAULT_STRATEGIES: StrategyId[] = ['rule']

export function isStrategyId(v: unknown): v is StrategyId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(REGISTRY, v)
}

/** 规范化配置里的策略列表：去重、过滤非法值、空则回退默认 ['rule'] */
export function normalizeStrategies(v: unknown): StrategyId[] {
  if (!Array.isArray(v)) return [...DEFAULT_STRATEGIES]
  const out: StrategyId[] = []
  for (const x of v) {
    if (isStrategyId(x) && !out.includes(x)) out.push(x)
  }
  return out.length > 0 ? out : [...DEFAULT_STRATEGIES]
}

/** 取策略运行时实现（非法 id 回退规则策略，保证不崩） */
export function getStrategy(id: StrategyId): StrategyRuntime {
  return REGISTRY[id] ?? REGISTRY.rule
}

export function strategyMeta(id: string): StrategyMeta {
  if (isStrategyId(id)) return REGISTRY[id].meta
  return {
    id: 'rule',
    name: id,
    shortName: id,
    description: '',
    temperature: 0,
    maxTokens: 2000
  }
}

export function strategyName(id: string): string {
  return strategyMeta(id).name
}

/** 策略展示/执行顺序（注册表 ORDER 的下标；未知策略排最后） */
export function strategyOrder(id: string): number {
  const i = ORDER.indexOf(id as StrategyId)
  return i < 0 ? ORDER.length : i
}
