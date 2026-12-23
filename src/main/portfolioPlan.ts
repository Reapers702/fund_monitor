// AI 组合全局配置建议：一次性看全部自选基金（趋势/估值/新闻/当前持仓/资金），
// 输出未来 2~4 周的目标权重（含现金），解决"逐基金分析只看到单只基金、看不到相对强弱"的问题。
//
// 设计依据（scripts/replay-prompt.mjs 历史回放）：
//   - 日频调仓会被 C 类基金 <7 天 1.5% 赎回费吃掉 5%~8% 收益；因此本建议面向双周/月度调仓；
//   - "趋势筛选（近20日>0 且站上20日线）+ 低换手 + 现金防守"在两段历史窗口均跑赢等权基准；
//   - 新闻只用于风险否决，不作为追涨依据。
import type { Pool } from 'pg'
import { chatComplete } from './llm/deepseek'
import { listFunds } from './storage/queries'
import { navSeries, latestHoldings } from './storage/queries'
import type { NavPoint } from './storage/queries'
import { recentNewsForFunds } from './news/reader'
import { computeFundMetrics, computeRelativeStrength } from './analyzer/metrics'
import { BENCHMARK_NAME, loadBenchmarkNav } from './crawler/benchmark'
import { loadIndexValuation } from './analyzer/valuation'
import { computeCapitalSummary, listPositions, listTrades } from './position/position'
import { todayStr } from './analyzer/analyze'
import { loadConfig } from './config'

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
  action: 'buy' | 'sell' | 'hold'
  /** 卖出但该基金近 7 天有买入时的赎回费提醒 */
  feeWarning: string | null
}

export interface PortfolioPlan {
  id: number | null
  tradeDate: string
  createdAt: string
  model: string
  /** 资金口径：有「计划投入」用计划投入，否则用当前市值 */
  totalCapital: number
  capitalBasis: 'budget' | 'marketValue'
  cashPct: number
  cashAmount: number
  currentCash: number
  items: PortfolioPlanItem[]
  marketView: string
  reason: string
  summary: string
}

export interface ParsedPortfolioPlan {
  cashPct: number
  /** code -> 目标占比 %（0~100，基金合计 ≤ 100） */
  weights: Record<string, number>
  marketView: string
  reason: string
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
      marketView?: unknown
      reason?: unknown
    }
    const cashRaw = Number(j.cashPct)
    if (!Number.isFinite(cashRaw)) return null
    const allocations = Array.isArray(j.allocations) ? j.allocations : []
    const weights: Record<string, number> = {}
    for (const a of allocations) {
      const item = a as { code?: unknown; weightPct?: unknown }
      const code = String(item?.code ?? '').trim()
      const w = Number(item?.weightPct)
      if (!validCodes.includes(code) || !Number.isFinite(w)) continue
      weights[code] = (weights[code] ?? 0) + Math.max(0, Math.min(100, w))
    }
    const cash = Math.max(0, Math.min(100, cashRaw))
    const total = cash + Object.values(weights).reduce((a, b) => a + b, 0)
    if (total <= 0) {
      return {
        cashPct: 100,
        weights: {},
        marketView: String(j.marketView ?? ''),
        reason: String(j.reason ?? '')
      }
    }
    // 归一化到 100（模型偶尔差几个百分点，避免整条作废）
    const scale = 100 / total
    const outW: Record<string, number> = {}
    for (const [code, w] of Object.entries(weights)) outW[code] = +(w * scale).toFixed(2)
    return {
      cashPct: +(cash * scale).toFixed(2),
      weights: outW,
      marketView: String(j.marketView ?? '').trim(),
      reason: String(j.reason ?? '').trim()
    }
  } catch {
    return null
  }
}

const SYSTEM_PROMPT = `你是一位以趋势跟踪为主的 A 股场外基金组合经理，负责对用户的全部自选基金做全局资产配置。你看到的是全池数据（不是单只基金），请做出组合层面的目标权重决策。
目标：未来 2~4 周（双周/月度调仓）让组合收益尽可能高，同时控制最大回撤。现金视为无风险资产，收益为 0。场外基金持有不足 7 个自然日通常收 1.5% 赎回费，因此必须低换手。
决策框架：
1. 趋势筛选：只配置“近20日收益 > 0”且“最新净值站在20日均线之上”的基金；没有基金满足 → 100% 现金。
2. 相对强弱：在合格基金中按 近20日动量（主）、近60日动量、相对沪深300的20日超额、相对20/60日均线位置 综合排序，选 1~3 只最强趋势基金；单只 30%~50%，最多 3 只；优先不同板块。
3. 趋势破坏才退出：持有基金近20日收益转负、跌破20日均线、或触发止损线时才卖出；不因单日波动/排名微小变化换仓。本次给的是未来 2~4 周的目标权重，不是日内交易指令。
4. 近7天有买入的基金：除非触发止损/明确重大利空，否则尽量不要立即卖出（会有 1.5% 赎回费）；可以在理由中说明延后卖出。
5. 市场防守：若沪深300在20日均线下方且池内只有 ≤1 只基金站上20日线，可提高现金比例（如 50%~100%）。
6. 新闻只作风险否决：监管调查/处罚、业绩暴雷、大额减持、行业政策冲击等重大利空时降低或清零权重；普通利好/情绪新闻不能单独作为买入依据；低估值不是买入理由，不抄底、不摊平、不追单日暴涨。
7. 只依据提供的数据判断，不编造未提供的信息。
输出且仅输出一个 JSON 对象（不要 markdown 代码块、不要额外文字）：
{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字}], "marketView":"不超过40字", "reason":"不超过150字"}
约束：cashPct 与 weightPct 均为 0~100 数字，cashPct + ΣweightPct = 100；不配置的基金不要列入；只能使用给定的基金代码。`

