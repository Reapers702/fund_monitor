// AI 分析入口：electron . --analyze <code>  /  --analyze-all（计划书 M6）
// 对基金执行 DeepSeek 分析 → 写 ds_advice；action != hold 触发桌面通知
// runAnalyzeAllCore 供 CLI / IPC（advice:analyzeAll）/ scheduler 共用
import { configPath, ensureConfigFile, loadConfig } from './config'
import { createPool, ensureSchema, createAiFundPool } from './storage/db'
import { analyzeFundWithStrategies, saveAdvice, todayStr } from './analyzer/analyze'
import { normalizeStrategies, strategyMeta } from './analyzer/strategies'
import type { StrategyId } from './analyzer/strategies'
import { notifyAdviceBatch } from './notifier'
import { beginTask, failTask, finishTask, taskStep, taskTick } from './tasks'
import { sleep } from './utils'
import type { Pool } from 'pg'
import type { PortfolioAnalysis } from './portfolio/portfolio'

export interface AnalyzeItemResult {
  code: string
  name: string
  done: boolean
  notified: boolean
  action?: string
  confidence?: number
  reason?: string
  /** 各策略的建议摘要（多策略时每条策略一条） */
  advices?: {
    strategy: StrategyId
    strategyName: string
    action: string
    confidence: number
    reason: string
  }[]
  errors?: { strategy: StrategyId; error: string }[]
}

export interface AnalyzeAllResult {
  total: number
  done: number
  notified: number
  items: AnalyzeItemResult[]
}

/** 对一只基金执行分析并写库（含通知）；503/5xx 服务繁忙按指数退避重试最多 3 次。
 *  userId：建议归属该用户，持仓成本按该用户计算（多用户 M9） */
async function analyzeOne(
  pool: Pool,
  aiFundPool: Pool,
  userId: number,
  code: string,
  name: string,
  rulesInLLM: boolean,
  takeProfitPct: number,
  stopLossPct: number,
  strategies: StrategyId[],
  portfolioCache?: Map<number, Promise<PortfolioAnalysis | null>>,
  poolRankingCache?: Map<number, Promise<string | null>>
): Promise<{
  done: boolean
  notified: boolean
  action?: string
  confidence?: number
  reason?: string
  advices?: AnalyzeItemResult['advices']
  errors?: AnalyzeItemResult['errors']
}> {
  const maxAttempts = 3
  try {
    let out: Awaited<ReturnType<typeof analyzeFundWithStrategies>> = { advices: [], errors: [] }
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      out = await analyzeFundWithStrategies(
        {
          pool,
          aiFundPool,
          rulesInLLM,
          takeProfitPct,
          stopLossPct,
          portfolioCache,
          poolRankingCache
        },
        code,
        null,
        userId,
        strategies
      )
      if (out.advices.length > 0) break
      // 全部失败且是服务繁忙/限流 → 指数退避重试
      const busy = out.errors.some((e) => /503|SERVICE_BUSY|429/.test(e.error))
      if (attempt < maxAttempts - 1 && busy) {
        const delay = 3000 * 2 ** attempt
        console.warn(
          `[analyze] ${code} 服务繁忙，${delay / 1000}s 后重试（${attempt + 1}/${maxAttempts - 1}）`
        )
        await sleep(delay)
        continue
      }
      break
    }
    if (out.advices.length === 0) {
      return { done: false, notified: false, errors: out.errors }
    }
    for (const r of out.advices) await saveAdvice(pool, code, r, todayStr(), userId)

    const summaries = out.advices.map((r) => ({
      strategy: r.strategy,
      strategyName: strategyMeta(r.strategy).name,
      action: r.action,
      confidence: r.confidence,
      reason: r.reason
    }))
    const hasNonHold = summaries.some((x) => x.action !== 'hold')
    if (hasNonHold) notifyAdviceBatch(name, code, summaries)

    const primary = out.advices[0]
    return {
      done: true,
      notified: hasNonHold,
      action: primary.action,
      confidence: primary.confidence,
      reason: primary.reason,
      advices: summaries,
      errors: out.errors.length > 0 ? out.errors : undefined
    }
  } catch (e) {
    console.error(`[analyze] ${code} 分析异常: ${(e as Error).message}`)
    return { done: false, notified: false }
  }
}

