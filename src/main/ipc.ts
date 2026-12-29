import { ipcMain, app, shell } from 'electron'
import { loadConfig, saveConfig } from './config'
import { getSharedPool, getSharedAiFundPool, ensureSchemaOnce } from './storage/db'
import { recentNews } from './news/reader'
import { recentLogs, getLogDir, getLogFilePath } from './logger'
import { requestStats } from './crawler/requestLog'
import { limiterState } from './crawler/httpClient'
import { getFetchChannel } from './crawler/channel'
import { push2Status } from './crawler/market'
import { benchmarkStatus } from './crawler/benchmark'
import { calendarStatus } from './scheduler/tradingCalendar'
import {
  listFunds,
  navSeries,
  estimateSeries,
  latestHoldings,
  fundBasic,
  adviceList,
  estimateGuide,
  estimateDiffStats,
  latestHoldingsBatch,
  navSeriesBatch
} from './storage/queries'
import { analyzePortfolio, currentWeightPct } from './portfolio/portfolio'
import { findTrackingIndex } from './crawler/estimate'
import { syncFund } from './fund'
import { analyzeFundWithStrategies, saveAdvice, todayStr } from './analyzer/analyze'
import { normalizeStrategies, strategyMeta, STRATEGY_LIST } from './analyzer/strategies'
import { evaluateAdviceReviews } from './analyzer/review'
import { computeFundMetrics, computeRelativeStrength } from './analyzer/metrics'
import { BENCHMARK_NAME, loadBenchmarkNav, clearBenchmarkCache } from './crawler/benchmark'
import { valuationForFund } from './crawler/indexValuation'
import { computeRuleScore } from './scorer/ruleScore'
import { notifyAdviceBatch } from './notifier'
import { runQuotesCore } from './quotes'
import { runAnalyzeAllCore } from './analyze'
import {
  generatePortfolioPlan,
  getLatestPortfolioPlan,
  isPlanStyleId,
  PLAN_STYLE_LIST
} from './portfolioPlan'
import type { PlanInput, PortfolioPlan } from './portfolioPlan'
import { getSchedulerState, resetSchedulerScope } from './scheduler'
import { taskProgressList, isTaskBusy } from './tasks'
import type { TaskProgress } from './tasks'
import { runAlertCheck } from './alerts/run'
import {
  computePosition,
  listPositions,
  listTrades,
  addTrade,
  deleteTrade,
  getProfile,
  saveProfile,
  computeCapitalSummary,
  listFundTargets,
  setFundTarget
} from './position/position'
import type { TradeRow, CapitalSummary, FundTarget } from './position/position'
import {
  getCurrentUserId,
  setCurrentUserId,
  ensureDefaultUser,
  listUsers,
  createUser
} from './user'

/**
 * 注册主进程 IPC 处理器（渲染进程经 preload 的 window.api 调用）。
 * 业务模块：funds / nav / estimate / holdings / advice / news / config。
 */
