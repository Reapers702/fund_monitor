// AI 组合全局配置建议：一次性看全部自选基金（趋势/估值/新闻/当前持仓/资金），
// 输出目标权重（含现金）。这里是「风格注册表」——每种风格自包含提示词、取数窗口与输出解析约束：
//   trend    趋势轮动（2~4 周）：双周/月度调仓，趋势筛选 + 现金防守；
//   longhold 长期修复（回本计划）：6~12 个月，按质地分类 + 分批摊薄 + 认错条件。
// 设计依据（scripts/replay-prompt.mjs 历史回放）：
//   - 日频调仓会被 C 类基金 <7 天 1.5% 赎回费吃掉 5%~8% 收益；因此本建议面向低频调仓；
//   - "趋势筛选（近20日>0 且站上20日线）+ 低换手 + 现金防守"在两段历史窗口均跑赢等权基准；
//   - 新闻只用于风险否决，不作为追涨依据。
import type { Pool } from 'pg'
import { chatComplete } from './llm/deepseek'
import { listFunds } from './storage/queries'
import { navSeries, latestHoldings } from './storage/queries'
import type { NavPoint } from './storage/queries'
import { recentNewsForFunds } from './news/reader'
import {
  analyzeDrawdownCycles,
  computeFundMetrics,
  computeRelativeStrength
} from './analyzer/metrics'
import type { DrawdownCycleSummary, DrawdownEpisode, DrawdownPosition } from './analyzer/metrics'
import { BENCHMARK_NAME, loadBenchmarkNav } from './crawler/benchmark'
import { loadIndexValuation } from './analyzer/valuation'
import { computeCapitalSummary, listPositions, listTrades } from './position/position'
import type { CapitalSummary } from './position/position'
import { todayStr } from './analyzer/analyze'
import { loadConfig } from './config'
import {
  avgCostAfter,
  breakevenAddAmount,
  buildPlannedAmounts,
  buildTranches,
  reboundNeededAfterPct,
  reboundNeededPct
} from './portfolioMath'

// ---------- 风格定义 ----------

export type PlanStyleId = 'trend' | 'longhold'

/** 长期修复风格的每只基金处置分类 */
export type PlanCategory = 'keep' | 'dip' | 'switch' | 'trim'

export interface PlanStyleInfo {
  id: PlanStyleId
  name: string
  shortName: string
  description: string
}

/** 生成参数（UI 输入项；全部可选，缺省用默认值） */
export interface PlanInput {
  style?: PlanStyleId
  /** 本次可用资金（元）；不传 = 用「计划投入 − 已投入本金」的剩余闲钱 */
  availableCash?: number | null
  /** 可长拿期限（月），长期修复风格用 */
  horizonMonths?: number | null
  /** 目标收益率 %（0 = 回本） */
  targetReturnPct?: number | null
  /** 可承受最大回撤 % */
  maxDrawdownPct?: number | null
  /** 每月可追加投入（元）；null/不传 = 剩余闲钱 ÷ 期限 */
  monthlyAddAmount?: number | null
  /** 是否允许换仓（卖出弱质地基金） */
  allowSwitch?: boolean
}

export interface PlanAssumptions {
  horizonMonths: number
  targetReturnPct: number
  maxDrawdownPct: number
  allowSwitch: boolean
  /** 本次可动用的资金（元）；未设计划投入且未覆盖时为 null */
  availableCash: number | null
  /** 每月计划追加（元）；null = 由可用资金按期数均摊 */
  monthlyAddAmount: number | null
  /** 当前组合浮动收益率 % */
  currentPnlPct: number | null
}

export interface PlanTrancheItem {
  code: string
  amount: number
}

/** 分批计划：month 为 YYYY-MM */
export interface PlanTranche {
  month: string
  amount: number
  allocations: PlanTrancheItem[]
}

export interface PortfolioPlanItem {
  code: string
  name: string
  /** 目标占组合总资金比例 %（基金目标权重；现金另算） */
  targetPct: number
  targetAmount: number
  currentValue: number
  currentPct: number
  /** 目标金额 − 当前市值（正=买入，负=卖出） */
  deltaAmount: number
  /** 计划买入（元，100 取整，已做可用资金校验） */
  buyAmount: number
  /** 计划卖出（元，100 取整，不超过持仓） */
  sellAmount: number
  action: 'buy' | 'sell' | 'hold'
  /** 卖出但该基金近 7 天有买入时的赎回费提醒 */
  feeWarning: string | null
  /** 长期修复风格：处置分类；趋势风格为 null */
  category: PlanCategory | null
  /** 该基金理由（简短，说明操作方向与大致金额） */
  reason: string | null
  /** 该基金详细分析（引用具体指标/新闻/持仓数据说明依据） */
  analysis: string | null
  cost: number | null
  pnlPct: number | null
  holdingDays: number | null
  /** 最新净值（长期修复风格的摊薄测算用） */
  nav: number | null
  /** 不加仓时回本所需涨幅 % */
  reboundNeededPct: number | null
  /** 回本测算所用反弹假设 % */
  reboundAssumptionPct: number | null
  /** 在该反弹假设下需追加多少钱可回本（元） */
  addToBreakeven: number | null
  /** 按计划买入后的持仓成本 */
  avgCostAfter: number | null
  /** 按计划买入后回本所需涨幅 % */
  reboundNeededAfterPct: number | null
  /** 长期修复风格：历史回撤-修复规律摘要（固定展示，不依赖模型文案） */
  drawdownHistory: string | null
}

export interface PortfolioPlan {
  id: number | null
  tradeDate: string
  createdAt: string
  model: string
  style: PlanStyleId
  styleName: string
  horizonMonths: number | null
  assumptions: PlanAssumptions | null
  /** 资金口径：有「计划投入」用计划投入，否则用当前市值 */
  totalCapital: number
  capitalBasis: 'budget' | 'marketValue'
  cashPct: number
  cashAmount: number
  currentCash: number
  /** 买入总额超过「可用资金 + 卖出回款」时，买入额已被按比例削减 */
  cappedByFunding: boolean
  items: PortfolioPlanItem[]
  tranches: PlanTranche[]
  riskRules: string[]
  scenario: { base: string; bear: string } | null
  marketView: string
  reason: string
  summary: string
}

export interface ParsedPortfolioPlan {
  cashPct: number
  /** code -> 目标占比 %（0~100，基金合计 ≤ 100） */
  weights: Record<string, number>
  /** code -> 分类、简短理由与详细分析 */
  categories: Record<
    string,
    { category: PlanCategory | null; reason: string | null; analysis: string | null }
  >
  /** 分批计划（月份序号从 1 开始，落盘时再转成 YYYY-MM） */
  tranches: { month: number; amount: number; allocations: PlanTrancheItem[] }[]
  riskRules: string[]
  scenario: { base: string; bear: string } | null
  marketView: string
  reason: string
}

const PLAN_CATEGORIES: readonly PlanCategory[] = ['keep', 'dip', 'switch', 'trim']

function parseCategory(v: unknown): PlanCategory | null {
  return typeof v === 'string' && (PLAN_CATEGORIES as readonly string[]).includes(v)
    ? (v as PlanCategory)
    : null
}

function asText(v: unknown, max = 160): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

