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
import type { EstPoint, NavPoint, HoldingWithStock, FundBasicRow } from '../storage/queries'
import { recentNewsForFunds } from '../news/reader'
import {
  computePosition,
  listPositions,
  computeCapitalSummary,
  listFundTargets,
  listTrades,
  computeHoldingPath
} from '../position/position'
import type { PositionSummary, CapitalSummary, FundTarget, HoldingPath } from '../position/position'
import { analyzePortfolio, formatPortfolioContext } from '../portfolio/portfolio'
import type { PortfolioAnalysis } from '../portfolio/portfolio'
import { createAiFundPool } from '../storage/db'
import { isIntraday, isAfterClose } from '../scheduler/time'
import { isTradingDay as isTradingDayCal } from '../scheduler/tradingCalendar'
import { computeFundMetrics, computeRelativeStrength, formatMetricsBlock } from './metrics'
import { loadIndexValuation, formatValuationBlock } from './valuation'
import { BENCHMARK_NAME, loadBenchmarkNav } from '../crawler/benchmark'
import { ESTIMATE_SOURCE_NAMES } from '../crawler/estimate'
import { parseAdvice } from './parse'
import { DEFAULT_POLICY, getStrategy, normalizeStrategies, strategyMeta } from './strategies'
import type { PromptPolicy, StrategyId } from './strategies'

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
  /** 产出该建议的策略（rule / autonomous） */
  strategy: StrategyId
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

export interface StrategyAdvice extends AnalyzeResult {
  strategy: StrategyId
}

export interface MultiAnalyzeResult {
  advices: StrategyAdvice[]
  errors: { strategy: StrategyId; error: string }[]
}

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
  policy: Pick<PromptPolicy, 'takeProfitPct' | 'stopLossPct'> | null = DEFAULT_POLICY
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
      const thresholdText =
        policy === null
          ? ''
          : `；止盈线 +${plain(policy.takeProfitPct)} / 止损线 −${plain(policy.stopLossPct)}`
      lines.push(
        `- 持仓收益轨迹：持有约 ${holdingPath.holdingDays} 个交易日，持仓期最高收益率 ${signed(holdingPath.peakPnlPct)}（${holdingPath.peakDate ?? '--'}），当前 ${signed(holdingPath.currentPnlPct)}，${ddText}${thresholdText}`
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
  /** 止盈/止损阈值（与配置一致；传 null 表示该策略不展示规则阈值） */
  policy?: Pick<PromptPolicy, 'takeProfitPct' | 'stopLossPct'> | null
  timeCtx: string
  estimate: EstPoint[]
  metricsBlock: string | null
  portfolioBlock: string | null
  /** 规则引擎参考分块（config.analyzer.rulesInLLM 开启时才有；null 不拼） */
  ruleBlock: string | null
  /** 板块估值分位块（index_valuation 命中该主题指数时才有；null 不拼） */
  valuationBlock: string | null
  /** 池内趋势排名块（同用户全部启用的自选基金按20日动量排序；null 不拼） */
  poolRankingBlock?: string | null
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
    valuationBlock,
    poolRankingBlock = null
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
${estBlock ? estBlock + '\n' : ''}${metricsBlock ? metricsBlock + '\n' : ''}${valuationBlock ? valuationBlock + '\n' : ''}${poolRankingBlock ? poolRankingBlock + '\n' : ''}${ruleBlock ? ruleBlock + '\n' : ''}${portfolioBlock ? portfolioBlock + '\n' : ''}${capitalBlock}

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
  /** 本次分析使用的策略（默认 rule；多策略由 analyzeFundWithStrategies 逐策略调用） */
  strategy?: StrategyId
  /** 批量分析（analyze-all）共享：每个用户的组合上下文只算一次，避免逐基金×逐策略重复查库 */
  portfolioCache?: Map<number, Promise<PortfolioAnalysis | null>>
  /** 批量分析共享：池内趋势排名每用户只算一次 */
  poolRankingCache?: Map<number, Promise<string | null>>
}