export function registerIpcHandlers(): void {
  // 最小链路测试：app:ping -> pong（渲染进程挂载时调用一次，日志用于验证 IPC 通断）
  ipcMain.handle('app:ping', () => {
    console.log('[ipc] app:ping -> pong')
    return 'pong'
  })

  // 应用环境信息（渲染进程"设置/关于"展示用）
  ipcMain.handle('app:getAppInfo', (): AppInfo => ({
    name: 'fund_monitor',
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    node: process.versions.node ?? '',
    chrome: process.versions.chrome ?? '',
    platform: process.platform
  }))

  // 开机自启（Windows/Linux 写注册表/LaunchAgents；macOS 走系统登录项，统一由本 API 管理）
  ipcMain.handle('app:getAutoLaunch', (): boolean => {
    if (process.platform === 'darwin') return false
    try {
      return app.getLoginItemSettings().openAtLogin
    } catch {
      return false
    }
  })
  ipcMain.handle('app:setAutoLaunch', (_e, enabled: boolean): boolean => {
    if (process.platform === 'darwin') return false
    try {
      app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true })
      return enabled
    } catch {
      return false
    }
  })

  // ---------- 用户（多用户 M9：无密码按名字切换；自选/持仓/建议按用户隔离） ----------

  // 当前用户
  ipcMain.handle('user:getCurrent', async (): Promise<{ id: number; name: string }> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      const r = await pool.query<{ id: number; name: string }>(
        'SELECT id, name FROM app_user WHERE id = $1',
        [getCurrentUserId()]
      )
      if (r.rows.length === 0) return { id: 1, name: 'guanxin' }
      return r.rows[0]
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 用户列表
  ipcMain.handle('user:list', async (): Promise<AppUserRow[]> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      await ensureDefaultUser(pool)
      return await listUsers(pool)
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 新建用户并切换为当前用户
  ipcMain.handle('user:create', async (_e, name: string): Promise<{ id: number; name: string }> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      const id = await createUser(pool, name)
      setCurrentUserId(id)
      return { id, name: name.trim() }
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 切换当前用户（前端随后整页刷新；调度器按用户维度的当日标记一并复位）
  ipcMain.handle('user:switch', (_e, id: number): void => {
    setCurrentUserId(id)
    resetSchedulerScope()
  })

  // ---------- 基金（自选按当前用户，基金数据全局共享） ----------

  ipcMain.handle('funds:list', async (): Promise<FundCard[]> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      return await listFunds(pool, getCurrentUserId())
    } catch (e) {
      console.error('[ipc] funds:list 失败:', (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 添加/同步基金（详情 + 净值增量/补种 + 持仓）+ 加入当前用户自选；基金数据全局共享不重复抓取
  ipcMain.handle('funds:add', async (_e, code: string): Promise<FundSyncResult> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      await ensureSchemaOnce(pool)
      const r = await syncFund(pool, code, (s) => console.log(`[ipc funds:add] ${s}`))
      await pool.query(
        `INSERT INTO user_fund (user_id, fund_code, is_active) VALUES ($1, $2, 1)
         ON CONFLICT (user_id, fund_code) DO UPDATE SET is_active = 1, updated_at = now()`,
        [getCurrentUserId(), code]
      )
      return r
    } catch (e) {
      console.error(`[ipc] funds:add ${code} 失败:`, (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 停用/启用（当前用户自选）
  ipcMain.handle('funds:toggle', async (_e, code: string, active: boolean): Promise<void> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      await pool.query(
        'UPDATE user_fund SET is_active = $3, updated_at = now() WHERE user_id = $1 AND fund_code = $2',
        [getCurrentUserId(), code, active ? 1 : 0]
      )
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // ---------- 基金详情（聚合一次返回，减少渲染进程往返） ----------

  ipcMain.handle('fund:detail', async (_e, code: string, days = 120): Promise<FundDetail> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    const aiFundPool = getSharedAiFundPool(cfg)
    try {
      const uid = getCurrentUserId()
      // 净值/建议一次取足（净值 400 日覆盖 1 年+复盘、建议 200 条）：展示用切片，复盘用全量，避免重复查库
      const [basic, navAll, est, holdings, adviceAll, benchNav, positions] = await Promise.all([
        fundBasic(pool, code),
        navSeries(pool, code, 400),
        estimateSeries(pool, code),
        latestHoldings(pool, code),
        adviceList(pool, code, uid, 200),
        loadBenchmarkNav(), // 基准失败返回 null → 只给基金自身指标，不阻断详情页
        listPositions(pool, uid)
      ])
      // 各策略分开复盘（用于对比规则策略与自主策略的命中率/后续收益）
      const adviceReviewByStrategy: Record<string, ReturnType<typeof evaluateAdviceReviews>> = {}
      for (const s of [...new Set(adviceAll.map((a) => a.strategy))]) {
        adviceReviewByStrategy[s] = evaluateAdviceReviews(
          adviceAll.filter((a) => a.strategy === s),
          navAll
        )
      }
      return {
        basic,
        nav: navAll.slice(-days),
        estimate: est,
        holdings,
        advice: adviceAll.slice(0, 20),
        adviceReview: evaluateAdviceReviews(adviceAll, navAll),
        adviceReviewByStrategy,
        metrics: computeFundMetrics(navAll),
        relativeStrength: benchNav
          ? computeRelativeStrength(navAll, benchNav, [20, 60], BENCHMARK_NAME)
          : null,
        currentWeightPct: currentWeightPct(positions, code),
        valuation: basic ? await valuationForFund(pool, basic.name) : null,
        // 规则引擎参考分（四轴量化快照；详情页展示用，不驱动建议）——计算失败返回 null
        ruleScore: await computeRuleScore(pool, aiFundPool, code)
      }
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 手动触发单基金 AI 分析（详情页"立即分析"按钮；按当前用户持仓计算建议，写 ds_advice + 非 hold 桌面通知）
  ipcMain.handle('advice:analyze', async (_e, code: string): Promise<AdviceRunResult> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    const aiFundPool = getSharedAiFundPool(cfg)
    try {
      await ensureSchemaOnce(pool)
      const uid = getCurrentUserId()
      const { advices, errors } = await analyzeFundWithStrategies(
        {
          pool,
          aiFundPool,
          rulesInLLM: cfg.analyzer.rulesInLLM,
          takeProfitPct: cfg.alerts.takeProfitPct,
          stopLossPct: cfg.alerts.stopLossPct
        },
        code,
        null,
        uid,
        normalizeStrategies(cfg.analyzer.strategies)
      )
      if (advices.length === 0) {
        return {
          ok: false,
          skipped: true,
          reason: errors[0]?.error ?? '未配置 Key 或数据不足',
          advices: [],
          errors
        }
      }
      const tradeDate = todayStr()
      const saved: AdviceRunResult['advices'] = []
      for (const r of advices) {
        const inserted = await saveAdvice(pool, code, r, tradeDate, uid)
        saved.push({
          strategy: r.strategy,
          strategyName: strategyMeta(r.strategy).name,
          action: r.action,
          confidence: r.confidence,
          reason: r.reason,
          suggestedPct: r.suggestedPct,
          tradeDate,
          inserted
        })
      }
      if (saved.some((x) => x.action !== 'hold')) {
        const basic = await fundBasic(pool, code)
        notifyAdviceBatch(
          basic?.name ?? code,
          code,
          saved.map((x) => ({
            strategyName: x.strategyName,
            action: x.action,
            confidence: x.confidence,
            reason: x.reason
          }))
        )
      }
      return {
        ok: true,
        skipped: false,
        reason:
          errors.length > 0
            ? errors.map((e) => `${strategyMeta(e.strategy).name}失败：${e.error}`).join('；')
            : null,
        advices: saved,
        errors
      }
    } catch (e) {
      console.error(`[ipc] advice:analyze ${code} 失败:`, (e as Error).message)
      return { ok: false, skipped: false, reason: (e as Error).message, advices: [], errors: [] }
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 手动触发行情+估值采集（"我的基金"页"刷新行情/估值"按钮）
  ipcMain.handle('quotes:run', async (): Promise<QuotesRunResult> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      await ensureSchemaOnce(pool)
      clearBenchmarkCache() // 手动刷新后基准也用最新的，避免超额收益停留在 30 分钟前的缓存
      const r = await runQuotesCore(pool, { userId: getCurrentUserId() })
      return { ok: true, error: null, result: r }
    } catch (e) {
      // "已在运行"是预期的拒绝（用户重复点击），不当失败刷错误日志
      if (isTaskBusy(e)) console.warn(`[ipc] quotes:run 忽略重复触发: ${(e as Error).message}`)
      else console.error('[ipc] quotes:run 失败:', (e as Error).message)
      return { ok: false, error: (e as Error).message, result: null }
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 手动触发全部基金 AI 分析（"我的基金"页"全部AI分析"按钮）
  ipcMain.handle('advice:analyzeAll', async (): Promise<AnalyzeAllRunResult> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    const aiFundPool = getSharedAiFundPool(cfg)
    try {
      await ensureSchemaOnce(pool)
      const r = await runAnalyzeAllCore(pool, aiFundPool, false, getCurrentUserId())
      return { ok: true, error: null, result: r }
    } catch (e) {
      if (isTaskBusy(e))
        console.warn(`[ipc] advice:analyzeAll 忽略重复触发: ${(e as Error).message}`)
      else console.error('[ipc] advice:analyzeAll 失败:', (e as Error).message)
      return { ok: false, error: (e as Error).message, result: null }
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 估值说明页：当前用户自选基金的最新估值来源 + 名称规则匹配结果（不拉实时行情）
  ipcMain.handle('estimate:guide', async (): Promise<EstimateGuideFund[]> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      const rows = await estimateGuide(pool, getCurrentUserId())
      return rows.map((r) => {
        const match = findTrackingIndex(r.name)
        return {
          code: r.code,
          name: r.name,
          isActive: r.isActive,
          latestSource: r.latestSource,
          latestPct: r.latestPct,
          latestTime: r.latestTime,
          holdingsDate: r.holdingsDate,
          match: match ? { source: match.source, name: match.name, secid: match.secid } : null
        }
      })
    } catch (e) {
      console.error('[ipc] estimate:guide 失败:', (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 估值误差统计（估值说明页：当前用户自选基金各估值方式最近 N 日误差）
  ipcMain.handle('estimate:diff', async (_e, days = 20): Promise<EstimateDiffStat[]> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      return await estimateDiffStats(pool, getCurrentUserId(), days)
    } catch (e) {
      console.error('[ipc] estimate:diff 失败:', (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 组合视角（持仓页）：跨基金重仓股重叠/隐性集中度 + 基金相关性（纯函数在 portfolio/portfolio 计算）
  ipcMain.handle('portfolio:analysis', async (): Promise<PortfolioAnalysis> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      const uid = getCurrentUserId()
      const [funds, positions] = await Promise.all([listFunds(pool, uid), listPositions(pool, uid)])
      const active = funds.filter((f) => f.isActive === 1)
      const codes = active.map((f) => f.code)
      const [holdingsMap, navMap] = await Promise.all([
        latestHoldingsBatch(pool, codes),
        navSeriesBatch(pool, codes, 180)
      ])
      const mvMap = new Map(positions.map((p) => [p.fundCode, p.marketValue]))
      return analyzePortfolio(
        active.map((f) => ({
          code: f.code,
          name: f.name,
          marketValue: mvMap.get(f.code) ?? null,
          holdings: holdingsMap.get(f.code) ?? [],
          nav: navMap.get(f.code) ?? []
        }))
      )
    } catch (e) {
      console.error('[ipc] portfolio:analysis 失败:', (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // ---------- AI 组合全局配置建议（所有自选基金一次全局统筹） ----------

  ipcMain.handle('portfolio:getPlan', async (): Promise<PortfolioPlan | null> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      return await getLatestPortfolioPlan(pool, getCurrentUserId())
    } catch (e) {
      // 老库可能还没建 portfolio_plan 表：返回 null，等用户点击生成时 ensureSchemaOnce 后可用
      console.warn('[ipc] portfolio:getPlan 失败:', (e as Error).message)
      return null
    }
  })

  ipcMain.handle('portfolio:planStyles', () => PLAN_STYLE_LIST)

  // 渲染进程传入的生成参数是系统边界：只做白名单与数值收敛，越界值在 resolvePlanAssumptions 内再回退默认
  ipcMain.handle('portfolio:generatePlan', async (_e, raw?: PlanInput): Promise<PortfolioPlan> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    const aiFundPool = getSharedAiFundPool(cfg)
    const input: PlanInput =
      raw && typeof raw === 'object'
        ? {
            style: isPlanStyleId(raw.style) ? raw.style : undefined,
            availableCash: raw.availableCash ?? null,
            horizonMonths: raw.horizonMonths ?? null,
            targetReturnPct: raw.targetReturnPct ?? null,
            maxDrawdownPct: raw.maxDrawdownPct ?? null,
            monthlyAddAmount: raw.monthlyAddAmount ?? null,
            allowSwitch: raw.allowSwitch !== false
          }
        : {}
    try {
      await ensureSchemaOnce(pool)
      return await generatePortfolioPlan(pool, aiFundPool, getCurrentUserId(), input)
    } catch (e) {
      console.error('[ipc] portfolio:generatePlan 失败:', (e as Error).message)
      throw e
    }
  })

  // ---------- 新闻（只读 ai_fund 库，采集由另一个 24h 程序完成） ----------

  ipcMain.handle('news:recent', async (_e, limit?: number): Promise<NewsRow[]> => {
    const cfg = loadConfig()
    const pool = getSharedAiFundPool(cfg)
    try {
      return await recentNews(pool, limit ?? 50)
    } catch (e) {
      console.error('[ipc] news:recent 失败:', (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // ---------- 持仓管理（M7） ----------

  ipcMain.handle('position:list', async (): Promise<PositionSummary[]> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      return await listPositions(pool, getCurrentUserId())
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  ipcMain.handle(
    'position:detail',
    async (_e, code: string): Promise<{ summary: PositionSummary; trades: TradeRow[] }> => {
      const cfg = loadConfig()
      const pool = getSharedPool(cfg)
      try {
        const uid = getCurrentUserId()
        const [summary, trades] = await Promise.all([
          computePosition(pool, uid, code),
          listTrades(pool, uid, code)
        ])
        return { summary, trades }
      } finally {
        // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
      }
    }
  )

  ipcMain.handle(
    'position:addTrade',
    async (_e, t: TradeInput): Promise<{ id: number; summary: PositionSummary }> => {
      const cfg = loadConfig()
      const pool = getSharedPool(cfg)
      try {
        const uid = getCurrentUserId()
        const id = await addTrade(pool, uid, t)
        const summary = await computePosition(pool, uid, t.fundCode)
        return { id, summary }
      } finally {
        // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
      }
    }
  )

  ipcMain.handle('position:deleteTrade', async (_e, id: number): Promise<boolean> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      return await deleteTrade(pool, getCurrentUserId(), id)
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 资金全景：计划投入 / 已投入本金 / 当前市值 / 剩余闲钱 / 各基金占比（持仓页顶部「资金概览」用）
  ipcMain.handle('position:capital', async (): Promise<CapitalSummary> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    try {
      return await computeCapitalSummary(pool, getCurrentUserId())
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // 目标仓位（配置视角）：含尚未建仓的基金，便于按目标分批补仓
  ipcMain.handle(
    'position:targets',
    async (): Promise<{ budget: number; targets: FundTarget[] }> => {
      const cfg = loadConfig()
      const pool = getSharedPool(cfg)
      try {
        return await listFundTargets(pool, getCurrentUserId())
      } finally {
        // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
      }
    }
  )

  // 设置/清除某只基金的目标占比 %（传 null 清除）
  ipcMain.handle(
    'position:setTarget',
    async (_e, code: string, targetPct: number | null): Promise<boolean> => {
      const cfg = loadConfig()
      const pool = getSharedPool(cfg)
      try {
        return await setFundTarget(pool, getCurrentUserId(), code, targetPct)
      } finally {
        // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
      }
    }
  )

  ipcMain.handle(
    'position:profile',
    async (
      _e,
      patch?: { buyFeePct?: number; sellFeePct?: number; marketBudget?: number }
    ): Promise<FundProfile> => {
      const cfg = loadConfig()
      const pool = getSharedPool(cfg)
      try {
        const uid = getCurrentUserId()
        if (patch) {
          const cur = await getProfile(pool, uid)
          await saveProfile(pool, uid, {
            buyFeePct: patch.buyFeePct ?? cur.buyFeePct,
            sellFeePct: patch.sellFeePct ?? cur.sellFeePct,
            // 负数没有意义（预算下限 0）；未传则保留原值
            marketBudget:
              patch.marketBudget !== undefined ? Math.max(0, patch.marketBudget) : cur.marketBudget
          })
        }
        return await getProfile(pool, uid)
      } finally {
        // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
      }
    }
  )

  // 手动触发提醒检查（设置页"立即检查提醒"）：盘中(估值异动) + 盘后(净值/估值失真/止盈止损/负面新闻) 两轮都跑，
  // 与 CLI --alerts 一致；同一天同类已推过的不重复推（alert_log 去重）
  ipcMain.handle('alerts:run', async (): Promise<AlertRunResult> => {
    const cfg = loadConfig()
    const pool = getSharedPool(cfg)
    const aiFundPool = getSharedAiFundPool(cfg)
    try {
      await ensureSchemaOnce(pool)
      const merged: AlertRunResult = { evaluated: 0, triggered: 0, notified: 0, items: [] }
      for (const scope of ['intraday', 'close'] as const) {
        const r = await runAlertCheck(pool, aiFundPool, cfg, scope, getCurrentUserId())
        merged.evaluated += r.evaluated
        merged.triggered += r.triggered
        merged.notified += r.notified
        merged.items.push(...r.items)
      }
      return merged
    } catch (e) {
      console.error('[ipc] alerts:run 失败:', (e as Error).message)
      throw e
    } finally {
      // 共享连接池由 storage/db.ts 管理，不随单次 IPC 关闭
    }
  })

  // ---------- 配置 ----------

  // 后台调度器状态（设置页展示）
  ipcMain.handle('scheduler:status', (): SchedulerStatus => getSchedulerState())

  // ---------- 长任务进度 ----------

  // 刷新行情/估值、全部 AI 分析的实时进度（首页轮询；切页面/重开页面都不丢，因为登记在主进程）
  ipcMain.handle('task:status', (): TaskProgress[] => taskProgressList())

  // ---------- 抓取日志（P1） ----------

  // 抓取请求统计（「抓取日志」页：按业务标签/主机聚合 + 最近请求 + 最近失败 + 数据源状态）
  ipcMain.handle('crawl:stats', (): CrawlStats => {
    const stats = requestStats()
    const limiter = limiterState()
    return {
      since: stats.since,
      total: stats.total,
      ok: stats.ok,
      fail: stats.fail,
      byTag: stats.byTag.map((d) => ({ ...d })),
      byHost: stats.byHost.map((d) => ({ ...d })),
      recent: stats.recent,
      failures: stats.failures,
      limiter: {
        active: limiter.active,
        queued: limiter.queued,
        maxConcurrent: limiter.maxConcurrent,
        minGapMs: limiter.minGapMs
      },
      channel: getFetchChannel(),
      push2: push2Status(),
      benchmark: benchmarkStatus(),
      calendar: calendarStatus()
    }
  })

  // 最近应用日志（含抓取失败详情；与文件日志同源，免去翻文件）
  ipcMain.handle('logs:recent', (_e, limit = 300): LogsPayload => ({
    entries: recentLogs(limit),
    dir: getLogDir(),
    file: getLogFilePath()
  }))

  // 打开日志目录（资源管理器/Finder），便于查看历史日志文件
  ipcMain.handle('logs:openDir', async (): Promise<string> => {
    const dir = getLogDir()
    if (!dir) return '日志目录尚未初始化'
    const err = await shell.openPath(dir)
    return err // 空字符串 = 成功
  })

  ipcMain.handle('config:get', (): AppConfig => {
    const cfg = loadConfig()
    // 数据库密码不下发渲染进程（UI 只读 host/port/db/user）；避免 DevTools/页面脚本拿到明文凭据
    const mask = (pw: string): string => (pw ? '••••••' : '')
    return {
      ...cfg,
      pg: { ...cfg.pg, password: mask(cfg.pg.password) },
      aiFund: { ...cfg.aiFund, password: mask(cfg.aiFund.password) }
    }
  })

  // 策略元数据（供设置页动态渲染策略多选、页面按注册表显示策略名称，新增策略无需改 UI）
  ipcMain.handle('strategies:list', () => {
    return STRATEGY_LIST
  })

  ipcMain.handle('config:save', (_e, patch: Record<string, unknown>): AppConfig => {
    const cfg = loadConfig()
    // 只允许白名单字段覆盖（防渲染进程写入任意键）
    const allowed = new Set(['deepseek', 'fetcher', 'analyzer', 'alerts', 'fetch', 'funds'])
    for (const key of Object.keys(patch)) {
      if (allowed.has(key)) {
        ;(cfg as unknown as Record<string, unknown>)[key] = patch[key]
      }
    }
    // 策略列表至少保留一个合法策略（防渲染进程传空数组/非法值）
    cfg.analyzer.strategies = normalizeStrategies(cfg.analyzer.strategies)
    saveConfig(cfg)
    const mask = (pw: string): string => (pw ? '••••••' : '')
    return {
      ...cfg,
      pg: { ...cfg.pg, password: mask(cfg.pg.password) },
      aiFund: { ...cfg.aiFund, password: mask(cfg.aiFund.password) }
    }
  })
}
