import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

// 渲染进程可用的业务 API，与 src/main/ipc.ts 的 handler 一一对应。
const api: FundApi = {
  ping: (): Promise<string> => ipcRenderer.invoke('app:ping'),
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:getAppInfo'),
  getAutoLaunch: (): Promise<boolean> => ipcRenderer.invoke('app:getAutoLaunch'),
  setAutoLaunch: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke('app:setAutoLaunch', enabled),
  userGetCurrent: (): Promise<CurrentUser> => ipcRenderer.invoke('user:getCurrent'),
  userList: (): Promise<AppUserRow[]> => ipcRenderer.invoke('user:list'),
  userCreate: (name: string): Promise<CurrentUser> => ipcRenderer.invoke('user:create', name),
  userSwitch: (id: number): Promise<void> => ipcRenderer.invoke('user:switch', id),

  fundsList: (): Promise<FundCard[]> => ipcRenderer.invoke('funds:list'),
  fundsAdd: (code: string): Promise<FundSyncResult> => ipcRenderer.invoke('funds:add', code),
  fundsToggle: (code: string, active: boolean): Promise<void> =>
    ipcRenderer.invoke('funds:toggle', code, active),
  estimateGuide: (): Promise<EstimateGuideFund[]> => ipcRenderer.invoke('estimate:guide'),
  estimateDiff: (days?: number): Promise<EstimateDiffStat[]> =>
    ipcRenderer.invoke('estimate:diff', days ?? 20),

  fundDetail: (code: string, days = 120): Promise<FundDetail> =>
    ipcRenderer.invoke('fund:detail', code, days),
  adviceAnalyze: (code: string): Promise<AdviceRunResult> =>
    ipcRenderer.invoke('advice:analyze', code),
  quotesRun: (): Promise<QuotesRunResult> => ipcRenderer.invoke('quotes:run'),
  adviceAnalyzeAll: (): Promise<AnalyzeAllRunResult> => ipcRenderer.invoke('advice:analyzeAll'),

  positionList: (): Promise<PositionSummary[]> => ipcRenderer.invoke('position:list'),
  positionDetail: (code: string): Promise<{ summary: PositionSummary; trades: TradeRow[] }> =>
    ipcRenderer.invoke('position:detail', code),
  positionAddTrade: (t: TradeInput): Promise<{ id: number; summary: PositionSummary }> =>
    ipcRenderer.invoke('position:addTrade', t),
  positionDeleteTrade: (id: number): Promise<boolean> =>
    ipcRenderer.invoke('position:deleteTrade', id),
  positionProfile: (patch?: {
    buyFeePct?: number
    sellFeePct?: number
    marketBudget?: number
  }): Promise<FundProfile> => ipcRenderer.invoke('position:profile', patch),
  positionCapital: (): Promise<CapitalSummary> => ipcRenderer.invoke('position:capital'),
  positionTargets: (): Promise<{ budget: number; targets: FundTarget[] }> =>
    ipcRenderer.invoke('position:targets'),
  positionSetTarget: (code: string, targetPct: number | null): Promise<boolean> =>
    ipcRenderer.invoke('position:setTarget', code, targetPct),
  portfolioAnalysis: (): Promise<PortfolioAnalysis> => ipcRenderer.invoke('portfolio:analysis'),
  portfolioGetPlan: (): Promise<PortfolioPlan | null> => ipcRenderer.invoke('portfolio:getPlan'),
  portfolioPlanStyles: (): Promise<PlanStyleInfo[]> => ipcRenderer.invoke('portfolio:planStyles'),
  portfolioGeneratePlan: (input?: PlanInput): Promise<PortfolioPlan> =>
    ipcRenderer.invoke('portfolio:generatePlan', input),

  newsRecent: (limit?: number): Promise<NewsRow[]> => ipcRenderer.invoke('news:recent', limit),

  configGet: (): Promise<AppConfig> => ipcRenderer.invoke('config:get'),
  strategiesList: (): Promise<StrategyMeta[]> => ipcRenderer.invoke('strategies:list'),
  configSave: (patch: Record<string, unknown>): Promise<AppConfig> =>
    ipcRenderer.invoke('config:save', patch),
  schedulerStatus: (): Promise<SchedulerStatus> => ipcRenderer.invoke('scheduler:status'),
  alertsRun: (): Promise<AlertRunResult> => ipcRenderer.invoke('alerts:run'),
  crawlStats: (): Promise<CrawlStats> => ipcRenderer.invoke('crawl:stats'),
  taskStatus: (): Promise<TaskProgress[]> => ipcRenderer.invoke('task:status'),
  logsRecent: (limit?: number): Promise<LogsPayload> =>
    ipcRenderer.invoke('logs:recent', limit ?? 300),
  logsOpenDir: (): Promise<string> => ipcRenderer.invoke('logs:openDir')
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
