// AI 分析（计划书 §7.3）：对单只基金生成 加仓/减仓/持有 建议
// 输入：近120日净值 + 量化指标（回撤/波动/夏普/相对沪深300超额）+ 板块估值分位 + 今日涨跌
//      + 盘中估值（当日采样抽稀）+ 重仓股近10日表现 + 相关新闻（时效优先选材，见 news/reader.ts）
//      + 用户持仓与资金计划（买入本金/份额/盈亏、计划投入、剩余闲钱、该基金占比）
//      + 组合上下文 + 规则引擎参考分
// 输出：固定 JSON { action, confidence, reason }，写 ds_advice 保留 response_raw；action != hold 触发桌面通知
// 体检工具：node scripts/diagnose-prompt-data.mjs（渲染真实 prompt 快照，检查各块是否按预期进入）
import type { Pool } from 'pg'
import { chatComplete, hasDeepseekKey, DeepseekError } from '../llm/deepseek'
import {
  navSeries,
  latestHoldings,
  fundBasic,
  estimateSeries,
  listFunds,
  latestHoldingsBatch,
  navSeriesBatch
} from '../storage/queries'
import type { EstPoint, NavPoint, HoldingWithStock } from '../storage/queries'
import { recentNewsForFunds } from '../news/reader'
import {
  computePosition,
  listPositions,
  computeCapitalSummary,
  listFundTargets,
  listTrades,
  computeHoldingPath
} from '../position/position'
import type {
  PositionSummary,
  CapitalSummary,
  FundTarget,
  HoldingPath
} from '../position/position'
import { analyzePortfolio, formatPortfolioContext } from '../portfolio/portfolio'
import { createAiFundPool } from '../storage/db'
import { isIntraday, isAfterClose } from '../scheduler/time'
import { isTradingDay as isTradingDayCal } from '../scheduler/tradingCalendar'
import { computeFundMetrics, computeRelativeStrength, formatMetricsBlock } from './metrics'
import { loadIndexValuation, formatValuationBlock } from './valuation'
import { BENCHMARK_NAME, loadBenchmarkNav } from '../crawler/benchmark'
import { ESTIMATE_SOURCE_NAMES } from '../crawler/estimate'
import { parseAdvice } from './parse'

export interface AnalyzeInput {
  code: string
  /** 可选：显式覆盖持仓成本（正常情况下由 fund_trade 自动计算） */
  cost?: number | null
}

export interface AnalyzeResult {
  action: 'add' | 'reduce' | 'hold'
  confidence: number
  reason: string
  /** 建议该基金占组合比例 %（模型未给出为 null） */
  suggestedPct: number | null
  raw: string
}

export interface TimeContext {
  date: string // YYYY-MM-DD
  weekday: string // 一~日
  isTradingDay: boolean
  phase: '盘前' | '盘中' | '盘后'
  latestNavDate: string | null // 最新净值所属交易日
  navIsToday: boolean // 最新净值是否就是当天（盘后已确认）
}

/** 本地日期 YYYY-MM-DD */
function dateStr(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 新闻发布时间的时效标签：让模型一眼看出这条新闻"值多少钱"（今天/3天前/超一月） */
function newsAgeTag(pubTime: Date): string {
  const days = Math.max(0, Math.floor((Date.now() - pubTime.getTime()) / 86400000))
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  if (days <= 30) return `${days}天前`
  return '超一月'
}

/**
 * 重仓股报告期的过期提示（未过期返回空串）。
 * 为什么需要：ETF 联接基金主要持有目标 ETF 而非直接持股，东财侧往往**只有很早年份**的
 * 股票持仓（实测华宝医疗ETF联接C 只有 2021 年、华宝科技ETF联接C 只有 2024 年）。
 * 不标注的话，模型会把几年前的名单当成"最新重仓股"用来判断催化剂。
 */
function holdingsStaleMonths(reportDate: string | null, now = new Date()): string {
  if (!reportDate) return ''
  const d = new Date(`${reportDate}T00:00:00`)
  if (Number.isNaN(d.getTime())) return ''
  const months = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth())
  if (months < 6) return ''
  return ` ⚠️数据已过期约 ${months} 个月，不代表当前持仓，请勿据此判断催化剂`
}

/**
 * 构造时点上下文（纯函数，输入时间与净值信息，输出给 AI 的说明文字）。
 * 用于让 AI 区分"盘中估算值 vs 收盘确认净值"、"盘前预判 vs 盘后复盘"。
 * isTradingDay 由调用方异步计算（交易日历走网络/缓存），此处只做纯文本组装。
 */