function pct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '--'
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`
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

interface FundPlanData {
  code: string
  name: string
  ret5: number | null
  ret20: number | null
  ret60: number | null
  vol: number | null
  maxDD: number | null
  ma20Dev: number | null
  ma60Dev: number | null
  excess20: number | null
  excess60: number | null
  pePctl: number | null
  pbPctl: number | null
  news: { title: string; summary: string; sentiment: string; date: string }[]
  currentValue: number
  currentPct: number
  recentBuy7d: boolean
}

function newsLine(n: { title: string; summary: string; sentiment: string; date: string }): string {
  const head = n.title || '(无标题)'
  const sum = n.summary ? `｜${n.summary.slice(0, 46)}` : ''
  return `[${n.date}|${n.sentiment || '未知情绪'}] ${head.slice(0, 42)}${sum}`
}

function buildUserPrompt(
  planMeta: {
    date: string
    totalCapital: number
    capitalBasis: 'budget' | 'marketValue'
    marketValue: number
    spareCash: number | null
    bench: { ret20: number | null; ma20Dev: number | null } | null
  },
  funds: FundPlanData[]
): string {
  const lines: string[] = []
  lines.push(`分析日期：${planMeta.date}（收盘后）。场外基金按下一交易日收盘净值成交。`)
  lines.push(
    `组合资金：计划口径总资金 ${planMeta.totalCapital.toFixed(0)} 元（${planMeta.capitalBasis === 'budget' ? '按「计划投入基金市场」' : '未设计划投入，按当前市值'}）；当前持仓市值 ${planMeta.marketValue.toFixed(0)} 元；当前闲置资金 ${planMeta.spareCash === null ? '未设置' : planMeta.spareCash.toFixed(0) + ' 元'}。`
  )
  if (planMeta.bench) {
    lines.push(
      `市场基准：沪深300 近20日 ${pct(planMeta.bench.ret20)}，相对20日均线 ${pct(planMeta.bench.ma20Dev)}。`
    )
  }
  const qualified = funds.filter((f) => (f.ret20 ?? -1) > 0 && (f.ma20Dev ?? -1) > 0).length
  lines.push(
    `池内概况：共 ${funds.length} 只基金，其中 ${qualified} 只满足“近20日收益>0 且站上20日均线”。`
  )
  lines.push('')
  lines.push('基金池（截至 T 收盘；当前占比=当前市值/总资金口径；估值分位为 0~100% 越低越便宜）：')
  for (const f of funds) {
    const val =
      f.pePctl === null && f.pbPctl === null
        ? '估值 --'
        : `PE分位 ${f.pePctl === null ? '--' : (f.pePctl * 100).toFixed(0) + '%'} PB分位 ${f.pbPctl === null ? '--' : (f.pbPctl * 100).toFixed(0) + '%'}`
    lines.push(
      `${f.code} ${f.name}｜当前占比 ${f.currentPct.toFixed(1)}%${f.currentValue > 0 ? `（${f.currentValue.toFixed(0)}元）` : ''}${f.recentBuy7d ? ' [近7天有买入]' : ''}\n` +
        `  近5日 ${pct(f.ret5)}｜近20日 ${pct(f.ret20)}｜近60日 ${pct(f.ret60)}｜20日线偏离 ${pct(f.ma20Dev)}｜60日线偏离 ${pct(f.ma60Dev)}｜波动 ${f.vol === null ? '--' : f.vol.toFixed(1) + '%'}｜最大回撤 ${pct(f.maxDD)}｜超额20/60日 ${pct(f.excess20)}/${pct(f.excess60)}｜${val}`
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
    '输出格式（只输出 JSON）：{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字}], "marketView":"不超过40字", "reason":"不超过150字"}；cashPct + ΣweightPct = 100；只使用上面出现的基金代码。'
  )
  return lines.join('\n')
}

/** 生成并持久化一条组合配置建议（真实调用 LLM） */
export async function generatePortfolioPlan(
  pool: Pool,
  aiFundPool: Pool,
  userId: number
): Promise<PortfolioPlan> {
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

  const totalCapital = capital.marketBudget > 0 ? capital.marketBudget : capital.marketValue
  const capitalBasis: 'budget' | 'marketValue' = capital.marketBudget > 0 ? 'budget' : 'marketValue'

  const posByFund = new Map(positions.map((p) => [p.fundCode, p]))
  const recentBuy7d = new Set<string>()
  const now = Date.now()
  for (const t of trades) {
    if (t.tradeType !== 'buy') continue
    const ts = new Date(t.tradeDate).getTime()
    if (Number.isFinite(ts) && now - ts >= 0 && now - ts < 7 * 86400000) recentBuy7d.add(t.fundCode)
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
        navSeries(pool, f.code, 120),
        latestHoldings(pool, f.code),
        loadIndexValuation(pool, f.name)
      ])
      const m = computeFundMetrics(nav)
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
      const currentValue = posByFund.get(f.code)?.marketValue ?? 0
      return {
        code: f.code,
        name: f.name,
        ret5: navRet(nav, 5),
        ret20: m.ret20,
        ret60: m.ret60,
        vol: m.annualizedVol,
        maxDD: m.maxDrawdown,
        ma20Dev: smaDev(nav, 20),
        ma60Dev: smaDev(nav, 60),
        excess20: excess(20),
        excess60: excess(60),
        pePctl: valuation?.pePercentile ?? null,
        pbPctl: valuation?.pbPercentile ?? null,
        news,
        currentValue,
        currentPct: totalCapital > 0 ? (currentValue / totalCapital) * 100 : 0,
        recentBuy7d: recentBuy7d.has(f.code)
      }
    })
  )
  // 按趋势强弱排序展示/喂给模型（模型本身仍需综合判断）
  fundData.sort((a, b) => (b.ret20 ?? -999) - (a.ret20 ?? -999))

  const tradeDate = todayStr()
  const userPrompt = buildUserPrompt(
    {
      date: tradeDate,
      totalCapital,
      capitalBasis,
      marketValue: capital.marketValue,
      spareCash: capital.spareCash,
      bench: benchStats
    },
    fundData
  )

  let parsed: ParsedPortfolioPlan | null = null
  let lastRaw = ''
  for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
    const raw = await chatComplete(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            attempt === 0 ? userPrompt : `${userPrompt}\n注意：只输出一个严格合法的 JSON 对象。`
        }
      ],
      { temperature: 0, maxTokens: 1200 }
    )
    lastRaw = raw
    parsed = parsePortfolioPlan(
      raw,
      fundData.map((f) => f.code)
    )
  }
  if (!parsed) {
    throw new Error(`AI 组合配置解析失败: ${lastRaw.slice(0, 200)}`)
  }

  const items: PortfolioPlanItem[] = fundData
    .map((f) => {
      const targetPct = parsed!.weights[f.code] ?? 0
      const targetAmount = (targetPct / 100) * totalCapital
      const deltaAmount = targetAmount - f.currentValue
      const threshold = Math.max(100, totalCapital * 0.01) // 差额 <1% 总资金视为无需操作
      const action: PortfolioPlanItem['action'] =
        Math.abs(deltaAmount) < threshold ? 'hold' : deltaAmount > 0 ? 'buy' : 'sell'
      const feeWarning =
        action === 'sell' && f.recentBuy7d
          ? '该基金近7天有买入，立即卖出会收1.5%赎回费；非止损/重大利空建议满7天后再卖'
          : null
      return {
        code: f.code,
        name: f.name,
        targetPct: +targetPct.toFixed(2),
        targetAmount: +targetAmount.toFixed(2),
        currentValue: +f.currentValue.toFixed(2),
        currentPct: +f.currentPct.toFixed(2),
        deltaAmount: +deltaAmount.toFixed(2),
        action,
        feeWarning
      }
    })
    // 只展示需要关注的行（有目标配置或有当前持仓）；纯 0/0 的基金不占屏
    .filter((x) => x.targetPct > 0 || x.currentValue > 0)
    .sort((a, b) => b.targetPct - a.targetPct || b.currentValue - a.currentValue)

  const cashAmount = (parsed.cashPct / 100) * totalCapital
  const topTargets = items.filter((x) => x.targetPct > 0)
  const summary =
    `目标现金 ${parsed.cashPct.toFixed(1)}%` +
    (topTargets.length > 0
      ? `；配置 ${topTargets.map((x) => `${x.code} ${x.targetPct.toFixed(0)}%`).join(' / ')}`
      : '；暂不配置基金') +
    `。建议双周/月度调仓执行，避免日频买卖产生 1.5% 短期赎回费。`

  const plan: PortfolioPlan = {
    id: null,
    tradeDate,
    createdAt: new Date().toISOString(),
    model: loadConfig().deepseek.model,
    totalCapital: +totalCapital.toFixed(2),
    capitalBasis,
    cashPct: parsed.cashPct,
    cashAmount: +cashAmount.toFixed(2),
    currentCash: +(capital.spareCash ?? 0).toFixed(2),
    items,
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

/** 读取最新一条已保存的组合建议（无则返回 null） */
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
  return {
    ...row.plan,
    id: row.id,
    createdAt: row.created_at.toISOString()
  }
}