/** 解析模型输出的组合配置 JSON；非法/空返回 null */
export function parsePortfolioPlan(raw: string, validCodes: string[]): ParsedPortfolioPlan | null {
  if (!raw) return null
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0]) as {
      cashPct?: unknown
      allocations?: unknown
      tranches?: unknown
      riskRules?: unknown
      scenario?: unknown
      marketView?: unknown
      reason?: unknown
    }
    const cashRaw = Number(j.cashPct)
    if (!Number.isFinite(cashRaw)) return null

    const allocations = Array.isArray(j.allocations) ? j.allocations : []
    const weights: Record<string, number> = {}
    const categories: ParsedPortfolioPlan['categories'] = {}
    for (const a of allocations) {
      const item = a as {
        code?: unknown
        weightPct?: unknown
        category?: unknown
        reason?: unknown
        analysis?: unknown
      }
      const code = String(item?.code ?? '').trim()
      const w = Number(item?.weightPct)
      if (!validCodes.includes(code) || !Number.isFinite(w)) continue
      weights[code] = (weights[code] ?? 0) + Math.max(0, Math.min(100, w))
      const reason = asText(item.reason, 160)
      const analysis = asText(item.analysis, 600)
      const category = parseCategory(item.category)
      if (category || reason || analysis) {
        categories[code] = {
          category,
          reason: reason || null,
          analysis: analysis || null
        }
      }
    }

    // 分批计划：月份 1~24，金额非法时用分配明细合计兜底；只保留给定基金代码
    const tranches: ParsedPortfolioPlan['tranches'] = []
    for (const t of Array.isArray(j.tranches) ? j.tranches : []) {
      const item = t as { month?: unknown; amount?: unknown; allocations?: unknown }
      const month = Math.round(Number(item.month))
      if (!Number.isFinite(month) || month < 1 || month > 24) continue
      const allocs: PlanTrancheItem[] = []
      for (const a of Array.isArray(item.allocations) ? item.allocations : []) {
        const ai = a as { code?: unknown; amount?: unknown }
        const code = String(ai?.code ?? '').trim()
        const amount = Number(ai?.amount)
        if (!validCodes.includes(code) || !Number.isFinite(amount) || amount <= 0) continue
        allocs.push({ code, amount: Math.round(amount) })
      }
      const rawAmount = Number(item.amount)
      const amount =
        Number.isFinite(rawAmount) && rawAmount > 0
          ? Math.round(rawAmount)
          : allocs.reduce((s, x) => s + x.amount, 0)
      if (amount <= 0) continue
      tranches.push({ month, amount, allocations: allocs })
    }
    tranches.sort((a, b) => a.month - b.month)

    const riskRules = (Array.isArray(j.riskRules) ? j.riskRules : [])
      .map((x) => asText(x, 160))
      .filter((x) => x !== '')
      .slice(0, 6)

    const sc = j.scenario as { base?: unknown; bear?: unknown } | undefined
    const scenarioText =
      sc && typeof sc === 'object' ? { base: asText(sc.base), bear: asText(sc.bear) } : null
    const scenario = scenarioText && (scenarioText.base || scenarioText.bear) ? scenarioText : null

    const cash = Math.max(0, Math.min(100, cashRaw))
    const weightSum = Object.values(weights).reduce((a, b) => a + b, 0)
    const total = cash + weightSum
    if (total <= 0) {
      return {
        cashPct: 100,
        weights: {},
        categories,
        tranches: tranches.slice(0, 12),
        riskRules,
        scenario,
        marketView: asText(j.marketView),
        reason: asText(j.reason)
      }
    }
    // 合计 >100 时按比例压缩，保证目标权重+现金=100；
    // 合计 <100 时不能把基金权重等比放大（模型常把「保留现有仓位」写成当前占比，少出的部分应为现金），
    // 否则会把「持有不动」错误变成「加仓」。
    const scale = total > 100 ? 100 / total : 1
    const outW: Record<string, number> = {}
    for (const [code, w] of Object.entries(weights)) outW[code] = +(w * scale).toFixed(2)
    const outCash = total > 100 ? cash * scale : Math.max(0, 100 - weightSum * scale)
    return {
      cashPct: +outCash.toFixed(2),
      weights: outW,
      categories,
      tranches: tranches.slice(0, 12),
      riskRules,
      scenario,
      marketView: asText(j.marketView),
      reason: asText(j.reason)
    }
  } catch {
    return null
  }
}

// ---------- 提示词与取数（每种风格自包含） ----------

const TREND_SYSTEM_PROMPT = `你是一位以趋势跟踪为主的 A 股场外基金组合经理，负责对用户的全部自选基金做全局资产配置。你看到的是全池数据（不是单只基金），请做出组合层面的目标权重决策。
目标：未来 2~4 周（双周/月度调仓）让组合收益尽可能高，同时控制最大回撤。现金视为无风险资产，收益为 0。场外基金持有不足 7 个自然日通常收 1.5% 赎回费，因此必须低换手。
决策框架：
1. 趋势筛选：只配置“近20日收益 > 0”且“最新净值站在20日均线之上”的基金；没有基金满足 → 100% 现金。
2. 相对强弱：在合格基金中按 近20日动量（主）、近60日动量、相对沪深300的20日超额、相对20/60日均线位置 综合排序，选 1~3 只最强趋势基金；单只 30%~50%，最多 3 只；优先不同板块。
3. 趋势破坏才退出：持有基金近20日收益转负、跌破20日均线、或触发止损线时才卖出；不因单日波动/排名微小变化换仓。本次给的是未来 2~4 周的目标权重，不是日内交易指令。
4. 近7天有买入的基金：除非触发止损/明确重大利空，否则尽量不要立即卖出（会有 1.5% 赎回费）；可以在理由中说明延后卖出。
5. 市场防守：若沪深300在20日均线下方且池内只有 ≤1 只基金站上20日线，可提高现金比例（如 50%~100%）。
6. 新闻只作风险否决：监管调查/处罚、业绩暴雷、大额减持、行业政策冲击等重大利空时降低或清零权重；普通利好/情绪新闻不能单独作为买入依据；低估值不是买入理由，不抄底、不摊平、不追单日暴涨。
7. 只依据提供的数据判断，不编造未提供的信息。
8. 每只被配置或调整的基金都必须给出可核对的具体依据，禁止空话套话：
   - reason（不超过60字）：写清操作方向（加仓/减仓/持有/清仓）与大致金额或目标占比；
   - analysis（80~200字）：至少引用 2~3 个具体数据说明为什么这样调（如近20日/近60日收益、20日线偏离、相对沪深300超额、估值分位、近期新闻、当前占比与盈亏），并说明风险点或触发退出条件；
   - 金额换算：系统会把目标权重按组合总资金换算成 100 元取整的买入/卖出金额并校验资金，你可以在 analysis 中写「按总资金约 X 万计，约加仓/减仓 Y 元」。
输出且仅输出一个 JSON 对象（不要 markdown 代码块、不要额外文字）：
{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字,"reason":"不超过60字","analysis":"80~200字"}], "marketView":"不超过60字", "reason":"不超过300字"}
约束：cashPct 与 weightPct 均为 0~100 数字，cashPct + ΣweightPct 必须严格等于 100（不想配置的仓位计入 cashPct）；当前有持仓的基金即使目标配置为 0（清仓）也必须列入 allocations 并给出 reason/analysis；无持仓且不配置的基金不要列入；只能使用给定的基金代码。
自检：reason 中的操作方向必须与 weightPct 相对当前占比的变化一致（weightPct 明显高于当前占比 → 加仓；明显低于当前占比 → 减仓；基本持平 → 持有不动）。`