export function buildTimeContext(
  now: Date,
  latestNavDate: string | null,
  isTradingDay: boolean
): TimeContext {
  const weekday = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()]
  const m = now.getHours() * 60 + now.getMinutes()
  const phase = isIntraday(m) ? '盘中' : isAfterClose(m) ? '盘后' : '盘前'

  return {
    date: dateStr(now),
    weekday,
    isTradingDay,
    phase,
    latestNavDate,
    navIsToday: latestNavDate === dateStr(now)
  }
}

/** 时点上下文 → AI 提示文字 */
export function formatTimeContext(t: TimeContext): string {
  const dayTag = t.isTradingDay ? '交易日' : '非交易日'
  const navTag = t.navIsToday
    ? '最新净值已是今日（收盘确认值）'
    : `最新净值截至 ${t.latestNavDate ?? '未知'}（${
        t.phase === '盘中'
          ? '今日盘中，最新净值尚未公布，以盘中估值参考'
          : '非最新交易日，当前数据为最近一个交易日的确认值'
      }）`
  return `分析时点：${t.date}（周${t.weekday}，${dayTag}，${t.phase}）。${navTag}。`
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

function pctNum(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/**
 * 构造系统提示词（导出供单测与 A/B 对比）。
 * 设计取向（2026-12 调整）：从"极度厌恶减仓"改为"止盈/止损/超配/破位四条减仓路径并行"，
 * 加仓由"三条件全满足"放宽为"右侧 2/3 或 左侧低估+企稳分批"，并把止盈线/止损线参数化。
 */
export function buildSystemPrompt(p: Partial<PromptPolicy> = {}): string {
  const { takeProfitPct: tp, stopLossPct: sl, trailingGivebackPp: gb, overTargetReducePct: over, leftBuyValuationPct: low } = {
    ...DEFAULT_POLICY,
    ...p
  }
  const trailTrigger = Math.max(1, Math.round(tp * 0.67))
  return `你是基金投资分析助手。基于给定的场外基金数据（日净值走势、量化指标、盘中估值、重仓股近期表现、相关新闻、用户持仓与资金/目标仓位），给出独立的 加仓/减仓/持有 建议。
总原则：在控制大回撤的前提下，让盈利充分兑现、让亏损及时止损——该买时买，达到止盈/超配/破位条件时果断分批减仓，不要用"持有观望"回避操作。
规则：
1. 只依据提供的数据判断，不编造未提供的信息。
2. 输出且仅输出一个 JSON 对象，不要包含任何其他文字、markdown 代码块或解释。
3. JSON 格式严格为：{"action":"add|reduce|hold","confidence":0~100,"reason":"中文理由，200字以内","suggestedPct":0~100 或 null}。
4. action 含义：add=当前值得加仓；reduce=当前值得减仓/止盈/止损；hold=操作条件不满足时持有观望。
5. 禁止默认观望，但也禁止证据不足就重仓。每个 add/reduce 必须给出明确触发信号；多空相抵时可用 hold，但 reason 必须说明缺哪个信号、出现什么条件就会行动，禁止只写"继续观察/等待企稳"这类套话。
6. 加仓(add) 满足以下任一路径即可，不必等所有条件同时成立：
   a) 右侧加仓：以下三项至少满足两项——① 动量或相对强弱转正（近20日收益为正，或相对沪深300近20日超额为正且未明显衰减）；② 止跌企稳（净值站上20日均线，或近5日不再创新低、回撤较前期高点收敛）；③ 催化剂（重仓股走强、资金流入、盈利/新闻偏暖）。
   b) 左侧分批：板块估值分位 <${pctNum(low)}%（明显低估）且出现止跌企稳（近5日跌幅收窄/不再创新低/站上5日线）且无重大利空 → 可小仓分批加（单次不超过该基金目标缺口的 1/3 或剩余闲钱的 20%），不必等20日动量转正。
   禁止：单日大涨（当日涨幅或盘中估值 >3%）时重仓追高；仍在加速下跌（近5日大跌且跌破前低）时抄底。
7. 减仓(reduce) 有以下五条路径，满足任一条即可 reduce，不要求"破位+利空"双确认：
   a) 止盈减仓：持仓收益率 ≥ 止盈线 ${pctNum(tp)}% → 建议 reduce 分批止盈（至少减当前仓位的 1/3）；若动量仍强可保留底仓，但必须给出 reduce，不得只 hold。
   b) 移动止盈：持仓期最高收益率曾达到 ${pctNum(trailTrigger)}% 以上，且当前较持仓期最高点回撤 ≥ ${pctNum(gb)} 个百分点 → reduce 锁定利润（即使尚未跌破均线）。
   c) 超配减仓：当前市值超过配置目标 ${pctNum(over)}% 以上 → reduce 回到目标附近；超过 ${pctNum(over * 2)}% 以上必须 reduce（估值分位高时更应执行）。
   d) 风控/止损减仓：持仓收益率 ≤ −${pctNum(sl)}%，或净值跌破20日均线且近20日收益/超额为负、回撤持续加深 → reduce 控制回撤，不必等负面新闻确认；若已明确止跌企稳且估值分位极低，可改为 hold 并在 reason 说明。
   e) 高位滞涨/利空：累计涨幅较大且出现高位滞涨、顶背离或利空新闻 → reduce。
   仅单日情绪性回调、且未触及止盈/止损线、未超配时，可不减仓，避免过度恐慌。
8. 反机械：净值跌破20日均线不等于看空，站上20日均线也不等于看多；结合动量、相对强弱、催化剂、估值分位与持仓收益综合判断，不要拿单一均线或回撤深度一刀切。
9. 盘中估值为预测值、存在误差，仅供盘中参考；判断优先以收盘确认净值为准。
10. 量化指标（年化收益/波动率/夏普/最大回撤/相对沪深300超额）已算好，直接使用，不要自行重算。
11. 若给出了「组合上下文」，必须纳入：该基金与组合内其他基金高度重叠或高相关时，加仓是放大同一风险敞口而非分散风险，应更谨慎并说明；已在组合层面暴露过高的个股同理。但组合重叠只降低加仓力度，不能作为拒绝止盈/止损的理由。
12. suggestedPct：加仓给高于当前的比例、减仓给低于当前的比例、持有给持平；add/reduce 必须尽量给出具体数字，无持仓把握才填 null。
13. 若给出了「板块估值分位」，只作长周期贵/便宜的参考轴：分位极低（如 <20%）时，深跌更可能是"便宜"而非"趋势恶化"，此时减少破位减仓权重、支持左侧分批加仓，但不等于可以追高；分位极高（如 >80%）时，反弹更可能是"贵"而非"值得追"，此时减少加仓权重、对超配和止盈更果断。禁止仅凭估值分位下单。
14. 新闻列表的方括号含义：[行业]=与该基金或其重仓股相关，[大盘]=行业新闻不足时的市场环境兜底（不可当成该基金的消息）；括号内是「日期|距今天数|情绪」。距今天数越大参考价值越低，超过 2 周且无摘要的旧闻不要当作"催化剂"。
15. reason 必须点明触发了哪条路径/信号（右侧加仓/左侧分批/止盈/移动止盈/超配/止损/破位/利空/估值分位），并给出具体动作（加/减多少比例或金额、大约多少钱），说明为何达成或未达成操作条件，避免"等待企稳/观察再说"这类套话。
16. 若给出了「资金与仓位」，当作资金约束使用：建议加仓时不得超出"剩余闲钱"（也不再重复建议已用满的仓位）；闲钱为负（已超支）时只考虑持有或减仓、禁止建议加仓。判断该基金仓位轻重时，同时参考"占已投入本金/占计划投入/占组合市值"三个比例，不要只看盈亏比例。减仓/止盈释放的资金回到闲钱。
17. 「配置目标」（只在本基金设了目标占比时出现）与择时条件并用、不冲突：目标回答"该配多少"，择时回答"现在怎么操作"。
   a) 有缺口（当前市值 < 目标金额）时，那是**待配置资金**，但不必一次打满：出现右侧信号或"低估+企稳"时按缺口分批补（单次不超过缺口 1/3 或剩余闲钱的 20%）；若动量差且未企稳，可以 hold 等信号，不要为了填缺口硬加。
   b) 已超目标 ${pctNum(over)}% 以上应 reduce 回到目标附近；已超目标 ${pctNum(over * 2)}% 以上必须 reduce。高估值分位 + 超配时优先执行。
   c) 未设目标占比的基金仍按第 6/7 条择时逻辑判断，不要用"配置缺口"为它开脱。
18. 止盈/止损线以「资金与仓位」中给出的持仓收益轨迹为准：不要因为"长期看好"或"估值低"而放弃止盈/止损；止盈是分批兑现而不是清空，可保留底仓继续吃趋势；达到止盈线后只给 hold 属于违规。`
}

export const SYSTEM_PROMPT = buildSystemPrompt()

/** 估值来源 → 中文说明（与 alerts/UI 共用一份，见 crawler/estimate.ts） */
const SOURCE_NAMES = ESTIMATE_SOURCE_NAMES

/**
 * 盘中估值块：把当日采样抽稀成给 AI 看的走势文本。
 * est.time 是 UTC ISO，需按本地时区判断日期/时刻（东八区，避免 toISOString 少一天）。
 * 盘中高频采样（默认每 5 分钟一条）会撑爆 prompt，故按 30 分钟窗口抽稀、最多留 12 条。
 * 无当日采样（盘前/非交易日）返回 null，调用方不拼该块。
 */
export function formatEstimateBlock(
  estimate: EstPoint[],
  today = dateStr(new Date())
): string | null {
  const points = estimate.filter((p) => dateStr(new Date(p.time)) === today)
  if (points.length === 0) return null

  // 时间升序遍历，同一 30 分钟窗口只留最后一条
  const buckets = new Map<number, EstPoint>()
  for (const p of points) {
    const d = new Date(p.time)
    buckets.set(Math.floor((d.getHours() * 60 + d.getMinutes()) / 30), p)
  }
  const picked = [...buckets.values()].slice(-12)

  const hm = (p: EstPoint) => {
    const d = new Date(p.time)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const pct = (p: EstPoint) => (p.pct === null ? '--' : p.pct.toFixed(2) + '%')

  const last = points[points.length - 1]
  const src = SOURCE_NAMES[last.source] ?? last.source
  return `盘中估值（${src}，最新 ${hm(last)}）：${pct(last)}
当日估值走势（每 30 分钟抽稀，共 ${picked.length} 条）：
${picked.map((p) => `${hm(p)} ${pct(p)}`).join('\n')}`
}

/**
 * 资金与仓位块：让 AI 知道"用户手上有多少钱、已经投了多少、这只基金占多少"。
 *
 * 为什么必须给：只给"份额/成本/盈亏"，模型不知道用户还有没有钱可加仓，
 * 也看不到"这只基金只占预算 12%"这类仓位轻重——只看盈亏比例会误判轻重。
 * 闲钱口径见 position.ts computeCapitalSummary：计划投入 − 已投入本金（负值 = 超支）。
 */
export function formatCapitalBlock(
  capital: CapitalSummary | null,
  position: PositionSummary | null,
  target: FundTarget | null = null,
  holdingPath: HoldingPath | null = null,
  policy: Pick<PromptPolicy, 'takeProfitPct' | 'stopLossPct'> = DEFAULT_POLICY
): string {
  const money = (v: number | null | undefined): string =>
    v === null || v === undefined ? '--' : v.toFixed(2)
  const signed = (v: number | null | undefined): string =>
    v === null || v === undefined ? '--' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
  const plain = (v: number | null | undefined): string =>
    v === null || v === undefined ? '--' : `${v.toFixed(2)}%`

  const lines: string[] = ['资金与仓位（用户实盘口径，金额单位：元）：']

  if (capital && capital.marketBudget > 0) {
    lines.push(
      `- 计划投入基金市场 ${money(capital.marketBudget)}；已投入本金 ${money(capital.investedCost)}（占计划 ${plain(capital.usedPct)}），当前市值 ${money(capital.marketValue)}，浮盈 ${money(capital.floatingPnl)}`
    )
    const spare = capital.spareCash ?? 0
    lines.push(
      spare >= 0
        ? `- 剩余闲钱 ${money(spare)}（占计划 ${plain(capital.sparePct)}）；当前总资产（持仓市值+闲钱）${money(capital.totalAsset)}`
        : `- 剩余闲钱 ${money(spare)}（占计划 ${plain(capital.sparePct)}）——**已超支、无钱可加，不要再建议加仓**`
    )
  } else {
    lines.push('- 未设置「计划投入基金市场金额」，无法计算剩余闲钱（用户可在「持仓」页填写）。')
  }

  if (position && position.shares > 0) {
    const f = capital?.funds.find((x) => x.fundCode === position.fundCode) ?? null
    const shareTag =
      f && (f.costWeightPct !== null || f.budgetPct !== null)
        ? `（占已投入本金 ${plain(f.costWeightPct)}、占计划投入 ${plain(f.budgetPct)}）`
        : ''
    lines.push(
      `- 本基金：买入本金 ${money(position.totalCost)}${shareTag}，持有 ${position.shares} 份，成本价 ${money(position.avgCost)}，最新净值 ${money(position.latestNav)}`
    )
    lines.push(
      `  当前市值 ${money(position.marketValue)}，浮动盈亏 ${money(position.floatingPnl)}（收益率 ${signed(position.pnlPct)}）${f ? `，占组合市值 ${plain(f.weightPct)}` : ''}`
    )
    lines.push('  加仓金额以上面的"剩余闲钱"为上限；减仓/止盈释放的资金回到闲钱。')
    if (holdingPath && holdingPath.peakPnlPct !== null && holdingPath.currentPnlPct !== null) {
      const dd = holdingPath.drawdownFromPeakPct ?? 0
      const ddText =
        dd > 0.005 ? `较持仓期最高点回撤 ${dd.toFixed(2)} 个百分点` : '正处于持仓期最高点附近'
      lines.push(
        `- 持仓收益轨迹：持有约 ${holdingPath.holdingDays} 个交易日，持仓期最高收益率 ${signed(holdingPath.peakPnlPct)}（${holdingPath.peakDate ?? '--'}），当前 ${signed(holdingPath.currentPnlPct)}，${ddText}；止盈线 +${plain(policy.takeProfitPct)} / 止损线 −${plain(policy.stopLossPct)}`
      )
    }
  } else {
    lines.push('- 本基金：未录入持仓（无法给出基于成本/盈亏的操作建议）。')
  }

  // 配置目标：把"该配多少"与"现在补多少"分开（只在本基金设了目标占比时出现）
  if (target && target.targetPct !== null && target.targetAmount !== null) {
    const gap = target.gapAmount ?? 0
    const gapPct = target.targetAmount > 0 ? (gap / target.targetAmount) * 100 : 0
    lines.push(
      `- **配置目标**：目标占比 ${plain(target.targetPct)}（= ${money(target.targetAmount)} 元）；当前 ${money(target.currentValue)} 元（占计划投入 ${plain(target.currentPct)}）；` +
        (gap > 0
          ? `**距目标还差 ${money(gap)} 元（缺口 ${plain(gapPct)}）——这是待配置资金**`
          : `已超目标 ${money(-gap)} 元`)
    )
  } else if (target) {
    lines.push('- 配置目标：未设目标占比（按择时逻辑判断，不用配置缺口衡量）。')
  }

  return lines.join('\n')
}

/** buildUserPrompt 的输入（字段渐多，改用对象传参，避免长位置参数顺序错位） */
export interface PromptInput {
  fundName: string
  code: string
  nav: NavPoint[]
  holdings: { reportDate: string | null; rows: HoldingWithStock[] }
  news: {
    title: string | null
    summary: string | null
    sentiment: string | null
    llmTags: string[]
    pubTime: Date | null
    relevance?: 'match' | 'market'
  }[]
  position: PositionSummary | null
  /** 用户资金全景（计划投入/已投入本金/剩余闲钱/各基金占比）；无记录时为 null */
  capital: CapitalSummary | null
  /** 本基金的配置目标与缺口（未设目标占比时为 null） */
  fundTarget: FundTarget | null
  /** 持仓期收益轨迹（移动止盈/止损依据；无持仓或无法计算时为 null） */
  holdingPath?: HoldingPath | null
  /** 止盈/止损阈值（与配置一致；不传用默认） */
  policy?: Pick<PromptPolicy, 'takeProfitPct' | 'stopLossPct'>
  timeCtx: string
  estimate: EstPoint[]
  metricsBlock: string | null
  portfolioBlock: string | null
  /** 规则引擎参考分块（config.analyzer.rulesInLLM 开启时才有；null 不拼） */
  ruleBlock: string | null
  /** 板块估值分位块（index_valuation 命中该主题指数时才有；null 不拼） */
  valuationBlock: string | null
}

/** 拼装 User Prompt（导出供单测：验证指标/组合/持仓/新闻/时点/规则分各块确实进入提示词） */
export function buildUserPrompt(input: PromptInput): string {
  const {
    fundName,
    code,
    nav,
    holdings,
    news,
    position,
    capital,
    fundTarget,
    holdingPath = null,
    policy = DEFAULT_POLICY,
    timeCtx,
    estimate,
    metricsBlock,
    portfolioBlock,
    ruleBlock,
    valuationBlock
  } = input
  const latestNav = nav[nav.length - 1]

  const navLines = nav
    .slice(-30)
    .map(
      (p) =>
        `${p.date} ${p.nav.toFixed(4)} (${p.changePct === null ? '--' : p.changePct.toFixed(2)}%)`
    )
    .join('\n')

  const estBlock = formatEstimateBlock(estimate)

  // 持仓数据过期提醒：ETF 联接基金常无近期股票持仓（东财侧只有很早的年份），不标注会误导模型
  const holdingsStaleTag = holdingsStaleMonths(holdings.reportDate)

  const holdLines = holdings.rows
    .slice(0, 10)
    .map(
      (h) =>
        `${h.rank}. ${h.stockName ?? '?'} 权重${h.weight === null ? '--' : h.weight.toFixed(2)}% 近10日${h.lastPct === null ? '--' : h.lastPct.toFixed(2)}%`
    )
    .join('\n')

  const newsLines = news
    .slice(0, 8)
    .map((n) => {
      // 带发布日与"几天前"：旧实现只给标题，模型无法判断这条新闻是当天的还是三周前的
      const d = n.pubTime
      const dateTag = d
        ? `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}|${newsAgeTag(d)}`
        : '日期未知'
      const head = n.title && n.title.trim() !== '' ? n.title : '(无标题)'
      const body = n.summary ? ' | ' + n.summary.slice(0, 100) : ''
      // [行业]=与该基金/重仓股相关；[大盘]=相关新闻不足时的市场环境兜底（不可当成该基金的消息）
      const scope = n.relevance === 'market' ? '[大盘]' : '[行业]'
      return `- ${scope}[${dateTag}|${n.sentiment ?? '未知情绪'}] ${head}${body}`
    })
    .join('\n')

  // 用户资金与仓位（M7 录入 fund_trade 计算而来）：买入本金/份额/盈亏 + 计划投入/剩余闲钱/该基金占比
  const capitalBlock = formatCapitalBlock(capital, position, fundTarget, holdingPath, policy)

  return `${timeCtx}
基金：${fundName}（${code}）
净值样本数：${nav.length} 条（区间累计涨跌见下方量化指标的"区间收益"）
最新净值：${latestNav.nav.toFixed(4)}（${latestNav.date}），当日涨跌 ${latestNav.changePct === null ? '--' : latestNav.changePct.toFixed(2)}%
${estBlock ? estBlock + '\n' : ''}${metricsBlock ? metricsBlock + '\n' : ''}${valuationBlock ? valuationBlock + '\n' : ''}${ruleBlock ? ruleBlock + '\n' : ''}${portfolioBlock ? portfolioBlock + '\n' : ''}${capitalBlock}

近 30 日净值：
${navLines}

最新重仓股（报告期 ${holdings.reportDate ?? '无'}${holdingsStaleTag}）：
${holdLines || '（无持仓数据）'}

相关新闻（最多 8 条；[行业]=与本基金/重仓股相关，[大盘]=行业新闻不足时的市场兜底；括号为「日期|距今天数|情绪」，越旧参考价值越低）：
${newsLines || '（无相关新闻）'}

请给出 加仓/减仓/持有 建议。`
}

// parseAdvice 在 ./parse（纯函数独立模块，便于单测）

export interface AnalyzeContext {
  pool: Pool
  aiFundPool: Pool
  /** 规则引擎参考分是否注入 LLM（config.analyzer.rulesInLLM，默认开） */
  rulesInLLM?: boolean
  /** 止盈线 %（来自 config.alerts.takeProfitPct；0/未传用默认） */
  takeProfitPct?: number
  /** 止损线 %（来自 config.alerts.stopLossPct；0/未传用默认） */
  stopLossPct?: number
}

/**
 * 组合上下文：该基金在用户组合中的位置（与哪些基金重仓重叠 / 相关性高、是否构成组合级集中度）。
 * 只有一只自选基金、或无重叠无相关性时返回 null（不拼空块）。失败不阻断分析。
 */
async function loadPortfolioContext(
  pool: Pool,
  userId: number,
  code: string
): Promise<string | null> {
  try {
    const funds = await listFunds(pool, userId)
    const active = funds.filter((f) => f.isActive === 1)
    if (active.length < 2) return null
    const codes = active.map((f) => f.code)
    const [holds, navs, positions] = await Promise.all([
      latestHoldingsBatch(pool, codes),
      navSeriesBatch(pool, codes, 180),
      listPositions(pool, userId)
    ])
    const mv = new Map(positions.map((p) => [p.fundCode, p.marketValue]))
    const analysis = analyzePortfolio(
      active.map((f) => ({
        code: f.code,
        name: f.name,
        marketValue: mv.get(f.code) ?? null,
        holdings: holds.get(f.code) ?? [],
        nav: navs.get(f.code) ?? []
      }))
    )
    return formatPortfolioContext(analysis, code)
  } catch (e) {
    console.warn(`[analyze] ${code} 组合上下文计算失败（忽略继续）: ${(e as Error).message}`)
    return null
  }
}

/** 单基金 AI 分析主流程；返回 null 表示跳过（未配置 Key / 数据不足 / 解析失败）。
 *  userId：持仓成本按该用户计算（多用户 M9，建议基于各自持仓）；默认 1=guanxin */
export async function analyzeFund(
  ctx: AnalyzeContext,
  code: string,
  cost: number | null = null,
  userId = 1
): Promise<AnalyzeResult | null> {
  const { pool, aiFundPool } = ctx
  if (!hasDeepseekKey()) {
    console.warn(`[analyze] ${code} 跳过：未配置 DeepSeek API Key`)
    return null
  }

  const basic = await fundBasic(pool, code)
  if (!basic) {
    console.warn(`[analyze] ${code} 跳过：fund_basic 无此基金，先 --fund ${code}`)
    return null
  }
  const nav = await navSeries(pool, code, 120)
  if (nav.length < 5) {
    console.warn(`[analyze] ${code} 跳过：净值数据不足（${nav.length} 条）`)
    return null
  }
  const holdings = await latestHoldings(pool, code)
  // 盘中估值：最近 24h 采样（盘前/非交易日通常为空，buildUserPrompt 内自动省略该块）
  const estimate = await estimateSeries(pool, code)

  // 用户持仓：显式 cost 参数优先；否则从该用户 fund_trade 移动加权计算（M7/M9）
  let position: PositionSummary | null = null
  if (cost !== null) {
    position = {
      fundCode: code,
      fundName: basic.name,
      shares: 0,
      avgCost: cost,
      totalCost: 0,
      realizedPnl: 0,
      latestNav: nav[nav.length - 1]?.nav ?? null,
      marketValue: null,
      floatingPnl: null,
      pnlPct: null
    }
  } else {
    const pos = await computePosition(pool, userId, code)
    position = pos.shares > 0 ? pos : null
    if (position) {
      console.log(
        `[analyze] ${code} 已接入持仓：${position.shares} 份，成本 ${position.avgCost?.toFixed(4)}，盈亏 ${position.floatingPnl?.toFixed(2)}`
      )
    }
  }

  // 持仓期收益轨迹（持仓期最高收益率 / 自最高点回撤）：移动止盈与止损判断的依据。
  // 用日净值回放交易，失败不影响主流程（降级为无轨迹）。
  let holdingPath: HoldingPath | null = null
  if (position) {
    try {
      const trades = await listTrades(pool, userId, code)
      holdingPath = computeHoldingPath(trades, nav)
      if (holdingPath) {
        console.log(
          `[analyze] ${code} 持仓轨迹：最高 ${holdingPath.peakPnlPct}%（${holdingPath.peakDate}），当前 ${holdingPath.currentPnlPct}%，回撤 ${holdingPath.drawdownFromPeakPct}pp`
        )
      }
    } catch (e) {
      console.warn(`[analyze] ${code} 持仓收益轨迹计算失败（忽略继续）: ${(e as Error).message}`)
    }
  }

  // 资金全景：计划投入 / 已投入本金 / 剩余闲钱 / 该基金占组合（让 AI 知道"还有多少钱可加"）
  let capital: CapitalSummary | null = null
  try {
    capital = await computeCapitalSummary(pool, userId)
  } catch (e) {
    console.warn(`[analyze] ${code} 资金全景计算失败（忽略继续）: ${(e as Error).message}`)
  }

  // 配置目标：本基金的目标占比与缺口（未设目标时为 null，仍走择时逻辑）
  let fundTarget: FundTarget | null = null
  try {
    const { targets } = await listFundTargets(pool, userId)
    fundTarget = targets.find((t) => t.fundCode === code) ?? null
  } catch (e) {
    console.warn(`[analyze] ${code} 目标仓位读取失败（忽略继续）: ${(e as Error).message}`)
  }

  // 相关新闻：基金名关键词 + 前 8 个重仓股名过滤 ai_fund.raw_news。
  // 选材走 recentNewsForFunds（时效优先 + 逐级降级 + 可用性排序），原因见该函数注释：
  // 旧实现按时间倒序取"全库最新 10 条"，实测近 7 天命中常常不足，会把三周前的旧闻当成"最新"。
  const stockNames = holdings.rows
    .map((h) => h.stockName)
    .filter((s): s is string => Boolean(s))
    .slice(0, 8)
  const fundKeywords = [basic.name.replace(/[联接A-C0-9]+$/g, '').slice(0, 6)]
  const news = await recentNewsForFunds(aiFundPool, {
    tags: [...fundKeywords, ...stockNames],
    limit: 8
  })

  // 时点上下文：让 AI 区分盘中估算/收盘确认、盘前预判/盘后复盘（日历接口失败则按周末判断兜底）
  let timeCtx = ''
  try {
    const now = new Date()
    const latestNavDate = nav[nav.length - 1]?.date ?? null
    const trading = await isTradingDayCal(now)
    timeCtx = formatTimeContext(buildTimeContext(now, latestNavDate, trading))
  } catch (e) {
    console.warn(`[analyze] ${code} 时点上下文计算失败（忽略继续）: ${(e as Error).message}`)
  }

  // 量化指标：把净值算成回撤/波动/夏普/相对沪深300超额，喂给 AI（模型只解读，不自行重算）
  // 基准日K获取失败时降级为仅基金自身指标；极端情况下整体跳过指标块，不影响分析主流程
  let metricsBlock: string | null = null
  try {
    const fundMetrics = computeFundMetrics(nav)
    const benchNav = await loadBenchmarkNav()
    const rs = benchNav ? computeRelativeStrength(nav, benchNav, [20, 60], BENCHMARK_NAME) : null
    metricsBlock = formatMetricsBlock(fundMetrics, rs)
  } catch (e) {
    console.warn(`[analyze] ${code} 量化指标计算失败（忽略继续）: ${(e as Error).message}`)
  }

  // 组合上下文：单基金判断看不到"和已有基金是不是同一批股票"，这里补上
  const portfolioBlock = await loadPortfolioContext(pool, userId, code)

  // 规则引擎参考分：开关开启时计算并注入 prompt（作为交叉验证的一路参考信号，不构成独立依据）
  let ruleBlock: string | null = null
  if (ctx.rulesInLLM !== false) {
    try {
      const { computeRuleScore, formatRuleBlock } = await import('../scorer/ruleScore')
      const rs = await computeRuleScore(pool, aiFundPool, code)
      if (rs) ruleBlock = formatRuleBlock(rs)
    } catch (e) {
      console.warn(`[analyze] ${code} 规则引擎参考分计算失败（忽略继续）: ${(e as Error).message}`)
    }
  }

  // 板块估值分位：补上"该板块现在贵还是便宜"的长周期参考轴（行业主题基金尤其需要）
  let valuationBlock: string | null = null
  try {
    const val = await loadIndexValuation(pool, basic.name)
    if (val) valuationBlock = formatValuationBlock(val)
  } catch (e) {
    console.warn(`[analyze] ${code} 板块估值分位计算失败（忽略继续）: ${(e as Error).message}`)
  }

  const policy = {
    takeProfitPct:
      ctx.takeProfitPct && ctx.takeProfitPct > 0 ? ctx.takeProfitPct : DEFAULT_POLICY.takeProfitPct,
    stopLossPct:
      ctx.stopLossPct && ctx.stopLossPct > 0 ? ctx.stopLossPct : DEFAULT_POLICY.stopLossPct
  }

  const userPrompt = buildUserPrompt({
    fundName: basic.name,
    code,
    nav,
    holdings,
    news,
    position,
    capital,
    fundTarget,
    holdingPath,
    policy,
    timeCtx,
    estimate,
    metricsBlock,
    portfolioBlock,
    ruleBlock,
    valuationBlock
  })
  const raw = await chatComplete(
    [
      { role: 'system', content: buildSystemPrompt(policy) },
      { role: 'user', content: userPrompt }
    ],
    // temperature=0：实测同一份数据、同一个 prompt 重复 3 次，0.3 会出现 hold/add/hold 混合（采样噪声），
    // 而 0 时 8/8 基金结果完全可复现（scripts/ab-prompt-compare.mjs --repeat 3 --temp 0）。
    // 建议类调用要的是可复现，不是多样性。
    // maxTokens：已请求关闭思考（thinking.disabled）；若某些中转源忽略该参数，reasoning 仍会占用额度，
    // 2000 留作长文分析 + 少量思考的余量，避免 content 被截空
    { temperature: 0, maxTokens: 2000 }
  )
  const parsed = parseAdvice(raw)
  if (!parsed) {
    console.error(`[analyze] ${code} LLM 输出解析失败: ${raw.slice(0, 200)}`)
    return null
  }
  console.log(
    `[analyze] ${code} ${basic.name} → ${parsed.action}（置信 ${parsed.confidence}）: ${parsed.reason.slice(0, 60)}`
  )
  return parsed
}

/** 写 ds_advice（含原始响应留痕）；返回是否新插入。userId：建议归属用户（多用户 M9） */
export async function saveAdvice(
  pool: Pool,
  code: string,
  r: AnalyzeResult,
  tradeDate: string,
  userId = 1
): Promise<boolean> {
  const res = await pool.query(
    `INSERT INTO ds_advice (fund_code, trade_date, action, reason, confidence, suggested_pct, response_raw, user_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
    [
      code,
      tradeDate,
      r.action,
      r.reason,
      r.confidence,
      r.suggestedPct,
      JSON.stringify({ raw: r.raw }),
      userId
    ]
  )
  return (res.rowCount ?? 0) > 0
}

/** 供 CLI/IPC 使用的统一入口：组装双连接池 + 执行分析 + 写库 + 返回结果 */
export async function runAnalyzeForFund(
  code: string,
  cost: number | null = null
): Promise<{ result: AnalyzeResult | null; inserted: boolean; tradeDate: string }> {
  const { loadConfig } = await import('../config')
  const { createPool } = await import('../storage/db')
  const cfg = loadConfig()
  const pool = createPool(cfg)
  const aiFundPool = createAiFundPool(cfg)
  try {
    const r = await analyzeFund(
      {
        pool,
        aiFundPool,
        rulesInLLM: cfg.analyzer.rulesInLLM,
        takeProfitPct: cfg.alerts.takeProfitPct,
        stopLossPct: cfg.alerts.stopLossPct
      },
      code,
      cost
    )
    if (!r) return { result: null, inserted: false, tradeDate: todayStr() }
    const tradeDate = todayStr()
    const inserted = await saveAdvice(pool, code, r, tradeDate)
    return { result: r, inserted, tradeDate }
  } finally {
    await pool.end().catch(() => {})
    await aiFundPool.end().catch(() => {})
  }
}

/** 本地日期 YYYY-MM-DD（交易日按国内时区） */
export function todayStr(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export { DeepseekError }
