// 策略公共类型与契约（各策略实现只依赖本文件，互不依赖）
// 新增策略只需：
//   1) 在 STRATEGY_IDS 加入 id（或直接扩展 StrategyId 联合类型）
//   2) 新建 strategies/<id>.ts 实现 StrategyRuntime
//   3) 在 strategies/index.ts 的 REGISTRY 注册
// analyze.ts 只面向 StrategyRuntime 编程，不包含任何具体策略的分支判断。

export type StrategyId = 'rule' | 'autonomous' | 'trend'

export interface StrategyMeta {
  id: StrategyId
  name: string
  shortName: string
  description: string
  /** 采样温度：规则策略 0（可复现）；自主策略更高（允许独立发挥） */
  temperature: number
  maxTokens: number
}

/** 建议策略阈值（与 alerts 配置共用止盈/止损线；0/未传时回退默认值） */
export interface PromptPolicy {
  takeProfitPct: number
  stopLossPct: number
  /** 移动止盈：自持仓期最高收益率回撤多少个百分点触发 */
  trailingGivebackPp: number
  /** 超配减仓容忍带：超出目标市值该比例以上即 reduce */
  overTargetReducePct: number
  /** 左侧分批加仓的估值分位上限 */
  leftBuyValuationPct: number
}

export const DEFAULT_POLICY: PromptPolicy = {
  takeProfitPct: 12,
  stopLossPct: 10,
  trailingGivebackPp: 4,
  overTargetReducePct: 5,
  leftBuyValuationPct: 20
}

/** 策略运行时契约：分析主流程只通过它取提示词与能力开关 */
export interface StrategyRuntime {
  meta: StrategyMeta
  /** 系统提示词（该策略的全部规则/风格都封装在实现里） */
  systemPrompt(policy: Partial<PromptPolicy>): string
  /** 是否把规则引擎四轴参考分注入 prompt */
  includeRuleBlock: boolean
  /** 是否在「资金与仓位」块展示规则止盈/止损阈值（自主类策略应关闭，避免被规则锚定） */
  includePolicyThresholds: boolean
  /** 是否注入「池内趋势排名」块（跨基金动量/均线相对强弱；趋势类策略需要） */
  includePoolRanking?: boolean
}

export function pctNum(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}