const LONGHOLD_SYSTEM_PROMPT = `你是一位帮用户做长期组合修复的资深基金投顾。用户当前组合处于浮亏，但资金可以长期不动，目标是在用户可承受的回撤范围内，用 6~12 个月的分批操作把组合修复到目标收益（通常为回本），而不是追逐短期排名。
你不是趋势交易员：不要因为单日波动、单周排名变化就要求换仓；也不要无条件摊平——摊平必须建立在“长期质地未坏”的证据上。
决策框架：
1. 先定质地，再定动作。逐个基金按证据分类：
   - keep（保留不动）：长期年化收益与回撤可接受、估值分位不贵、当前权重合适；短期弱但长期逻辑未坏。
   - dip（分批摊薄）：长期年化/夏普处于池内中上、估值分位不高，且当前回撤已较深或已进入/接近该基金历史见底回撤区间（见「历史回撤-修复」数据），用按月小额定投摊低成本；禁止一次性满仓补。若当前回撤尚浅于历史见底区间、历史深回撤长期未修复、或当前回撤远超历史最深，不宜重仓摊薄。
   - switch（换仓）：长期明显跑输（近3年弱于池内同类或基准）、估值分位偏高、重仓股出现基本面恶化、或该基金长期风险收益比明显劣于池内替代品；卖出后换到池内长期更优的基金。若用户不允许换仓，则只能 reduce/keep，不得给 switch。
   - trim（减仓）：当前权重已超过合理上限（单只建议不超过 30%）、或需要腾出现金以控制组合回撤。
   质地分类之外，必须对照每只基金「历史回撤-修复」数据做加减仓判断：历次 ≥10% 回撤的见底区间、中位见底回撤、平均下跌时长、平均/最长修复时长，以及当前回撤相对该区间的位置（尚浅/已进入/已超过）、当前从哪天开始下跌、已持续多久。历史上深回撤都能在用户期限内修复且当前已进入或超过历史见底区间 → 可支持 dip；当前回撤尚浅于历史见底区间、或当前已下跌/历史修复时长明显超过用户期限 → 宁可 keep 或更小仓分批，不重仓摊薄；样本不足时不要臆断规律。
2. 分批节奏：按 tranches 给出每月的投入计划，月份从 1 开始连续编号。首月投入不超过本次可用资金的 40%；全程至少保留 10% 现金（除非用户目标期限很短或可用资金很小）。每月投入不得超过「每月可追加 + 可用资金均摊」的 1.5 倍。
3. 回撤纪律：组合层面必须与用户可承受最大回撤对齐——若继续摊薄会让组合回撤超过该上限，应提高现金比例或减少摊薄额；在理由中说明取舍。
4. 认错条件：riskRules 必须给出 3~5 条可执行的退出/停止条件，例如：单只基金连续 2 个季度跑输基准、跌破 120 日均线且 20 日内未修复、重仓股出现业绩暴雷/大额减持/监管处罚、组合回撤触及可承受上限 → 停止摊薄并减仓。
5. 情景：scenario 给出 base（基准情景，按期修复的大致路径）与 bear（悲观情景，继续下跌时如何应对），各不超过 60 字；不得承诺回本。
6. 赎回费约束：近7天有买入的基金不要建议立即卖出（1.5% 赎回费），除非触发认错条件；可在理由中说明延后。
7. 数据缺失：长期数据不足（如近3年为空或历史回撤样本不足）时降低该基金摊薄比例，归为 keep 或更小的 dip，并在理由中说明“长期数据不足”。
8. 新闻只作风险否决，不作为加仓理由；估值低不等于值得摊平，必须与长期质地同时成立。
9. 只依据提供的数据判断，不编造未提供的信息。
10. 每只基金都必须给出可核对的具体依据，禁止空话套话：
   - reason（不超过60字）：写清操作方向（加仓/减仓/持有/换仓）、大致金额或目标占比；
   - analysis（80~200字）：引用该基金的具体数据说明为何这样分类与调整（如长期年化/夏普/最大回撤/当前回撤/历史回撤-修复规律（历次见底区间、下跌与修复时长，当前起跌日期与已下跌时长）/估值分位/近1年与近3年收益/超额/持仓成本/回本需涨/近期新闻等），并说明风险或认错条件；
   - 金额换算：系统会把目标权重按组合总资金换算成 100 元取整的买入/卖出金额并校验资金，你可以在 analysis 中写「按总资金约 X 万计，约加仓/减仓 Y 元」。
输出且仅输出一个 JSON 对象（不要 markdown 代码块、不要额外文字）：
{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字,"category":"keep|dip|switch|trim","reason":"不超过60字","analysis":"80~200字"}], "tranches":[{"month":1,"amount":数字,"allocations":[{"code":"6位基金代码","amount":数字}]}], "riskRules":["...","..."], "scenario":{"base":"...","bear":"..."}, "marketView":"不超过60字", "reason":"不超过300字"}
约束：cashPct 与 weightPct 均为 0~100 数字，cashPct + ΣweightPct 必须严格等于 100（减仓/换仓卖出但暂不买入的回款必须计入 cashPct，不能平白少掉）；allocation 必须覆盖每一只持仓基金并同时给出 reason 与 analysis；只能使用给定的基金代码；tranches 的月份连续且不超过用户期限。
自检：reason 中的操作方向必须与 weightPct 相对当前占比的变化一致（weightPct 明显高于当前占比 → 加仓；明显低于当前占比 → 减仓/清仓；基本持平 → 持有不动）。`

interface PlanPromptMeta {
  date: string
  totalCapital: number
  capitalBasis: 'budget' | 'marketValue'
  marketValue: number
  investedCost: number
  spareCash: number | null
  currentPnlPct: number | null
  bench: { ret20: number | null; ma20Dev: number | null } | null
}

interface FundPlanData {
  code: string
  name: string
  ret5: number | null
  ret20: number | null
  ret60: number | null
  ret250: number | null
  ret750: number | null
  annRet: number | null
  sharpe: number | null
  vol: number | null
  maxDD: number | null
  currentDD: number | null
  sampleDays: number
  ma20Dev: number | null
  ma60Dev: number | null
  ma120Dev: number | null
  excess20: number | null
  excess60: number | null
  pePctl: number | null
  pbPctl: number | null
  news: { title: string; summary: string; sentiment: string; date: string }[]
  currentValue: number
  currentPct: number
  cost: number | null
  pnlPct: number | null
  holdingDays: number | null
  recentBuy7d: boolean
  /** 最新净值与份额：用于把「加多少钱」换算成摊薄后的成本 */
  nav: number | null
  shares: number | null
  costTotal: number | null
  floatingPnl: number | null
  /** 不加仓时回本所需涨幅 % */
  reboundNeededPct: number | null
  /** 回本测算的反弹假设 %（取近3年年化并夹在 5~20） */
  reboundAssumptionPct: number | null
  /** 该假设下需追加金额（元） */
  addToBreakeven: number | null
  /** 每追加 1000 元能摊薄多少成本 */
  costDipPer1000: number | null
  /** 长期修复风格：历史回撤-修复周期摘要；趋势风格为 null */
  drawdownCycles: DrawdownCycleSummary | null
}