/**
 * 组合上下文：该基金在用户组合中的位置（与哪些基金重仓重叠 / 相关性高、是否构成组合级集中度）。
 * 只有一只自选基金、或无重叠无相关性时返回 null（不拼空块）。失败不阻断分析。
 */
async function computePortfolioAnalysis(
  pool: Pool,
  userId: number
): Promise<PortfolioAnalysis | null> {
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
  return analyzePortfolio(
    active.map((f) => ({
      code: f.code,
      name: f.name,
      marketValue: mv.get(f.code) ?? null,
      holdings: holds.get(f.code) ?? [],
      nav: navs.get(f.code) ?? []
    }))
  )
}

async function loadPortfolioContext(
  pool: Pool,
  userId: number,
  code: string,
  cache?: Map<number, Promise<PortfolioAnalysis | null>>
): Promise<string | null> {
  try {
    let pending = cache?.get(userId)
    if (!pending) {
      pending = computePortfolioAnalysis(pool, userId).catch((e) => {
        cache?.delete(userId) // 失败不缓存，后续基金重试
        throw e
      })
      cache?.set(userId, pending)
    }
    const analysis = await pending
    return analysis ? formatPortfolioContext(analysis, code) : null
  } catch (e) {
    console.warn(`[analyze] ${code} 组合上下文计算失败（忽略继续）: ${(e as Error).message}`)
    return null
  }
}

/**
 * 池内趋势排名（跨基金相对强弱）：同用户全部启用自选按近20日收益降序，附60日收益与20日均线位置。
 * 让单基金分析也能看到"这只基金在组合里是强势还是弱势"，与组合级趋势轮动保持一致。
 */