/** 核心：串行分析用户各自的自选基金（建议基于各用户持仓，多用户 M9）。不负责连接池生命周期。
 *  skipAnalyzedToday：跳过 trade_date=今日 已有建议记录的基金（scheduler 自动触发用，当日只跑一次；
 *  手动触发（GUI/CLI）传默认 false，保证"想再分析就再分析"）。
 *  userId：只分析该用户的自选（GUI 手动触发与调度器按当前用户执行）；省略 = 全部用户（CLI 用）。 */
export async function runAnalyzeAllCore(
  pool: Pool,
  aiFundPool: Pool,
  skipAnalyzedToday = false,
  userId?: number
): Promise<AnalyzeAllResult> {
  const cfg = loadConfig()
  const rulesInLLM = cfg.analyzer.rulesInLLM
  const takeProfitPct = cfg.alerts.takeProfitPct
  const stopLossPct = cfg.alerts.stopLossPct
  const strategies = normalizeStrategies(cfg.analyzer.strategies)
  const users =
    userId === undefined
      ? await pool.query<{ id: number }>('SELECT id FROM app_user ORDER BY id')
      : { rows: [{ id: userId }] }
  const funds = await pool.query<{ user_id: number; fund_code: string; fund_name: string }>(
    `SELECT uf.user_id, f.fund_code, f.fund_name
     FROM user_fund uf JOIN fund_basic f ON f.fund_code = uf.fund_code
     WHERE uf.is_active = 1${userId === undefined ? '' : ' AND uf.user_id = $1'}
     ORDER BY uf.user_id, f.fund_code`,
    userId === undefined ? [] : [userId]
  )
  const byUser = new Map<number, { fund_code: string; fund_name: string }[]>()
  for (const row of funds.rows) {
    const arr = byUser.get(row.user_id) ?? []
    arr.push({ fund_code: row.fund_code, fund_name: row.fund_name })
    byUser.set(row.user_id, arr)
  }

  // 今日（trade_date）已出过建议的 (user_id, fund_code, strategy)：调度器自动触发时跳过，
  // 避免重启/重开重复分析；只跳过已跑过的策略，新增的策略仍会补跑。
  const analyzedToday = new Set<string>()
  if (skipAnalyzedToday) {
    const r = await pool.query<{ user_id: number; fund_code: string; strategy: string | null }>(
      `SELECT DISTINCT user_id, fund_code, strategy FROM ds_advice WHERE trade_date = $1`,
      [todayStr()]
    )
    for (const row of r.rows) {
      analyzedToday.add(`${row.user_id}|${row.fund_code}|${row.strategy ?? 'rule'}`)
    }
  }

  // 待分析清单（先算清总数，再开任务，这样进度条的 N 从一开始就是准的）
  const targets: { userId: number; code: string; name: string; strategies: StrategyId[] }[] = []
  for (const u of users.rows) {
    for (const f of byUser.get(u.id) ?? []) {
      const wanted = skipAnalyzedToday
        ? strategies.filter((s) => !analyzedToday.has(`${u.id}|${f.fund_code}|${s}`))
        : strategies
      if (wanted.length === 0) continue
      targets.push({ userId: u.id, code: f.fund_code, name: f.fund_name, strategies: wanted })
    }
  }

  // 单飞：已有分析任务在跑则抛 TaskBusyError（防重复点击，也防与调度器自动分析撞车）
  beginTask('analyzeAll', targets.length, 'AI 分析')
  // 同一批分析里每个用户的组合上下文只算一次，逐基金复用（原实现每只基金×每个策略各算一遍）
  const portfolioCache = new Map<number, Promise<PortfolioAnalysis | null>>()
  const poolRankingCache = new Map<number, Promise<string | null>>()
  const result: AnalyzeAllResult = { total: 0, done: 0, notified: 0, items: [] }
  try {
    for (const t of targets) {
      result.total++
      const out = await analyzeOne(
        pool,
        aiFundPool,
        t.userId,
        t.code,
        t.name,
        rulesInLLM,
        takeProfitPct,
        stopLossPct,
        t.strategies,
        portfolioCache,
        poolRankingCache
      )
      if (out.done) result.done++
      if (out.notified) result.notified++
      result.items.push({ code: t.code, name: t.name, ...out })
      // 逐基金进度：分析很慢（每次一条大模型调用），没进度用户会以为卡死
      const summary = out.advices?.length
        ? out.advices.map((a) => `${a.strategyName}:${adviceText(a.action)}`).join(' / ')
        : '分析失败'
      taskStep('analyzeAll', `${t.code} ${t.name} ${summary}`)
      taskTick('analyzeAll', t.name)
    }
    finishTask(
      'analyzeAll',
      `AI 分析完成：${result.done}/${result.total} 只成功，${result.notified} 条通知`
    )
    return result
  } catch (e) {
    failTask('analyzeAll', (e as Error).message)
    throw e
  }
}