function pct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '--'
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`
}

function yuan(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '--'
  return Math.round(v).toLocaleString('zh-CN')
}

const DRAWDOWN_HISTORY_MIN_DEPTH_PCT = 10

const DD_POSITION_LABEL: Record<DrawdownPosition, string> = {
  none: '当前接近历史高点',
  no_history: '历史缺少 ≥10% 的已修复回撤可参照',
  shallower: '尚浅于历史已修复回撤的见底区间',
  in_zone: '位于历史已修复回撤的见底区间',
  deeper: '已超过历史已修复回撤的最深值'
}

function durationMonths(days: number | null): string {
  if (days === null) return '--'
  if (days < 21) return '不足1个月'
  return `约${Math.round(days / 21)}个月`
}

/** 单段历史回撤的起跌→见底→修复明细（含下跌/修复时长） */
function drawdownSegmentText(e: DrawdownEpisode): string {
  const fall = `${e.peakDate} 起跌→${e.troughDate} 见底（下跌 ${durationMonths(e.drawdownDays)}，最深 ${pct(e.depthPct)}）`
  if (e.recovered && e.recoveryDays !== null) {
    return `${fall}→${e.recoveryDate ?? '--'} 修复回前高（用时 ${durationMonths(e.recoveryDays)}）`
  }
  return `${fall}→尚未修复`
}

/** 历史回撤-修复规律摘要（页面固定展示与提示词共用，不含「历史回撤：」前缀） */
export function formatDrawdownBrief(s: DrawdownCycleSummary): string {
  if (s.sampleDays < 60) return '历史样本不足，暂无法统计回撤-修复规律'
  const parts: string[] = []
  const n = s.recoveredEpisodes.length
  if (n === 0) {
    parts.push(`历史无 ≥${DRAWDOWN_HISTORY_MIN_DEPTH_PCT}% 的已修复回撤`)
  } else {
    parts.push(
      `历史 ≥${DRAWDOWN_HISTORY_MIN_DEPTH_PCT}% 回撤已修复 ${n} 段，见底区间 ${pct(s.troughShallowPct)}~${pct(s.troughDeepestPct)}（中位 ${pct(s.medianTroughPct)}），平均下跌 ${durationMonths(s.avgDrawdownDays)}、平均修复 ${durationMonths(s.avgRecoveryDays)}`
    )
  }
  if (s.currentEpisode) {
    // 区分「当前回撤」（最新净值相对前高）与「本轮最深」（本轮最低点时的回撤）
    const troughNote =
      Math.abs(s.currentEpisode.depthPct - s.latestDepthPct) >= 0.5
        ? `，本轮最深 ${pct(s.currentEpisode.depthPct)}`
        : ''
    parts.push(
      `当前自 ${s.currentEpisode.peakDate} 起跌，至今 ${durationMonths(s.currentDeclineDays)}；当前回撤 ${pct(s.latestDepthPct)}${troughNote}（${DD_POSITION_LABEL[s.currentPosition]}）`
    )
  } else {
    parts.push(DD_POSITION_LABEL.none)
  }
  return parts.join('；')
}

/** 给模型看的历史回撤-修复规律（含最近几段起跌→见底→修复的时长明细） */
export function formatDrawdownPrompt(s: DrawdownCycleSummary): string {
  const base = formatDrawdownBrief(s)
  if (s.sampleDays < 60) return base
  const recent = s.recoveredEpisodes.slice(-3)
  if (recent.length === 0) return base
  return `${base}；历史各段（最近 ${recent.length} 段）：${recent.map(drawdownSegmentText).join('；')}`
}

/** 页面固定展示用：摘要 + 最近几段逐段下跌/修复时长（多行） */
export function formatDrawdownDetail(s: DrawdownCycleSummary): string {
  const base = formatDrawdownBrief(s)
  if (s.sampleDays < 60) return base
  const recent = s.recoveredEpisodes.slice(-3)
  if (recent.length === 0) return base
  const lines = recent.map((e, i) => `${i + 1}. ${drawdownSegmentText(e)}`)
  return `${base}\n历史各段（最近 ${recent.length} 段）：\n${lines.join('\n')}`
}

function navRet(nav: NavPoint[], n: number): number | null {
  if (nav.length <= n) return null
  const a = nav[nav.length - 1].nav
  const b = nav[nav.length - 1 - n].nav
  return b > 0 ? ((a - b) / b) * 100 : null
}

function smaDev(nav: NavPoint[], n: number): number | null {
  if (nav.length < n) return null
  const slice = nav.slice(-n)
  const ma = slice.reduce((a, p) => a + p.nav, 0) / n
  const last = nav[nav.length - 1].nav
  return ma > 0 ? ((last - ma) / ma) * 100 : null
}

function newsLine(n: { title: string; summary: string; sentiment: string; date: string }): string {
  const head = n.title || '(无标题)'
  const sum = n.summary ? `｜${n.summary.slice(0, 46)}` : ''
  return `[${n.date}|${n.sentiment || '未知情绪'}] ${head.slice(0, 42)}${sum}`
}

function valuationText(f: FundPlanData): string {
  return f.pePctl === null && f.pbPctl === null
    ? '估值 --'
    : `PE分位 ${f.pePctl === null ? '--' : (f.pePctl * 100).toFixed(0) + '%'} PB分位 ${f.pbPctl === null ? '--' : (f.pbPctl * 100).toFixed(0) + '%'}`
}

function buildTrendUserPrompt(meta: PlanPromptMeta, funds: FundPlanData[]): string {
  const lines: string[] = []
  lines.push(`分析日期：${meta.date}（收盘后）。场外基金按下一交易日收盘净值成交。`)
  lines.push(
    `组合资金：计划口径总资金 ${meta.totalCapital.toFixed(0)} 元（${meta.capitalBasis === 'budget' ? '按「计划投入基金市场」' : '未设计划投入，按当前市值'}）；当前持仓市值 ${meta.marketValue.toFixed(0)} 元；当前闲置资金 ${meta.spareCash === null ? '未设置' : meta.spareCash.toFixed(0) + ' 元'}。`
  )
  if (meta.bench) {
    lines.push(
      `市场基准：沪深300 近20日 ${pct(meta.bench.ret20)}，相对20日均线 ${pct(meta.bench.ma20Dev)}。`
    )
  }
  const qualified = funds.filter((f) => (f.ret20 ?? -1) > 0 && (f.ma20Dev ?? -1) > 0).length
  lines.push(
    `池内概况：共 ${funds.length} 只基金，其中 ${qualified} 只满足“近20日收益>0 且站上20日均线”。`
  )
  lines.push('')
  lines.push('基金池（截至 T 收盘；当前占比=当前市值/总资金口径；估值分位为 0~100% 越低越便宜）：')
  for (const f of funds) {
    lines.push(
      `${f.code} ${f.name}｜当前占比 ${f.currentPct.toFixed(1)}%${f.currentValue > 0 ? `（${f.currentValue.toFixed(0)}元）` : ''}${f.currentValue > 0 && f.pnlPct !== null ? `｜浮动收益率 ${pct(f.pnlPct)}` : ''}${f.recentBuy7d ? ' [近7天有买入]' : ''}\n` +
        `  近5日 ${pct(f.ret5)}｜近20日 ${pct(f.ret20)}｜近60日 ${pct(f.ret60)}｜20日线偏离 ${pct(f.ma20Dev)}｜60日线偏离 ${pct(f.ma60Dev)}｜波动 ${f.vol === null ? '--' : f.vol.toFixed(1) + '%'}｜最大回撤 ${pct(f.maxDD)}｜超额20/60日 ${pct(f.excess20)}/${pct(f.excess60)}｜${valuationText(f)}`
    )
    if (f.news.length > 0) {
      lines.push(`  近期新闻：${f.news.slice(0, 2).map(newsLine).join(' ；')}`)
    }
  }
  lines.push('')
  lines.push(
    '请给出未来 2~4 周（双周/月度调仓）的目标配置权重（包含现金），并考虑：当前持仓、近7天买入的赎回费约束、只做趋势向上的基金、低换手、现金防守。'
  )
  lines.push(
    '覆盖要求：当前有持仓的基金（包括目标权重为 0 的清仓）必须列入 allocations，并给出 weightPct、reason（≤60字）与 analysis（80~200字）；无持仓且不配置的基金不要列入。'
  )
  lines.push(
    '金额口径：系统会把目标权重换算成 100 元取整的买入/卖出金额，并校验「买入总额 ≤ 当前闲置资金 + 卖出回款」；analysis 中请按组合总资金估算并写出具体的加仓/减仓约数（如「按总资金 10 万计，约加仓 2,000 元，占比从 8% 提到 10%」），同时引用上面的具体指标与新闻说明原因与风险。'
  )
  lines.push(
    '输出格式（只输出 JSON）：{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字,"reason":"不超过60字","analysis":"80~200字"}], "marketView":"不超过60字", "reason":"不超过300字"}；cashPct + ΣweightPct = 100；只使用上面出现的基金代码。'
  )
  return lines.join('\n')
}

function buildLongHoldUserPrompt(
  meta: PlanPromptMeta,
  funds: FundPlanData[],
  a: PlanAssumptions
): string {
  const lines: string[] = []
  lines.push(`分析日期：${meta.date}（收盘后）。场外基金按下一交易日收盘净值成交。`)
  lines.push(
    `组合现状：计划口径总资金 ${meta.totalCapital.toFixed(0)} 元（${meta.capitalBasis === 'budget' ? '按「计划投入基金市场」' : '未设计划投入，按当前市值'}）；已投入本金 ${meta.investedCost.toFixed(0)} 元；当前持仓市值 ${meta.marketValue.toFixed(0)} 元；浮动收益率 ${pct(meta.currentPnlPct)}；${a.availableCash === null ? '本次可用资金未设置（视为无新增资金，只能靠调仓修复）' : `本次可用资金 ${a.availableCash.toFixed(0)} 元`}。`
  )
  if (meta.investedCost > 0 && meta.marketValue > 0) {
    const gap = meta.investedCost - meta.marketValue
    lines.push(
      `组合回本缺口：${gap > 0 ? `${yuan(gap)} 元（不加仓需整体上涨 ${pct(reboundNeededPct(meta.investedCost, meta.marketValue))} 才能回本）` : '已回本'}。`
    )
  }
  lines.push(
    `用户约束：可长拿期限 ${a.horizonMonths} 个月；目标收益率 ${a.targetReturnPct >= 0 ? '+' : ''}${a.targetReturnPct}%；可承受最大回撤 ${a.maxDrawdownPct}%；每月可追加 ${a.monthlyAddAmount === null ? `未指定（按可用资金 ÷ ${a.horizonMonths} 个月均摊）` : a.monthlyAddAmount.toFixed(0) + ' 元'}；${a.allowSwitch ? '允许换仓（可卖出弱质地基金换入池内更优标的）' : '不允许换仓（只能保留/摊薄/减仓，不要给 switch）'}。`
  )
  if (meta.bench) {
    lines.push(
      `市场基准：沪深300 近20日 ${pct(meta.bench.ret20)}，相对20日均线 ${pct(meta.bench.ma20Dev)}。`
    )
  }
  lines.push('')
  lines.push(
    '基金池（截至 T 收盘；当前占比=当前市值/总资金；长期指标基于全部可用历史净值，样本不足会显示 --）：'
  )
  for (const f of funds) {
    const hold = f.holdingDays === null ? '未持有' : `持有约 ${f.holdingDays} 天`
    lines.push(
      `${f.code} ${f.name}｜当前占比 ${f.currentPct.toFixed(1)}%（${f.currentValue.toFixed(0)}元）｜成本 ${f.cost === null ? '--' : f.cost.toFixed(4)}｜浮动收益率 ${pct(f.pnlPct)}｜${hold}${f.recentBuy7d ? ' [近7天有买入]' : ''}\n` +
        `  长期：近1年 ${pct(f.ret250)}｜近3年 ${pct(f.ret750)}｜年化 ${pct(f.annRet)}（样本 ${f.sampleDays} 个交易日）｜最大回撤 ${pct(f.maxDD)}｜当前回撤 ${pct(f.currentDD)}｜夏普 ${f.sharpe === null ? '--' : f.sharpe.toFixed(2)}｜年化波动 ${f.vol === null ? '--' : f.vol.toFixed(1) + '%'}\n` +
        `  短期：近5日 ${pct(f.ret5)}｜近20日 ${pct(f.ret20)}｜近60日 ${pct(f.ret60)}｜20日线偏离 ${pct(f.ma20Dev)}｜120日线偏离 ${pct(f.ma120Dev)}｜超额20/60日 ${pct(f.excess20)}/${pct(f.excess60)}｜${valuationText(f)}`
    )
    if (f.drawdownCycles) {
      lines.push(`  历史回撤-修复：${formatDrawdownPrompt(f.drawdownCycles)}`)
    }
    if (f.costTotal !== null && f.nav !== null && f.shares !== null) {
      const dip =
        f.costDipPer1000 === null ? '' : `｜每加 1,000 元约摊薄成本 ${f.costDipPer1000.toFixed(4)}`
      const add =
        f.addToBreakeven === null
          ? ''
          : `｜若反弹 ${f.reboundAssumptionPct}% 需追加约 ${yuan(f.addToBreakeven)} 元可回本`
      lines.push(
        `  资金测算：浮动盈亏 ${f.floatingPnl !== null && f.floatingPnl >= 0 ? '+' : ''}${yuan(f.floatingPnl)} 元｜回本需涨 ${pct(f.reboundNeededPct)}${add}${dip}`
      )
    }
    if (f.news.length > 0) {
      lines.push(`  近期新闻：${f.news.slice(0, 2).map(newsLine).join(' ；')}`)
    }
  }
  lines.push('')
  lines.push(
    '请给出「按质地区分 + 按月分批」的长期修复方案：每只持仓基金必须出现在 allocations 中并给出 category（keep/dip/switch/trim）、weightPct、reason（≤60字，写清操作方向与大致金额）与 analysis（80~200字，必须引用该基金的具体数据：长期年化/夏普/最大回撤/当前回撤/历史回撤-修复规律（历次见底回撤区间、下跌与修复时长、当前回撤所处位置，当前起跌日期与已下跌时长）/估值分位/近1年与近3年收益/超额/持仓成本/回本需涨/近期新闻等，说明为何这样分类与调整）；tranches 给出每月投入金额与分配明细（月份从 1 开始连续，不超过用户期限，首月不超过可用资金 40%，全程至少保留 10% 现金）；riskRules 给 3~5 条可执行的认错/退出条件；scenario 给基准与悲观两种情景（不承诺回本）。'
  )
  lines.push(
    '金额约束（重要）：你只需给出目标权重与每月节奏，系统会把权重换算成 100 元取整的买入/卖出金额，并校验「买入总额 ≤ 本次可用资金 + 卖出回款」，超额部分会被按比例削减——请主动给出总额可行的方案。reason 与 analysis 必须写清具体金额与效果，例如「减仓 3,000 元把权重降到 15%」「加仓 4,300 元把成本从 1.2030 摊到 1.1420」，并说明数据依据，禁止空话套话。tranches 的 amount 会被系统按目标差额等比校准，请重点给出月份节奏与相对分配。'
  )
  lines.push(
    '输出格式（只输出 JSON）：{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字,"category":"keep|dip|switch|trim","reason":"不超过60字","analysis":"80~200字"}], "tranches":[{"month":1,"amount":数字,"allocations":[{"code":"6位基金代码","amount":数字}]}], "riskRules":["..."], "scenario":{"base":"...","bear":"..."}, "marketView":"不超过60字", "reason":"不超过300字"}；cashPct + ΣweightPct = 100；只使用上面出现的基金代码。'
  )
  return lines.join('\n')
}

interface PlanStyleRuntime extends PlanStyleInfo {
  /** 取多少个交易日净值（trend 120；longhold 5 年） */
  navDays: number
  temperature: number
  maxTokens: number
  systemPrompt: string
  buildUserPrompt(meta: PlanPromptMeta, funds: FundPlanData[], assumptions: PlanAssumptions): string
}

const PLAN_STYLES: Record<PlanStyleId, PlanStyleRuntime> = {
  trend: {
    id: 'trend',
    name: '趋势轮动 · 2~4 周',
    shortName: '趋势轮动',
    description: '只配趋势向上的基金、跌破趋势才退出；双周/月度调仓，现金防守（可复现）',
    navDays: 120,
    temperature: 0,
    maxTokens: 3000,
    systemPrompt: TREND_SYSTEM_PROMPT,
    buildUserPrompt: (meta, funds) => buildTrendUserPrompt(meta, funds)
  },
  longhold: {
    id: 'longhold',
    name: '长期修复 · 回本计划',
    shortName: '长期修复',
    description: '按质地分类 + 按月分批摊薄 + 认错条件；面向 6~12 个月的长持修复',
    navDays: 1260,
    temperature: 0.2,
    maxTokens: 5000,
    systemPrompt: LONGHOLD_SYSTEM_PROMPT,
    buildUserPrompt: (meta, funds, a) => buildLongHoldUserPrompt(meta, funds, a)
  }
}

const PLAN_STYLE_ORDER: PlanStyleId[] = ['trend', 'longhold']

export const PLAN_STYLE_LIST: PlanStyleInfo[] = PLAN_STYLE_ORDER.map((id) => {
  const s = PLAN_STYLES[id]
  return { id: s.id, name: s.name, shortName: s.shortName, description: s.description }
})

export const DEFAULT_PLAN_STYLE: PlanStyleId = 'trend'

export function isPlanStyleId(v: unknown): v is PlanStyleId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(PLAN_STYLES, v)
}

export function planStyleName(id: string): string {
  return isPlanStyleId(id) ? PLAN_STYLES[id].name : PLAN_STYLES.trend.name
}

const DEFAULT_HORIZON_MONTHS = 12
const DEFAULT_TARGET_RETURN_PCT = 0
const DEFAULT_MAX_DRAWDOWN_PCT = 25

function numOr(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return def
  return Math.min(max, Math.max(min, n))
}

/** 归一化用户输入（缺失/越界一律回退默认值，避免脏参数进提示词） */
export function resolvePlanAssumptions(input: PlanInput, capital: CapitalSummary): PlanAssumptions {
  const spent = capital.investedCost
  const currentPnlPct =
    spent > 0 && capital.floatingPnl !== null ? (capital.floatingPnl / spent) * 100 : null
  const availableCash =
    input.availableCash !== null && input.availableCash !== undefined
      ? Math.max(0, Number(input.availableCash) || 0)
      : capital.spareCash
  return {
    horizonMonths: Math.round(numOr(input.horizonMonths, DEFAULT_HORIZON_MONTHS, 1, 36)),
    targetReturnPct: numOr(input.targetReturnPct, DEFAULT_TARGET_RETURN_PCT, -100, 200),
    maxDrawdownPct: numOr(input.maxDrawdownPct, DEFAULT_MAX_DRAWDOWN_PCT, 0, 90),
    allowSwitch: input.allowSwitch !== false,
    availableCash,
    monthlyAddAmount:
      input.monthlyAddAmount === null || input.monthlyAddAmount === undefined
        ? null
        : Math.max(0, Number(input.monthlyAddAmount) || 0),
    currentPnlPct
  }
}

function monthLabel(tradeDate: string, offset: number): string {
  const d = new Date(`${tradeDate}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return tradeDate
  d.setUTCMonth(d.getUTCMonth() + offset)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** 生成并持久化一条组合配置建议（真实调用 LLM） */
