// 聚合查询层（渲染进程经 IPC 调用，只读）
// 拆分自各 repo 的只读逻辑：列表 / 净值序列 / 估值序列 / 持仓 / 建议 / 股票行情
import type { Pool } from 'pg'
import type { PortfolioHolding } from '../portfolio/portfolio'
import type { NavLike } from '../analyzer/metrics'
import { strategyOrder } from '../analyzer/strategies'
import { latestTradingDayStr } from '../scheduler/tradingCalendar'

/**
 * pg DATE 列（node-postgres 解析为本地时区 00:00 的 Date）转 YYYY-MM-DD。
 * 必须取本地字段：用 toISOString() 会按 UTC 输出，东八区日期少一天（如 08-14 变 08-13）。
 */
function dateOnly(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ---------- 基金列表 ----------

export interface FundCard {
  code: string
  name: string
  isActive: number
  latestNav: string | null // YYYY-MM-DD
  latestNavDate: string | null
  navChangePct: number | null // 当日涨跌（净值数据自带 jzzzl）
  navFetchedAt: string | null // 最新净值入库（抓取）时间，ISO
  navPending: boolean // 最近交易日的净值还没公布（净值 T+1 公布：当天盘中看到的必然是上一交易日的净值）
  estPct: number | null // 盘中估值（最新一次采样）
  estTime: string | null
  estSource: string | null // tracking_index / theme_etf
  holdingsDate: string | null
  adviceAction: string | null // 最新 AI 建议（优先规则策略，其次最新）：add / reduce / hold
  adviceConfidence: number | null
  adviceDate: string | null // 建议交易日 YYYY-MM-DD
  /** 各策略最新一条建议（多策略对比展示用；按规则→自主排序） */
  advices: { strategy: string; action: string; confidence: number | null; date: string }[]
}

export async function listFunds(pool: Pool, userId: number): Promise<FundCard[]> {
  const r = await pool.query<{
    fund_code: string
    fund_name: string
    is_active: number
    trade_date: Date | null
    dwjz: string | null
    jzzzl: string | null
    created_at: Date | null
    holdings_date: string | null
  }>(
    `SELECT f.fund_code, f.fund_name, uf.is_active,
            n.trade_date, n.dwjz, n.jzzzl, n.created_at,
            (SELECT to_char(max(report_date), 'YYYY-MM-DD') FROM fund_holdings h WHERE h.fund_code = f.fund_code) AS holdings_date
     FROM user_fund uf
     JOIN fund_basic f ON f.fund_code = uf.fund_code
     LEFT JOIN LATERAL (
       SELECT trade_date, dwjz, jzzzl, created_at FROM fund_nav_daily
       WHERE fund_code = f.fund_code ORDER BY trade_date DESC LIMIT 1
     ) n ON true
     WHERE uf.user_id = $1
     ORDER BY uf.is_active DESC, f.fund_code`,
    [userId]
  )
  // 各策略最新一条建议（多策略：规则/自主各自展示；老数据 strategy 默认 rule）
  const advs = await pool.query<{
    fund_code: string
    strategy: string
    action: string
    confidence: string | null
    trade_date: string
  }>(
    `SELECT DISTINCT ON (fund_code, strategy)
            fund_code, strategy, action, confidence,
            to_char(trade_date, 'YYYY-MM-DD') AS trade_date
     FROM ds_advice
     WHERE user_id = $1
     ORDER BY fund_code, strategy, trade_date DESC, id DESC`,
    [userId]
  )
  const advMap = new Map<string, { strategy: string; action: string; confidence: number | null; date: string }[]>()
  for (const a of advs.rows) {
    const arr = advMap.get(a.fund_code) ?? []
    arr.push({
      strategy: a.strategy ?? 'rule',
      action: a.action,
      confidence: a.confidence === null ? null : Number(a.confidence),
      date: a.trade_date
    })
    advMap.set(a.fund_code, arr)
  }
  for (const arr of advMap.values()) arr.sort((x, y) => strategyOrder(x.strategy) - strategyOrder(y.strategy))
  // 估值单独查（最新一次采样；盘中高频，无需按服务器日期过滤——采样本身就在交易时段）
  const ests = await pool.query<{ fund_code: string; est_pct: string | null; est_time: Date; source: string }>(
    `SELECT DISTINCT ON (fund_code) fund_code, est_pct, est_time, source
     FROM fund_estimate
     ORDER BY fund_code, est_time DESC`
  )
  const estMap = new Map(ests.rows.map((e) => [
    e.fund_code,
    { estPct: e.est_pct === null ? null : Number(e.est_pct), estTime: e.est_time.toISOString(), estSource: e.source }
  ]))
  // 净值 T+1 公布：库里最新净值日期 < 最近交易日 = 这一交易日的净值还没出（用静态表判断，无网络开销）
  const navTarget = latestTradingDayStr()
  return r.rows.map((row) => {
    const navDate = row.trade_date ? dateOnly(row.trade_date) : null
    const advList = advMap.get(row.fund_code) ?? []
    const primary = advList.find((a) => a.strategy === 'rule') ?? advList[0]
    return {
      code: row.fund_code,
      name: row.fund_name,
      isActive: row.is_active,
      latestNav: row.dwjz === null ? null : Number(row.dwjz).toFixed(4),
      latestNavDate: navDate,
      navChangePct: row.jzzzl === null ? null : Number(row.jzzzl),
      navFetchedAt: row.created_at ? row.created_at.toISOString() : null,
      navPending: navDate === null || navDate < navTarget,
      ...(estMap.get(row.fund_code) ?? { estPct: null, estTime: null, estSource: null }),
      holdingsDate: row.holdings_date,
      adviceAction: primary?.action ?? null,
      adviceConfidence: primary?.confidence ?? null,
      adviceDate: primary?.date ?? null,
      advices: advList
    }
  })
}

// ---------- 净值/估值序列（详情页图表） ----------

export interface NavPoint {
  date: string
  nav: number
  changePct: number | null
}

/** 近 N 天净值序列（含每期累计涨跌，图表用） */
export async function navSeries(pool: Pool, code: string, days = 120): Promise<NavPoint[]> {
  const r = await pool.query<{ trade_date: Date; dwjz: string; jzzzl: string | null }>(
    `SELECT trade_date, dwjz, jzzzl FROM fund_nav_daily
     WHERE fund_code = $1
     ORDER BY trade_date DESC LIMIT $2`,
    [code, days]
  )
  return r.rows
    .reverse()
    .map((x) => ({
      date: dateOnly(x.trade_date),
      nav: Number(x.dwjz),
      changePct: x.jzzzl === null ? null : Number(x.jzzzl)
    }))
}

export interface EstPoint {
  time: string // ISO
  pct: number | null
  source: string
}

export async function estimateSeries(pool: Pool, code: string): Promise<EstPoint[]> {
  // 最近 24h 采样（避免服务器/客户端时区导致的跨天边界漏查；盘中采样天然集中在本时段）
  const r = await pool.query<{ est_time: Date; est_pct: string | null; source: string }>(
    `SELECT est_time, est_pct, source FROM fund_estimate
     WHERE fund_code = $1 AND est_time > now() - interval '24 hours'
     ORDER BY est_time`,
    [code]
  )
  return r.rows.map((x) => ({ time: x.est_time.toISOString(), pct: x.est_pct === null ? null : Number(x.est_pct), source: x.source }))
}

// ---------- 持仓 + 个股行情 ----------

export interface HoldingWithStock {
  rank: number
  stockCode: string | null
  stockName: string | null
  weight: number | null
  lastClose: number | null
  lastPct: number | null // 近10日累计涨跌（首尾收盘）
  klineCount: number
}

export async function latestHoldings(pool: Pool, code: string): Promise<{ reportDate: string | null; rows: HoldingWithStock[] }> {
  const r = await pool.query<{ report_date: Date; rank: number; stock_code: string | null; stock_name: string | null; weight: string | null }>(
    `SELECT report_date, rank, stock_code, stock_name, weight FROM fund_holdings
     WHERE fund_code = $1 AND report_date = (SELECT max(report_date) FROM fund_holdings WHERE fund_code = $1)
     ORDER BY rank`,
    [code]
  )
  if (r.rows.length === 0) return { reportDate: null, rows: [] }
  const reportDate = dateOnly(r.rows[0].report_date)
  const codes = [...new Set(r.rows.map((x) => x.stock_code).filter((x): x is string => Boolean(x)))]

  // 一次查询取全部重仓股各自最近 10 个交易日收盘价（原先逐只查 = 最多 10 次往返）
  const closesByStock = new Map<string, number[]>()
  if (codes.length > 0) {
    const k = await pool.query<{ stock_code: string; close: string }>(
      `SELECT stock_code, close FROM (
         SELECT stock_code, close,
                row_number() OVER (PARTITION BY stock_code ORDER BY trade_date DESC) AS rn
         FROM stock_daily WHERE stock_code = ANY($1)
       ) t WHERE rn <= 10 ORDER BY stock_code, rn`,
      [codes]
    )
    for (const row of k.rows) {
      const arr = closesByStock.get(row.stock_code) ?? []
      arr.push(Number(row.close))
      closesByStock.set(row.stock_code, arr)
    }
  }

  const out: HoldingWithStock[] = r.rows.map((row) => {
    const closes = row.stock_code ? (closesByStock.get(row.stock_code) ?? []) : []
    const klineCount = closes.length
    const lastPct = klineCount >= 2 && closes[closes.length - 1] !== 0
      ? ((closes[0] - closes[closes.length - 1]) / closes[closes.length - 1]) * 100
      : null
    return {
      rank: row.rank,
      stockCode: row.stock_code,
      stockName: row.stock_name,
      weight: row.weight === null ? null : Number(row.weight),
      lastClose: closes[0] ?? null,
      lastPct,
      klineCount
    }
  })
  return { reportDate, rows: out }
}

// ---------- 基金详情基本信息 ----------

export interface FundBasicRow {
  code: string
  name: string
  fullName: string | null
  manager: string | null
  keeper: string | null
  foundDate: string | null
  navCount: number
}

export async function fundBasic(pool: Pool, code: string): Promise<FundBasicRow | null> {
  const r = await pool.query<{
    fund_code: string
    fund_name: string
    fund_full_name: string | null
    manager: string | null
    keeper: string | null
    found_date: Date | null
    nav_count: string
  }>(
    `SELECT f.fund_code, f.fund_name, f.fund_full_name, f.manager, f.keeper, f.found_date,
            (SELECT count(*)::text FROM fund_nav_daily n WHERE n.fund_code = f.fund_code) AS nav_count
     FROM fund_basic f WHERE f.fund_code = $1`,
    [code]
  )
  const x = r.rows[0]
  if (!x) return null
  return {
    code: x.fund_code,
    name: x.fund_name,
    fullName: x.fund_full_name,
    manager: x.manager,
    keeper: x.keeper,
    foundDate: x.found_date ? dateOnly(x.found_date) : null,
    navCount: Number(x.nav_count)
  }
}

// ---------- AI 建议（ds_advice） ----------

export interface AdviceRow {
  id: number
  tradeDate: string
  action: string
  reason: string | null
  confidence: number | null
  suggestedPct: number | null // 建议该基金占组合比例 %（模型未给出为 null）
  /** 策略标识：rule=规则主导 / autonomous=自主判断（老数据默认 rule） */
  strategy: string
  createdAt: string
}

export async function adviceList(pool: Pool, code: string, userId: number, limit = 20): Promise<AdviceRow[]> {
  const r = await pool.query<{
    id: number
    trade_date: Date
    action: string
    reason: string | null
    confidence: string | null
    suggested_pct: string | null
    strategy: string | null
    created_at: Date
  }>(
    `SELECT id, trade_date, action, reason, confidence, suggested_pct, strategy, created_at FROM ds_advice
     WHERE fund_code = $1 AND user_id = $2 ORDER BY trade_date DESC, id DESC LIMIT $3`,
    [code, userId, limit]
  )
  return r.rows.map((x) => ({
    id: x.id,
    tradeDate: dateOnly(x.trade_date),
    action: x.action,
    reason: x.reason,
    confidence: x.confidence === null ? null : Number(x.confidence),
    suggestedPct: x.suggested_pct === null ? null : Number(x.suggested_pct),
    strategy: x.strategy ?? 'rule',
    createdAt: x.created_at.toISOString()
  }))
}

// ---------- 组合视角（持仓页：跨基金重仓股重叠 / 集中度 / 相关性） ----------

/** 批量取多只基金各自最新报告期的重仓股（一次查询，避免逐基金 N+1） */
export async function latestHoldingsBatch(pool: Pool, codes: string[]): Promise<Map<string, PortfolioHolding[]>> {
  const out = new Map<string, PortfolioHolding[]>()
  if (codes.length === 0) return out
  const r = await pool.query<{ fund_code: string; stock_code: string | null; stock_name: string | null; weight: string | null }>(
    `SELECT fund_code, stock_code, stock_name, weight
     FROM (
       SELECT h.fund_code, h.stock_code, h.stock_name, h.weight, h.rank,
              h.report_date, max(h.report_date) OVER (PARTITION BY h.fund_code) AS mx
       FROM fund_holdings h
       WHERE h.fund_code = ANY($1)
     ) t
     WHERE report_date = mx
     ORDER BY fund_code, rank`,
    [codes]
  )
  for (const row of r.rows) {
    const list = out.get(row.fund_code) ?? []
    list.push({
      stockCode: row.stock_code,
      stockName: row.stock_name,
      weight: row.weight === null ? null : Number(row.weight)
    })
    out.set(row.fund_code, list)
  }
  return out
}

/** 批量取多只基金近 days 个自然日的净值（升序），用于组合相关性对齐 */
export async function navSeriesBatch(pool: Pool, codes: string[], days = 180): Promise<Map<string, NavLike[]>> {
  const out = new Map<string, NavLike[]>()
  if (codes.length === 0) return out
  const r = await pool.query<{ fund_code: string; trade_date: Date; dwjz: string }>(
    `SELECT fund_code, trade_date, dwjz FROM fund_nav_daily
     WHERE fund_code = ANY($1) AND trade_date > CURRENT_DATE - make_interval(days => $2)
     ORDER BY fund_code, trade_date`,
    [codes, days]
  )
  for (const row of r.rows) {
    const list = out.get(row.fund_code) ?? []
    list.push({ date: dateOnly(row.trade_date), nav: Number(row.dwjz) })
    out.set(row.fund_code, list)
  }
  return out
}

// ---------- 估值说明页（各基金当前估值方式） ----------

export interface EstimateGuideRow {
  code: string
  name: string
  isActive: number
  latestSource: string | null // fund_estimate 最新一次采样的 source
  latestPct: number | null
  latestTime: string | null
  holdingsDate: string | null // 最近季报报告期（T3 兜底是否可用）
}

/** 估值说明页数据：当前用户自选基金 + 最新估值来源 + 最近持仓报告期 */
export async function estimateGuide(pool: Pool, userId: number): Promise<EstimateGuideRow[]> {
  const funds = await pool.query<{ fund_code: string; fund_name: string; is_active: number }>(
    `SELECT f.fund_code, f.fund_name, uf.is_active
     FROM user_fund uf JOIN fund_basic f ON f.fund_code = uf.fund_code
     WHERE uf.user_id = $1
     ORDER BY uf.is_active DESC, f.fund_code`,
    [userId]
  )
  const ests = await pool.query<{ fund_code: string; est_pct: string | null; est_time: Date; source: string }>(
    `SELECT DISTINCT ON (fund_code) fund_code, est_pct, est_time, source
     FROM fund_estimate
     ORDER BY fund_code, est_time DESC`
  )
  const estMap = new Map(ests.rows.map((e) => [
    e.fund_code,
    { latestSource: e.source, latestPct: e.est_pct === null ? null : Number(e.est_pct), latestTime: e.est_time.toISOString() }
  ]))
  const holdings = await pool.query<{ fund_code: string; report_date: Date }>(
    `SELECT DISTINCT ON (fund_code) fund_code, report_date
     FROM fund_holdings
     ORDER BY fund_code, report_date DESC`
  )
  const holdingsMap = new Map(holdings.rows.map((h) => [h.fund_code, dateOnly(h.report_date)]))
  return funds.rows.map((f) => ({
    code: f.fund_code,
    name: f.fund_name,
    isActive: f.is_active,
    ...(estMap.get(f.fund_code) ?? { latestSource: null, latestPct: null, latestTime: null }),
    holdingsDate: holdingsMap.get(f.fund_code) ?? null
  }))
}

// ---------- 估值误差统计（估值说明页：T1/T2/T3 可信度验证） ----------

export interface EstimateDiffStat {
  fundCode: string
  fundName: string
  source: string
  samples: number // 参与统计的交易日数
  avgAbsDiff: number | null // 平均绝对误差（百分点）
  avgDiff: number | null // 平均误差（正 = 估值偏高）
  latestTradeDate: string | null
  latestDiff: number | null
  latestEst: number | null
  latestNav: number | null
}

/** 最近 days 个自然日内当前用户自选基金每种估值方式的误差统计 + 最新一条明细 */
export async function estimateDiffStats(pool: Pool, userId: number, days = 20): Promise<EstimateDiffStat[]> {
  const stats = await pool.query<{
    fund_code: string
    fund_name: string
    source: string
    samples: number
    avg_abs_diff: string | null
    avg_diff: string | null
  }>(
    `SELECT d.fund_code, b.fund_name, d.source,
            count(*)::int AS samples,
            round(avg(abs(d.diff_pct))::numeric, 3) AS avg_abs_diff,
            round(avg(d.diff_pct)::numeric, 3) AS avg_diff
     FROM fund_estimate_diff d
     JOIN fund_basic b ON b.fund_code = d.fund_code
     JOIN user_fund uf ON uf.fund_code = d.fund_code AND uf.user_id = $1
     WHERE d.trade_date > CURRENT_DATE - make_interval(days => $2)
     GROUP BY d.fund_code, b.fund_name, d.source
     ORDER BY d.fund_code, d.source`,
    [userId, days]
  )
  const latest = await pool.query<{
    fund_code: string
    source: string
    trade_date: Date
    diff_pct: string | null
    est_pct: string | null
    nav_pct: string | null
  }>(
    `SELECT DISTINCT ON (fund_code, source) fund_code, source, trade_date, diff_pct, est_pct, nav_pct
     FROM fund_estimate_diff
     ORDER BY fund_code, source, trade_date DESC`
  )
  const latestMap = new Map(latest.rows.map((l) => [`${l.fund_code}|${l.source}`, l]))
  return stats.rows.map((s) => {
    const l = latestMap.get(`${s.fund_code}|${s.source}`)
    return {
      fundCode: s.fund_code,
      fundName: s.fund_name,
      source: s.source,
      samples: s.samples,
      avgAbsDiff: s.avg_abs_diff === null ? null : Number(s.avg_abs_diff),
      avgDiff: s.avg_diff === null ? null : Number(s.avg_diff),
      latestTradeDate: l ? dateOnly(l.trade_date) : null,
      latestDiff: l && l.diff_pct !== null ? Number(l.diff_pct) : null,
      latestEst: l && l.est_pct !== null ? Number(l.est_pct) : null,
      latestNav: l && l.nav_pct !== null ? Number(l.nav_pct) : null
    }
  })
}