async function computePoolRanking(pool: Pool, userId: number): Promise<string | null> {
  const funds = await listFunds(pool, userId)
  const active = funds.filter((f) => f.isActive === 1)
  if (active.length < 2) return null
  const codes = active.map((f) => f.code)
  const navMap = await navSeriesBatch(pool, codes, 80)
  const rows = active
    .map((f) => {
      const nav = navMap.get(f.code) ?? []
      const m = computeFundMetrics(nav)
      return {
        code: f.code,
        name: f.name,
        ret20: m.ret20,
        ret60: m.ret60,
        aboveMa20: m.aboveMa20
      }
    })
    .filter((x) => x.ret20 !== null)
  if (rows.length === 0) return null
  rows.sort((a, b) => (b.ret20 ?? 0) - (a.ret20 ?? 0))
  const lines = rows.map((x, i) => {
    const pct = (v: number | null) => (v === null ? '--' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`)
    return `${i + 1}. ${x.code} ${x.name}｜近20日 ${pct(x.ret20)}｜近60日 ${pct(x.ret60)}｜20日均线${x.aboveMa20 === null ? '--' : x.aboveMa20 ? '之上' : '之下'}`
  })
  return `池内趋势排名（当前用户全部启用自选，按近20日收益降序；用于相对强弱对比，不代表必须买第一名）：\n${lines.join('\n')}`
}

async function loadPoolRanking(
  pool: Pool,
  userId: number,
  cache?: Map<number, Promise<string | null>>
): Promise<string | null> {
  try {
    let pending = cache?.get(userId)
    if (!pending) {
      pending = computePoolRanking(pool, userId).catch((e) => {
        cache?.delete(userId)
        throw e
      })
      cache?.set(userId, pending)
    }
    return await pending
  } catch (e) {
    console.warn(`[analyze] 池内趋势排名计算失败（忽略继续）: ${(e as Error).message}`)
    return null
  }
}

/** 一只基金的全部上下文数据（不含策略差异）：多策略分析时只取一次，各策略复用 */
export interface PreparedFundData {
  code: string
  basic: FundBasicRow
  nav: NavPoint[]
  holdings: { reportDate: string | null; rows: HoldingWithStock[] }
  estimate: EstPoint[]
  position: PositionSummary | null
  capital: CapitalSummary | null
  fundTarget: FundTarget | null
  holdingPath: HoldingPath | null
  news: Awaited<ReturnType<typeof recentNewsForFunds>>
  timeCtx: string
  metricsBlock: string | null
  portfolioBlock: string | null
  ruleBlock: string | null
  valuationBlock: string | null
  poolRankingBlock: string | null
  policy: Pick<PromptPolicy, 'takeProfitPct' | 'stopLossPct'>
}

/** 取数 + 组装所有与策略无关的数据块；返回 null 表示跳过（未配置 Key / 数据不足） */
export async function prepareFundData(
  ctx: AnalyzeContext,
  code: string,
  cost: number | null = null,
  userId = 1,
  needRuleBlock = true,
  needPoolRanking = true
): Promise<PreparedFundData | null> {
  const { pool, aiFundPool } = ctx
  if (!hasDeepseekKey()) {
    console.warn(`[analyze] ${code} 跳过：未配置 DeepSeek API Key`)
    return null
  }

  // 基础信息/净值/持仓/估值互不依赖，并行取数
  const [basic, nav, holdings, estimate] = await Promise.all([
    fundBasic(pool, code),
    navSeries(pool, code, 120),
    latestHoldings(pool, code),
    estimateSeries(pool, code)
  ])
  if (!basic) {
    console.warn(`[analyze] ${code} 跳过：fund_basic 无此基金，先 --fund ${code}`)
    return null
  }
  if (nav.length < 5) {
    console.warn(`[analyze] ${code} 跳过：净值数据不足（${nav.length} 条）`)
    return null
  }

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
  const portfolioBlock = await loadPortfolioContext(pool, userId, code, ctx.portfolioCache)

  // 规则引擎参考分：只在有策略需要时计算一次（自主策略不注入规则分，避免锚定）
  let ruleBlock: string | null = null
  if (needRuleBlock && ctx.rulesInLLM !== false) {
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

  // 池内趋势排名：单基金分析也看到跨基金相对强弱（多策略批量共享同一份）
  const poolRankingBlock = needPoolRanking
    ? await loadPoolRanking(pool, userId, ctx.poolRankingCache)
    : null

  const policy = {
    takeProfitPct:
      ctx.takeProfitPct && ctx.takeProfitPct > 0 ? ctx.takeProfitPct : DEFAULT_POLICY.takeProfitPct,
    stopLossPct:
      ctx.stopLossPct && ctx.stopLossPct > 0 ? ctx.stopLossPct : DEFAULT_POLICY.stopLossPct
  }

  return {
    code,
    basic,
    nav,
    holdings,
    estimate,
    position,
    capital,
    fundTarget,
    holdingPath,
    news,
    timeCtx,
    metricsBlock,
    portfolioBlock,
    ruleBlock,
    valuationBlock,
    poolRankingBlock,
    policy
  }
}

/** 用已准备好的数据按单个策略调用 LLM 并解析 */
async function runStrategyOnPrepared(
  prepared: PreparedFundData,
  strategy: StrategyId
): Promise<AnalyzeResult | null> {
  const { code, basic } = prepared
  const strategyDef = getStrategy(strategy)
  const meta = strategyDef.meta

  const userPrompt = buildUserPrompt({
    fundName: basic.name,
    code,
    nav: prepared.nav,
    holdings: prepared.holdings,
    news: prepared.news,
    position: prepared.position,
    capital: prepared.capital,
    fundTarget: prepared.fundTarget,
    holdingPath: prepared.holdingPath,
    // 是否展示规则止盈/止损阈值由策略声明：自主类策略不展示，避免被规则锚定
    policy: strategyDef.includePolicyThresholds ? prepared.policy : null,
    timeCtx: prepared.timeCtx,
    estimate: prepared.estimate,
    metricsBlock: prepared.metricsBlock,
    portfolioBlock: prepared.portfolioBlock,
    ruleBlock: strategyDef.includeRuleBlock ? prepared.ruleBlock : null,
    valuationBlock: prepared.valuationBlock,
    poolRankingBlock: strategyDef.includePoolRanking ? prepared.poolRankingBlock : null
  })
  const raw = await chatComplete(
    [
      { role: 'system', content: strategyDef.systemPrompt(prepared.policy) },
      { role: 'user', content: userPrompt }
    ],
    // 规则策略 temperature=0：实测同一份数据、同一个 prompt 重复 3 次，0.3 会出现 hold/add/hold 混合（采样噪声），
    // 而 0 时 8/8 基金结果完全可复现（scripts/ab-prompt-compare.mjs --repeat 3 --temp 0）。
    // 自主策略 temperature=0.7：允许模型独立发挥，不追求与规则策略可复现。
    // maxTokens：已请求关闭思考（thinking.disabled）；若某些中转源忽略该参数，reasoning 仍会占用额度，
    // 留出长文分析 + 少量思考的余量，避免 content 被截空。
    { temperature: meta.temperature, maxTokens: meta.maxTokens }
  )
  const parsed = parseAdvice(raw)
  if (!parsed) {
    console.error(`[analyze] ${code} [${meta.name}] LLM 输出解析失败: ${raw.slice(0, 200)}`)
    return null
  }
  console.log(
    `[analyze] ${code} ${basic.name} [${meta.name}] → ${parsed.action}（置信 ${parsed.confidence}）: ${parsed.reason.slice(0, 60)}`
  )
  return { ...parsed, strategy }
}

/** 单基金 AI 分析主流程；返回 null 表示跳过（未配置 Key / 数据不足 / 解析失败）。
 *  userId：持仓成本按该用户计算（多用户 M9，建议基于各自持仓）；默认 1=guanxin */
export async function analyzeFund(
  ctx: AnalyzeContext,
  code: string,
  cost: number | null = null,
  userId = 1
): Promise<AnalyzeResult | null> {
  const strategy: StrategyId = ctx.strategy ?? 'rule'
  const strategyDef = getStrategy(strategy)
  const prepared = await prepareFundData(
    ctx,
    code,
    cost,
    userId,
    strategyDef.includeRuleBlock && ctx.rulesInLLM !== false,
    Boolean(strategyDef.includePoolRanking)
  )
  if (!prepared) return null
  return runStrategyOnPrepared(prepared, strategy)
}

/**
 * 多策略分析：同一只基金的数据只取一次，再按所选策略各自调用 LLM（策略间互不影响）。
 * 任一策略失败不影响其他策略；全部失败返回空 advices 与 errors。
 */
export async function analyzeFundWithStrategies(
  ctx: AnalyzeContext,
  code: string,
  cost: number | null,
  userId: number,
  strategies: unknown
): Promise<MultiAnalyzeResult> {
  const list = normalizeStrategies(strategies)
  const out: MultiAnalyzeResult = { advices: [], errors: [] }
  const needRuleBlock =
    ctx.rulesInLLM !== false && list.some((s) => getStrategy(s).includeRuleBlock)
  const needPoolRanking = list.some((s) => Boolean(getStrategy(s).includePoolRanking))
  let prepared: PreparedFundData | null = null
  try {
    prepared = await prepareFundData(ctx, code, cost, userId, needRuleBlock, needPoolRanking)
  } catch (e) {
    const msg = (e as Error).message
    console.error(`[analyze] ${code} 取数/组装异常: ${msg}`)
    for (const s of list) out.errors.push({ strategy: s, error: msg })
    return out
  }
  if (!prepared) {
    for (const s of list)
      out.errors.push({ strategy: s, error: '未产出建议（未配置 Key / 数据不足）' })
    return out
  }
  for (const s of list) {
    try {
      const r = await runStrategyOnPrepared(prepared, s)
      if (r) out.advices.push(r)
      else out.errors.push({ strategy: s, error: '未产出建议（解析失败）' })
    } catch (e) {
      const msg = (e as Error).message
      console.error(`[analyze] ${code} [${strategyMeta(s).name}] 异常: ${msg}`)
      out.errors.push({ strategy: s, error: msg })
    }
  }
  return out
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
    `INSERT INTO ds_advice (fund_code, trade_date, action, reason, confidence, suggested_pct, response_raw, user_id, strategy, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
    [
      code,
      tradeDate,
      r.action,
      r.reason,
      r.confidence,
      r.suggestedPct,
      JSON.stringify({ raw: r.raw, strategy: r.strategy }),
      userId,
      r.strategy ?? 'rule'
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