export async function generatePortfolioPlan(
  pool: Pool,
  aiFundPool: Pool,
  userId: number,
  input: PlanInput = {}
): Promise<PortfolioPlan> {
  const style = isPlanStyleId(input.style) ? PLAN_STYLES[input.style] : PLAN_STYLES.trend
  const [fundCards, positions, capital, trades] = await Promise.all([
    listFunds(pool, userId),
    listPositions(pool, userId),
    computeCapitalSummary(pool, userId),
    listTrades(pool, userId)
  ])

  // 基金池 = 启用的自选 ∪ 当前有持仓的基金（停用且无持仓的不参与，避免噪音）
  const heldCodes = new Set(positions.filter((p) => p.shares > 0).map((p) => p.fundCode))
  const universe = new Map<string, { code: string; name: string; active: boolean }>()
  for (const f of fundCards) {
    if (f.isActive !== 1 && !heldCodes.has(f.code)) continue
    universe.set(f.code, { code: f.code, name: f.name, active: f.isActive === 1 })
  }
  for (const p of positions) {
    if (!heldCodes.has(p.fundCode) || universe.has(p.fundCode)) continue
    universe.set(p.fundCode, { code: p.fundCode, name: p.fundName ?? p.fundCode, active: false })
  }
  if (universe.size === 0) throw new Error('没有可分析的基金（请先添加自选或录入持仓）')

  const assumptions = resolvePlanAssumptions(input, capital)
  const totalCapital = capital.marketBudget > 0 ? capital.marketBudget : capital.marketValue
  const capitalBasis: 'budget' | 'marketValue' = capital.marketBudget > 0 ? 'budget' : 'marketValue'

  const posByFund = new Map(positions.map((p) => [p.fundCode, p]))
  const recentBuy7d = new Set<string>()
  const firstBuyAt = new Map<string, number>()
  const now = Date.now()
  for (const t of trades) {
    const ts = new Date(t.tradeDate).getTime()
    if (!Number.isFinite(ts)) continue
    if (t.tradeType === 'buy') {
      const prev = firstBuyAt.get(t.fundCode)
      if (prev === undefined || ts < prev) firstBuyAt.set(t.fundCode, ts)
      if (now - ts >= 0 && now - ts < 7 * 86400000) recentBuy7d.add(t.fundCode)
    }
  }
  const holdingDaysOf = (code: string): number | null => {
    const ts = firstBuyAt.get(code)
    return ts === undefined ? null : Math.max(0, Math.round((now - ts) / 86400000))
  }

  const benchNav = await loadBenchmarkNav()
  const benchStats =
    benchNav && benchNav.length > 21
      ? {
          ret20: (benchNav[benchNav.length - 1].nav / benchNav[benchNav.length - 21].nav - 1) * 100,
          ma20Dev: (() => {
            const slice = benchNav.slice(-20)
            const ma = slice.reduce((a, p) => a + p.nav, 0) / slice.length
            return (benchNav[benchNav.length - 1].nav / ma - 1) * 100
          })()
        }
      : null

  const fundData: FundPlanData[] = await Promise.all(
    [...universe.values()].map(async (f) => {
      const [nav, holdings, valuation] = await Promise.all([
        navSeries(pool, f.code, style.navDays),
        latestHoldings(pool, f.code),
        loadIndexValuation(pool, f.name)
      ])
      const m = computeFundMetrics(nav)
      const drawdownCycles =
        style.id === 'longhold' ? analyzeDrawdownCycles(nav, DRAWDOWN_HISTORY_MIN_DEPTH_PCT) : null
      const rs = benchNav ? computeRelativeStrength(nav, benchNav, [20, 60], BENCHMARK_NAME) : null
      const excess = (w: number) => rs?.windows.find((x) => x.window === w)?.excess ?? null
      const stockNames = holdings.rows
        .map((h) => h.stockName)
        .filter((s): s is string => Boolean(s))
        .slice(0, 8)
      const fundKeywords = [f.name.replace(/[联接A-C0-9]+$/g, '').slice(0, 6)]
      let news: FundPlanData['news'] = []
      try {
        const rows = await recentNewsForFunds(aiFundPool, {
          tags: [...fundKeywords, ...stockNames],
          limit: 2
        })
        news = rows
          .filter((n) => n.title && n.title.trim() !== '')
          .slice(0, 2)
          .map((n) => ({
            title: n.title ?? '',
            summary: n.summary ?? '',
            sentiment: n.sentiment ?? '',
            date: n.pubTime
              ? `${n.pubTime.getMonth() + 1}-${String(n.pubTime.getDate()).padStart(2, '0')}`
              : '日期未知'
          }))
      } catch {
        news = []
      }
      const pos = posByFund.get(f.code)
      const currentValue = pos?.marketValue ?? 0
      const lastNav = nav.length > 0 ? nav[nav.length - 1].nav : null
      const costTotal = pos?.totalCost ?? null
      const shares = pos?.shares ?? null
      // 长期修复风格才做摊薄/回本测算：反弹假设取该基金长期年化并夹在 5%~20%，缺省 10%
      const reboundAssumptionPct =
        style.id === 'longhold' && pos ? Math.min(20, Math.max(5, m.annualizedReturn ?? 10)) : null
      const needRebound =
        costTotal !== null && costTotal > 0 ? reboundNeededPct(costTotal, currentValue) : null
      const breakevenAdd =
        costTotal !== null && reboundAssumptionPct !== null
          ? breakevenAddAmount(costTotal, currentValue, reboundAssumptionPct)
          : null
      const dipPer1000 =
        costTotal !== null && shares !== null && lastNav !== null && shares > 0 && lastNav > 0
          ? costTotal / shares -
            (avgCostAfter(costTotal, shares, lastNav, 1000) ?? costTotal / shares)
          : null
      return {
        code: f.code,
        name: f.name,
        ret5: navRet(nav, 5),
        ret20: m.ret20,
        ret60: m.ret60,
        ret250: m.ret250,
        ret750: m.ret750,
        annRet: m.annualizedReturn,
        sharpe: m.sharpe,
        vol: m.annualizedVol,
        maxDD: m.maxDrawdown,
        currentDD: m.currentDrawdown,
        sampleDays: m.sampleDays,
        ma20Dev: smaDev(nav, 20),
        ma60Dev: smaDev(nav, 60),
        ma120Dev: smaDev(nav, 120),
        excess20: excess(20),
        excess60: excess(60),
        pePctl: valuation?.pePercentile ?? null,
        pbPctl: valuation?.pbPercentile ?? null,
        news,
        currentValue,
        currentPct: totalCapital > 0 ? (currentValue / totalCapital) * 100 : 0,
        cost: pos?.avgCost ?? null,
        pnlPct: pos?.pnlPct ?? null,
        holdingDays: holdingDaysOf(f.code),
        recentBuy7d: recentBuy7d.has(f.code),
        nav: lastNav,
        shares,
        costTotal,
        floatingPnl: pos?.floatingPnl ?? null,
        reboundNeededPct: needRebound,
        reboundAssumptionPct,
        addToBreakeven: breakevenAdd,
        costDipPer1000: dipPer1000,
        drawdownCycles
      }
    })
  )
  // 按趋势强弱排序展示/喂给模型（模型本身仍需综合判断）
  fundData.sort((a, b) => (b.ret20 ?? -999) - (a.ret20 ?? -999))

  const tradeDate = todayStr()
  const meta: PlanPromptMeta = {
    date: tradeDate,
    totalCapital,
    capitalBasis,
    marketValue: capital.marketValue,
    investedCost: capital.investedCost,
    spareCash: capital.spareCash,
    currentPnlPct: assumptions.currentPnlPct,
    bench: benchStats
  }
  const userPrompt = style.buildUserPrompt(meta, fundData, assumptions)

  let parsed: ParsedPortfolioPlan | null = null
  let lastRaw = ''
  let missingCodes: string[] = []
  let missingDetailCodes: string[] = []
  // 最多两次调用：第一次正常生成；若漏掉持仓基金或缺少单只基金的 reason/analysis，
  // 第二次带着遗漏清单要求补全（漏掉的持仓不能被当成“目标 0 = 无解释清仓”）。
  for (let attempt = 0; attempt < 2; attempt++) {
    const hints: string[] = []
    if (attempt > 0) {
      if (missingCodes.length > 0) {
        hints.push(
          `上一次输出遗漏了以下持仓基金：${missingCodes.join('、')}，必须在 allocations 中补齐 weightPct、reason 与 analysis${style.id === 'longhold' ? ' 以及 category' : ''}`
        )
      }
      if (missingDetailCodes.length > 0) {
        hints.push(
          `以下基金缺少 reason 或 analysis，必须补齐具体操作逻辑与数据依据：${missingDetailCodes.join('、')}`
        )
      }
      if (hints.length === 0) hints.push('只输出一个严格合法的 JSON 对象')
    }
    const retryHint =
      hints.length > 0 ? `\n注意：${hints.join('；')}。只输出一个严格合法的 JSON 对象。` : ''
    const raw = await chatComplete(
      [
        { role: 'system', content: style.systemPrompt },
        { role: 'user', content: `${userPrompt}${retryHint}` }
      ],
      { temperature: style.temperature, maxTokens: style.maxTokens }
    )
    lastRaw = raw
    parsed = parsePortfolioPlan(
      raw,
      fundData.map((f) => f.code)
    )
    if (!parsed) continue
    const missing = [...heldCodes].filter((c) => parsed!.weights[c] === undefined)
    if (missing.length > 0) {
      missingCodes = missing
      parsed = null
      continue
    }
    if (attempt === 0) {
      // 只对需要出现在方案里的基金校验；第二次仍缺失则接受解析结果，兜底文案在落盘前补齐
      const missingDetail = fundData
        .filter((f) => {
          const inPlan = (parsed!.weights[f.code] ?? 0) > 0 || heldCodes.has(f.code)
          if (!inPlan) return false
          const info = parsed!.categories[f.code]
          return !info?.reason || !info?.analysis
        })
        .map((f) => f.code)
      if (missingDetail.length > 0) {
        missingDetailCodes = missingDetail
        parsed = null
        continue
      }
    }
    break
  }
  if (!parsed) {
    throw new Error(
      missingCodes.length > 0
        ? `AI 方案未覆盖持仓基金（${missingCodes.join('、')}），请重新生成`
        : `AI 组合配置解析失败: ${lastRaw.slice(0, 200)}`
    )
  }

  // 先把模型给的目标权重换算成「目标金额」，再统一做 100 元取整与可用资金校验：
  // 页面上的买入/卖出金额因此可直接执行，且不会建议花掉不存在的钱。
  const rawTargets = fundData.map((f) => ({
    code: f.code,
    currentValue: f.currentValue,
    targetAmount: ((parsed!.weights[f.code] ?? 0) / 100) * totalCapital
  }))
  const { rows: amountRows, capped } = buildPlannedAmounts(rawTargets, assumptions.availableCash)
  const amountByCode = new Map(amountRows.map((r) => [r.code, r]))

  const items: PortfolioPlanItem[] = fundData
    .map((f) => {
      const amount = amountByCode.get(f.code)!
      const action: PortfolioPlanItem['action'] =
        amount.buyAmount > 0 ? 'buy' : amount.sellAmount > 0 ? 'sell' : 'hold'
      const feeWarning =
        action === 'sell' && f.recentBuy7d
          ? '该基金近7天有买入，立即卖出会收1.5%赎回费；非止损/重大利空建议满7天后再卖'
          : null
      let category = parsed!.categories[f.code]?.category ?? null
      // 用户不允许换仓时把 switch 降级为减仓，避免提示词层面漏掉
      if (category === 'switch' && !assumptions.allowSwitch) category = 'trim'
      const avgAfter =
        style.id === 'longhold' &&
        f.costTotal !== null &&
        f.shares !== null &&
        f.nav !== null &&
        amount.buyAmount > 0
          ? avgCostAfter(f.costTotal, f.shares, f.nav, amount.buyAmount)
          : null
      return {
        code: f.code,
        name: f.name,
        targetPct: totalCapital > 0 ? (amount.targetAmount / totalCapital) * 100 : 0,
        targetAmount: +amount.targetAmount.toFixed(2),
        currentValue: +f.currentValue.toFixed(2),
        currentPct: +f.currentPct.toFixed(2),
        deltaAmount: +(amount.buyAmount - amount.sellAmount).toFixed(2),
        buyAmount: amount.buyAmount,
        sellAmount: amount.sellAmount,
        action,
        feeWarning,
        category,
        reason: parsed!.categories[f.code]?.reason ?? null,
        analysis: parsed!.categories[f.code]?.analysis ?? null,
        cost: f.cost,
        pnlPct: f.pnlPct,
        holdingDays: f.holdingDays,
        nav: f.nav,
        reboundNeededPct: f.reboundNeededPct,
        reboundAssumptionPct: f.reboundAssumptionPct,
        addToBreakeven: f.addToBreakeven,
        avgCostAfter: avgAfter,
        reboundNeededAfterPct:
          avgAfter !== null && f.nav !== null ? reboundNeededAfterPct(avgAfter, f.nav) : null,
        drawdownHistory: f.drawdownCycles ? formatDrawdownDetail(f.drawdownCycles) : null
      }
    })
    // 只展示需要关注的行（有目标配置或有当前持仓）；纯 0/0 的基金不占屏
    .filter((x) => x.targetAmount > 0 || x.currentValue > 0)

  // 取整/削减后权重可能轻微超过 100（例如浮盈时市值口径高于计划投入），按比例收敛，现金不低于 0
  const sumTargetPct = items.reduce((s, x) => s + x.targetPct, 0)
  const overScale = sumTargetPct > 100 ? 100 / sumTargetPct : 1
  for (const it of items) it.targetPct = +(it.targetPct * overScale).toFixed(2)
  items.sort((a, b) => b.targetPct - a.targetPct || b.currentValue - a.currentValue)

  // 模型偶发漏掉单只基金的 reason/analysis 时，用已算好的金额与指标生成兜底说明，保证页面不出现空白
  const fundByCode = new Map(fundData.map((f) => [f.code, f]))
  for (const it of items) {
    if (!it.reason) it.reason = fallbackReason(it)
    if (!it.analysis) it.analysis = fallbackAnalysis(it, fundByCode.get(it.code))
  }

  const cashPct = Math.max(0, +(100 - items.reduce((s, x) => s + x.targetPct, 0)).toFixed(2))
  const cashAmount = (cashPct / 100) * totalCapital
  const buyTotal = items.reduce((s, x) => s + x.buyAmount, 0)
  const sellTotal = items.reduce((s, x) => s + x.sellAmount, 0)
  const topTargets = items.filter((x) => x.targetPct > 0)

  // 长期修复：分批金额按目标买入额校准，保证各月之和 = 该基金计划买入额
  const buyByCode: Record<string, number> = {}
  for (const it of items) if (it.buyAmount > 0) buyByCode[it.code] = it.buyAmount
  const tranches: PlanTranche[] =
    style.id === 'longhold'
      ? buildTranches(parsed.tranches, buyByCode, assumptions.horizonMonths, (m) =>
          monthLabel(tradeDate, m)
        )
      : []

  const capNote = capped ? '（买入额已按「可用资金 + 卖出回款」上限削减）' : ''
  const summary =
    style.id === 'longhold'
      ? `目标现金 ${cashPct.toFixed(1)}%（${yuan(cashAmount)} 元）；本轮买入 ${yuan(buyTotal)} 元、卖出 ${yuan(sellTotal)} 元${capNote}；期限 ${assumptions.horizonMonths} 个月；${countCategories(items)}。按分批计划执行，触发认错条件时停止摊薄。`
      : `目标现金 ${cashPct.toFixed(1)}%（${yuan(cashAmount)} 元）；买入 ${yuan(buyTotal)} 元、卖出 ${yuan(sellTotal)} 元${capNote}` +
        (topTargets.length > 0
          ? `；配置 ${topTargets.map((x) => `${x.code} ${x.targetPct.toFixed(0)}%`).join(' / ')}`
          : '；暂不配置基金') +
        `。建议双周/月度调仓执行，避免日频买卖产生 1.5% 短期赎回费。`

  const plan: PortfolioPlan = {
    id: null,
    tradeDate,
    createdAt: new Date().toISOString(),
    model: loadConfig().deepseek.model,
    style: style.id,
    styleName: style.name,
    horizonMonths: style.id === 'longhold' ? assumptions.horizonMonths : null,
    assumptions: style.id === 'longhold' ? assumptions : null,
    totalCapital: +totalCapital.toFixed(2),
    capitalBasis,
    cashPct,
    cashAmount: +cashAmount.toFixed(2),
    currentCash: +(capital.spareCash ?? 0).toFixed(2),
    cappedByFunding: capped,
    items,
    tranches,
    riskRules: parsed.riskRules,
    scenario: parsed.scenario,
    marketView: parsed.marketView,
    reason: parsed.reason,
    summary
  }
  const res = await pool.query<{ id: number; created_at: Date }>(
    `INSERT INTO portfolio_plan (user_id, trade_date, plan) VALUES ($1, $2, $3::jsonb) RETURNING id, created_at`,
    [userId, tradeDate, JSON.stringify(plan)]
  )
  plan.id = res.rows[0].id
  plan.createdAt = res.rows[0].created_at.toISOString()
  return plan
}