/** 建议动作中文名（进度行用） */
function adviceText(action?: string): string {
  if (action === 'add') return '建议加仓'
  if (action === 'reduce') return '建议减仓'
  if (action === 'hold') return '建议持有'
  return '已出建议'
}

/** 单只基金核心：供 --analyze <code> 使用（默认归 guanxin 用户），返回结构化结果 */
export async function runAnalyzeOneCore(
  pool: Pool,
  aiFundPool: Pool,
  code: string,
  name: string
): Promise<AnalyzeItemResult> {
  const cfg = loadConfig()
  const out = await analyzeOne(
    pool,
    aiFundPool,
    1,
    code,
    name,
    cfg.analyzer.rulesInLLM,
    cfg.alerts.takeProfitPct,
    cfg.alerts.stopLossPct,
    normalizeStrategies(cfg.analyzer.strategies)
  )
  return { code, name, ...out }
}

/** 分析全部自选基金（CLI） */
export async function runAnalyzeAll(): Promise<number> {
  const cfg = ensureConfigFile()
  console.log(`[analyze] 配置文件: ${configPath()}`)
  const pool = createPool(cfg)
  try {
    await pool.query('SELECT 1')
  } catch (e) {
    console.error(`[analyze] PostgreSQL 连接失败: ${(e as Error).message}`)
    return 1
  }
  try {
    await ensureSchema(pool)
  } catch (e) {
    console.error(`[analyze] 建表失败: ${(e as Error).message}`)
    return 1
  }

  const aiFundPool = createAiFundPool(cfg)
  const r = await runAnalyzeAllCore(pool, aiFundPool)
  await aiFundPool.end().catch(() => {})
  await pool.end()
  console.log(`[analyze] 完成：成功 ${r.done}/${r.total} 只，通知 ${r.notified} 条`)
  return 0
}

/** 分析单只基金（CLI） */
export async function runAnalyzeOne(code: string): Promise<number> {
  const cfg = ensureConfigFile()
  console.log(`[analyze] 配置文件: ${configPath()}`)
  const pool = createPool(cfg)
  try {
    await pool.query('SELECT 1')
  } catch (e) {
    console.error(`[analyze] PostgreSQL 连接失败: ${(e as Error).message}`)
    return 1
  }
  try {
    await ensureSchema(pool)
  } catch (e) {
    console.error(`[analyze] 建表失败: ${(e as Error).message}`)
    return 1
  }
  const fund = await pool.query<{ fund_code: string; fund_name: string }>(
    'SELECT fund_code, fund_name FROM fund_basic WHERE fund_code = $1',
    [code]
  )
  if (fund.rows.length === 0) {
    console.error(`[analyze] 基金 ${code} 不存在于 fund_basic，先 --fund ${code}`)
    await pool.end()
    return 1
  }
  const aiFundPool = createAiFundPool(cfg)
  const out = await runAnalyzeOneCore(pool, aiFundPool, code, fund.rows[0].fund_name)
  await aiFundPool.end().catch(() => {})
  await pool.end()
  console.log(
    `[analyze] 完成：${out.done ? '已写入 ds_advice' : '跳过'}${out.notified ? '（已通知）' : ''}`
  )
  return out.done ? 0 : 2
}