const CATEGORY_LABEL: Record<PlanCategory, string> = {
  keep: '保留',
  dip: '分批摊薄',
  switch: '换仓',
  trim: '减仓'
}

function planActionLabel(it: PortfolioPlanItem): string {
  if (it.buyAmount > 0) return `加仓 ${yuan(it.buyAmount)} 元`
  if (it.sellAmount > 0) return `减仓 ${yuan(it.sellAmount)} 元`
  return '持有不动'
}

function fallbackReason(it: PortfolioPlanItem): string {
  return `${planActionLabel(it)}（占比 ${it.currentPct.toFixed(1)}% → ${it.targetPct.toFixed(1)}%）`
}

/** 模型漏给 analysis 时的兜底：用已算好的指标与金额拼出可核对的依据 */
function fallbackAnalysis(it: PortfolioPlanItem, f: FundPlanData | undefined): string {
  if (!f) return `${planActionLabel(it)}，目标占比 ${it.targetPct.toFixed(1)}%。`
  const parts: string[] = []
  parts.push(
    `走势：近20日 ${pct(f.ret20)}、20日线偏离 ${pct(f.ma20Dev)}、相对沪深300超额 ${pct(f.excess20)}`
  )
  if (f.cost !== null || it.currentValue > 0) {
    parts.push(
      `持仓：当前占比 ${it.currentPct.toFixed(1)}%、成本 ${f.cost === null ? '--' : f.cost.toFixed(4)}、浮动收益率 ${pct(f.pnlPct)}`
    )
  } else {
    parts.push(`持仓：当前未持有，目标占比 ${it.targetPct.toFixed(1)}%`)
  }
  if (f.annRet !== null || f.sharpe !== null || f.maxDD !== null) {
    parts.push(
      `长期：年化 ${pct(f.annRet)}、夏普 ${f.sharpe === null ? '--' : f.sharpe.toFixed(2)}、最大回撤 ${pct(f.maxDD)}`
    )
  }
  if (f.drawdownCycles) parts.push(`历史回撤-修复：${formatDrawdownBrief(f.drawdownCycles)}`)
  if (f.pePctl !== null || f.pbPctl !== null) parts.push(valuationText(f))
  if (f.news.length > 0) parts.push(`新闻：${f.news[0].title.slice(0, 40)}`)
  parts.push(
    `操作：${planActionLabel(it)}，占比 ${it.currentPct.toFixed(1)}% → ${it.targetPct.toFixed(1)}%`
  )
  return `${parts.join('；')}。`
}

function countCategories(items: PortfolioPlanItem[]): string {
  const counts = new Map<PlanCategory, number>()
  for (const it of items) {
    if (!it.category) continue
    counts.set(it.category, (counts.get(it.category) ?? 0) + 1)
  }
  const parts = (Object.keys(CATEGORY_LABEL) as PlanCategory[])
    .filter((c) => counts.has(c))
    .map((c) => `${CATEGORY_LABEL[c]} ${counts.get(c)} 只`)
  return parts.length > 0 ? parts.join(' / ') : '未给出分类'
}

/** 读取最新一条已保存的组合建议（无则返回 null）；旧版本记录补默认风格字段 */
export async function getLatestPortfolioPlan(
  pool: Pool,
  userId: number
): Promise<PortfolioPlan | null> {
  const r = await pool.query<{ id: number; created_at: Date; plan: PortfolioPlan }>(
    `SELECT id, created_at, plan FROM portfolio_plan
      WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [userId]
  )
  const row = r.rows[0]
  if (!row) return null
  const p = row.plan
  return {
    ...p,
    id: row.id,
    createdAt: row.created_at.toISOString(),
    style: isPlanStyleId(p.style) ? p.style : 'trend',
    styleName: p.styleName ?? planStyleName(p.style),
    horizonMonths: p.horizonMonths ?? null,
    assumptions: p.assumptions ?? null,
    tranches: Array.isArray(p.tranches) ? p.tranches : [],
    riskRules: Array.isArray(p.riskRules) ? p.riskRules : [],
    scenario: p.scenario ?? null,
    items: Array.isArray(p.items)
      ? p.items.map((it) => ({
          ...it,
          // 旧记录没有 buy/sell 金额字段，用差额回填，保证页面可直接渲染
          buyAmount: it.buyAmount ?? Math.max(0, it.deltaAmount ?? 0),
          sellAmount: it.sellAmount ?? Math.max(0, -(it.deltaAmount ?? 0)),
          category: it.category ?? null,
          reason: it.reason ?? null,
          analysis: it.analysis ?? null,
          cost: it.cost ?? null,
          pnlPct: it.pnlPct ?? null,
          holdingDays: it.holdingDays ?? null,
          nav: it.nav ?? null,
          reboundNeededPct: it.reboundNeededPct ?? null,
          reboundAssumptionPct: it.reboundAssumptionPct ?? null,
          addToBreakeven: it.addToBreakeven ?? null,
          avgCostAfter: it.avgCostAfter ?? null,
          reboundNeededAfterPct: it.reboundNeededAfterPct ?? null,
          drawdownHistory: it.drawdownHistory ?? null
        }))
      : [],
    cappedByFunding: p.cappedByFunding ?? false
  }
}
