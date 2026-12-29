<script setup lang="ts">
import { ref, onMounted, computed, watch, h } from 'vue'
import {
  NCard,
  NTable,
  NTag,
  NButton,
  NInput,
  NInputNumber,
  NSelect,
  NDatePicker,
  NSpace,
  NEmpty,
  NForm,
  NFormItem,
  NAlert,
  NProgress,
  NSwitch,
  NTabs,
  NTabPane,
  NPagination,
  useMessage
} from 'naive-ui'

const message = useMessage()
const positions = ref<PositionSummary[]>([])
const tradesByFund = ref<Record<string, TradeRow[]>>({})
const loading = ref(true)
/** 交易记录 Tab：筛选 + 分页（避免记录越来越多后一次性铺满页面） */
const TRADE_PAGE_SIZE = 20
const tradeFundFilter = ref<string | null>(null)
const tradeTypeFilter = ref<'all' | 'buy' | 'sell'>('all')
const tradePage = ref(1)
const profile = ref<FundProfile>({ buyFeePct: 0, sellFeePct: 0, marketBudget: 0 })
/** 组合视角（跨基金重仓股重叠/集中度/相关性）；由 main/portfolio/portfolio.ts 计算 */
const portfolio = ref<PortfolioAnalysis | null>(null)
/** AI 组合全局配置建议（全池统筹，风格化：趋势轮动 / 长期修复） */
const portfolioPlan = ref<PortfolioPlan | null>(null)
/** 组合建议风格列表（主进程注册表下发，UI 不硬编码） */
const planStyles = ref<PlanStyleInfo[]>([])
const planStyle = ref<'trend' | 'longhold'>('trend')
/** 长期修复风格的生成参数（仅影响本次生成，随计划存 JSON） */
const planHorizon = ref(12)
const planTargetReturn = ref(0)
const planMaxDrawdown = ref(25)
const planMonthlyAdd = ref<number | null>(null)
const planAllowSwitch = ref(true)
/** 本次可用资金覆盖（null = 使用「计划投入 − 已投入本金」的剩余闲钱） */
const planAvailableCash = ref<number | null>(null)
const planLoading = ref(false)
/** 资金计划与闲钱（main/position/position.ts computeCapitalSummary） */
const capital = ref<CapitalSummary | null>(null)
/** 目标仓位与缺口（position.ts listFundTargets）：含尚未建仓的基金 */
const fundTargets = ref<{ budget: number; targets: FundTarget[] } | null>(null)
/** 目标占比编辑草稿（code → 百分比）；保存时与服务端值对比出改动 */
const targetDraft = ref<Record<string, number | null>>({})
/** 「计划投入基金市场」输入框（null = 未设置，避免显示 0 造成误解） */
const budgetInput = ref<number | null>(null)
/** 集中度提示阈值（与 main/portfolio/portfolio.ts 的 CONCENTRATION_WARN_PCT 保持一致） */
const CONCENTRATION_WARN_PCT = 10

// 录入表单
const showForm = ref(false)
const formFunds = ref<{ label: string; value: string; name: string; code: string }[]>([])

/** 基金下拉选项渲染：名称（大）+ 代码（小灰副行），避免超长名称被截断 */
function renderFundLabel(option: { label: string; name?: string; code?: string }) {
  const name = option.name ?? option.label
  const code = option.code ?? ''
  return h('div', { class: 'fund-option' }, [
    h('div', { class: 'fund-option-name' }, name),
    code ? h('div', { class: 'fund-option-code' }, code) : null
  ])
}
const form = ref<TradeInput & { rawDate: number | null }>({
  fundCode: '',
  tradeType: 'buy',
  shares: 0,
  price: 0,
  fee: 0,
  tradeDate: new Date().toISOString(),
  rawDate: Date.now(),
  note: ''
})

/** 录入表单实时金额预览：份额 × 成交净值 = 成交金额，再按买卖方向加减手续费 */
const tradePreview = computed(() => {
  const shares = Number(form.value.shares) || 0
  const price = Number(form.value.price) || 0
  const fee = Number(form.value.fee) || 0
  const gross = shares * price
  const isBuy = form.value.tradeType === 'buy'
  const total = isBuy ? gross + fee : gross - fee
  return { shares, price, fee, gross, isBuy, total, ready: shares > 0 && price > 0 }
})

async function load(): Promise<void> {
  loading.value = true
  try {
    // 互不依赖的接口并行请求（原实现 7 次串行 IPC，切页面等待明显）
    const [posList, prof, cap, funds, targets, analysis, plan, styles] = await Promise.all([
      window.api.positionList(),
      window.api.positionProfile(),
      window.api.positionCapital(),
      window.api.fundsList(),
      window.api.positionTargets(),
      window.api.portfolioAnalysis(),
      window.api.portfolioGetPlan(),
      window.api.portfolioPlanStyles()
    ])
    positions.value = posList
    profile.value = prof
    // 资金计划：预算 + 已投入 + 闲钱（闲钱 = 预算 − 已投入本金，见 computeCapitalSummary）
    capital.value = cap
    budgetInput.value = cap.marketBudget > 0 ? cap.marketBudget : null
    // 目标仓位（含未建仓的基金：用户往往先设目标再分批买入）
    fundTargets.value = targets
    targetDraft.value = Object.fromEntries(targets.targets.map((t) => [t.fundCode, t.targetPct]))
    formFunds.value = funds
      .filter((f) => f.isActive === 1)
      .map((f) => ({
        label: `${f.name}（${f.code}）`,
        value: f.code,
        // 供 renderLabel 使用
        name: f.name,
        code: f.code
      }))
    // 逐基金交易明细并行加载（共享连接池，不再串行建池）
    const details = await Promise.all(posList.map((p) => window.api.positionDetail(p.fundCode)))
    tradesByFund.value = Object.fromEntries(posList.map((p, i) => [p.fundCode, details[i].trades]))
    portfolio.value = analysis
    portfolioPlan.value = plan
    planStyles.value = styles
    // 默认停留在上次生成所用的风格，避免看完长期计划后再点生成变回趋势
    planStyle.value = plan?.style ?? 'trend'
  } catch (e) {
    message.error(`加载持仓失败: ${(e as Error).message}`)
  } finally {
    loading.value = false
  }
}

interface FlatTradeRow extends TradeRow {
  fundCode: string
  fundName: string
}
/** 所有基金交易明细合并后按时间倒序（交易记录 Tab 用，避免按基金分组无限变长） */
const allTrades = computed<FlatTradeRow[]>(() => {
  const nameMap = new Map(positions.value.map((p) => [p.fundCode, p.fundName ?? p.fundCode]))
  const rows: FlatTradeRow[] = []
  for (const [code, list] of Object.entries(tradesByFund.value)) {
    for (const t of list) rows.push({ ...t, fundCode: code, fundName: nameMap.get(code) ?? code })
  }
  return rows.sort(
    (a, b) => new Date(b.tradeDate).getTime() - new Date(a.tradeDate).getTime() || b.id - a.id
  )
})
const tradeFundOptions = computed(() =>
  positions.value.map((p) => ({
    label: `${p.fundName ?? p.fundCode}（${p.fundCode}）`,
    value: p.fundCode
  }))
)
const filteredTrades = computed(() =>
  allTrades.value.filter(
    (t) =>
      (!tradeFundFilter.value || t.fundCode === tradeFundFilter.value) &&
      (tradeTypeFilter.value === 'all' || t.tradeType === tradeTypeFilter.value)
  )
)
const pagedTrades = computed(() => {
  const start = (tradePage.value - 1) * TRADE_PAGE_SIZE
  return filteredTrades.value.slice(start, start + TRADE_PAGE_SIZE)
})
watch([tradeFundFilter, tradeTypeFilter], () => {
  tradePage.value = 1
})
watch(
  () => filteredTrades.value.length,
  (len) => {
    const maxPage = Math.max(1, Math.ceil(len / TRADE_PAGE_SIZE))
    if (tradePage.value > maxPage) tradePage.value = maxPage
  }
)

const totalValue = computed(() => positions.value.reduce((s, p) => s + (p.marketValue ?? 0), 0))
const totalCost = computed(() => positions.value.reduce((s, p) => s + p.totalCost, 0))
const totalPnl = computed(() => totalValue.value - totalCost.value)
const totalPnlPct = computed(() =>
  totalCost.value > 0 ? ((totalValue.value - totalCost.value) / totalCost.value) * 100 : null
)

function fmtMoney(v: number | null): string {
  if (v === null) return '--'
  return v.toFixed(2)
}
function fmtPct(v: number | null): string {
  if (v === null) return '--'
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
}
/** 占比展示不带正负号（仓位占比用它，盈亏率用 fmtPct） */
function fmtPctPlain(v: number | null | undefined): string {
  if (v === null || v === undefined) return '--'
  return `${v.toFixed(2)}%`
}
/** 该基金占组合市值 %（资金全景提供，与组合视角同一口径） */
function fundWeight(code: string): string {
  const f = capital.value?.funds.find((x) => x.fundCode === code)
  return fmtPctPlain(f?.weightPct)
}
function fmtTime(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleString('zh-CN', { hour12: false })
}
function pctClass(v: number | null): string {
  if (v === null) return 'muted'
  return v > 0 ? 'up' : v < 0 ? 'down' : 'muted'
}

/** 达到集中度提示阈值的个股（隐性集中度） */
const highStocks = computed(() => (portfolio.value?.topStocks ?? []).filter((s) => s.high))

/** 相关系数配色：≥0.8 同涨同跌严重（分散效果差），≥0.5 偏高 */
function corrClass(v: number): string {
  if (v >= 0.8) return 'risk-high'
  if (v >= 0.5) return 'risk-mid'
  return 'muted'
}

async function submit(): Promise<void> {
  if (!/^\d{6}$/.test(form.value.fundCode)) {
    message.warning('请选择基金')
    return
  }
  if (form.value.shares <= 0 || form.value.price <= 0) {
    message.warning('份额和价格必须大于 0')
    return
  }
  try {
    const payload: TradeInput = {
      fundCode: form.value.fundCode,
      tradeType: form.value.tradeType,
      shares: form.value.shares,
      price: form.value.price,
      fee: form.value.fee ?? 0,
      tradeDate: form.value.rawDate
        ? new Date(form.value.rawDate).toISOString()
        : new Date().toISOString(),
      note: form.value.note || null
    }
    await window.api.positionAddTrade(payload)
    message.success('已录入')
    showForm.value = false
    Object.assign(form.value, { fundCode: '', shares: 0, price: 0, fee: 0, note: '' })
    await load()
  } catch (e) {
    message.error(`录入失败: ${(e as Error).message}`)
  }
}

async function removeTrade(id: number): Promise<void> {
  try {
    const ok = await window.api.positionDeleteTrade(id)
    if (ok) message.success('已删除')
    await load()
  } catch (e) {
    message.error(`删除失败: ${(e as Error).message}`)
  }
}

/** 生成 AI 全局组合建议（会调用一次 LLM，按当前全部自选/持仓做组合层面配置） */
async function generatePlan(): Promise<void> {
  planLoading.value = true
  try {
    portfolioPlan.value = await window.api.portfolioGeneratePlan(
      planStyle.value === 'longhold'
        ? {
            style: 'longhold',
            availableCash: planAvailableCash.value,
            horizonMonths: planHorizon.value,
            targetReturnPct: planTargetReturn.value,
            maxDrawdownPct: planMaxDrawdown.value,
            monthlyAddAmount: planMonthlyAdd.value,
            allowSwitch: planAllowSwitch.value
          }
        : { style: 'trend' }
    )
    planStyle.value = portfolioPlan.value.style
    message.success('AI 组合配置建议已生成')
  } catch (e) {
    message.error(`生成组合建议失败: ${(e as Error).message}`)
  } finally {
    planLoading.value = false
  }
}
function planActionText(a: PortfolioPlanItem['action']): string {
  if (a === 'buy') return '加仓'
  if (a === 'sell') return '减仓'
  return '持有不动'
}
function planActionClass(a: PortfolioPlanItem['action']): string {
  if (a === 'buy') return 'up'
  if (a === 'sell') return 'down'
  return 'muted'
}
const planFeeWarnings = computed(() =>
  (portfolioPlan.value?.items ?? []).filter((x) => x.feeWarning)
)

/** 当前组合浮动收益率 %（已投入本金为 0 时为 null） */
const currentPnlPct = computed(() => {
  const c = capital.value
  if (!c || c.investedCost <= 0 || c.floatingPnl === null) return null
  return (c.floatingPnl / c.investedCost) * 100
})

const CATEGORY_TEXT: Record<PlanCategory, string> = {
  keep: '保留',
  dip: '分批摊薄',
  switch: '换仓',
  trim: '减仓'
}
function categoryText(c: PlanCategory | null): string {
  return c ? CATEGORY_TEXT[c] : '--'
}
function categoryTagType(
  c: PlanCategory | null
): 'success' | 'info' | 'warning' | 'error' | 'default' {
  if (c === 'keep') return 'success'
  if (c === 'dip') return 'info'
  if (c === 'switch') return 'warning'
  if (c === 'trim') return 'error'
  return 'default'
}

/** 分批计划里代码 → 名称（模型只给代码，展示要人看得懂） */
const planFundNames = computed(() => {
  const map = new Map<string, string>()
  for (const it of portfolioPlan.value?.items ?? []) map.set(it.code, it.name)
  return map
})
function planFundName(code: string): string {
  return planFundNames.value.get(code) ?? code
}

/** 本轮合计买入/卖出（元，已由主进程做 100 元取整与资金校验） */
const planBuyTotal = computed(() =>
  (portfolioPlan.value?.items ?? []).reduce((s, x) => s + (x.buyAmount ?? 0), 0)
)
const planSellTotal = computed(() =>
  (portfolioPlan.value?.items ?? []).reduce((s, x) => s + (x.sellAmount ?? 0), 0)
)
function fmtPrice(v: number | null | undefined): string {
  return v === null || v === undefined || Number.isNaN(v) ? '--' : v.toFixed(4)
}
/** 组合建议里的金额：精确到元（已按 100 取整），带千分位 */
function fmtYuan(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '--'
  return Math.round(v).toLocaleString('zh-CN')
}

const planStyleOptions = computed(() =>
  planStyles.value.map((s) => ({ label: s.name, value: s.id }))
)
const planStyleHint = computed(
  () => planStyles.value.find((s) => s.id === planStyle.value)?.description ?? ''
)
const horizonOptions = [6, 12, 24, 36].map((m) => ({ label: `${m} 个月`, value: m }))

async function saveProfile(): Promise<void> {
  try {
    await window.api.positionProfile({
      buyFeePct: profile.value.buyFeePct,
      sellFeePct: profile.value.sellFeePct
    })
    message.success('费率已保存')
  } catch (e) {
    message.error(`保存费率失败: ${(e as Error).message}`)
  }
}

/** 保存「计划投入基金市场」金额并立刻重算闲钱（填 0 = 清除设置） */
async function saveBudget(): Promise<void> {
  const v = Math.max(0, budgetInput.value ?? 0)
  try {
    await window.api.positionProfile({ marketBudget: v })
    capital.value = await window.api.positionCapital()
    budgetInput.value = capital.value.marketBudget > 0 ? capital.value.marketBudget : null
    message.success(v > 0 ? '计划投入已保存，闲钱已重算' : '已清除计划投入')
  } catch (e) {
    message.error(`保存计划投入失败: ${(e as Error).message}`)
  }
}

/** 读取目标仓位并重置编辑草稿 */
async function loadTargets(): Promise<void> {
  fundTargets.value = await window.api.positionTargets()
  targetDraft.value = Object.fromEntries(
    fundTargets.value.targets.map((t) => [t.fundCode, t.targetPct])
  )
}

/** 目标合计 %（用草稿值，便于边改边看是否超 100%） */
const targetSum = computed(() =>
  Object.values(targetDraft.value).reduce<number>((s: number, v) => s + (v ?? 0), 0)
)

/** 有未保存改动的基金数 */
const targetDirtyCount = computed(() => {
  const list = fundTargets.value?.targets ?? []
  return list.filter((t) => (targetDraft.value[t.fundCode] ?? null) !== t.targetPct).length
})

/** 按草稿值算目标金额（改了输入框立刻能看到对应金额） */
function draftTargetAmount(t: FundTarget): number | null {
  const pct = targetDraft.value[t.fundCode]
  const budget = fundTargets.value?.budget ?? 0
  if (pct === null || pct === undefined || budget <= 0) return null
  return (budget * pct) / 100
}

/** 保存全部目标占比改动（清空 = 未设目标，回到择时逻辑） */
async function saveAllTargets(): Promise<void> {
  const list = fundTargets.value?.targets ?? []
  const changed = list.filter((t) => (targetDraft.value[t.fundCode] ?? null) !== t.targetPct)
  if (changed.length === 0) {
    message.info('没有需要保存的改动')
    return
  }
  try {
    for (const t of changed) {
      await window.api.positionSetTarget(t.fundCode, targetDraft.value[t.fundCode] ?? null)
    }
    message.success(`已保存 ${changed.length} 只基金的目标占比`)
    await loadTargets()
  } catch (e) {
    message.error(`保存目标占比失败: ${(e as Error).message}`)
  }
}

/** 缺口展示：还差 X（正）/ 超出 X（负） */
function gapText(v: number | null | undefined): string {
  if (v === null || v === undefined) return '--'
  return v >= 0 ? `还差 ${v.toFixed(2)}` : `超出 ${Math.abs(v).toFixed(2)}`
}
function gapClass(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'muted'
  return v > 0 ? 'up' : v < 0 ? 'down' : 'muted'
}

onMounted(load)
</script>

<template>
  <div class="position-view">
    <n-tabs type="line" default-value="overview" class="position-tabs">
      <n-tab-pane name="overview" tab="持仓总览">
        <n-card title="资金计划" class="card">
          <template #header-extra>
            <span class="muted-line">闲钱 = 计划投入 − 已投入本金；AI 建议加仓时会受此约束</span>
          </template>

          <div class="plan-row">
            <span class="plan-label">计划投入基金市场</span>
            <n-input-number
              v-model:value="budgetInput"
              :min="0"
              :step="1000"
              :show-button="false"
              placeholder="如 100000"
              class="plan-input"
            />
            <span class="plan-unit">元</span>
            <n-button size="small" type="primary" secondary @click="saveBudget">保存</n-button>
          </div>

          <template v-if="capital && capital.marketBudget > 0">
            <div class="totals">
              <div class="total-item">
                <div class="total-label">计划投入</div>
                <div class="total-value">{{ fmtMoney(capital.marketBudget) }}</div>
              </div>
              <div class="total-item">
                <div class="total-label">已投入本金</div>
                <div class="total-value">{{ fmtMoney(capital.investedCost) }}</div>
              </div>
              <div class="total-item">
                <div class="total-label">当前市值</div>
                <div class="total-value">{{ fmtMoney(capital.marketValue) }}</div>
              </div>
              <div class="total-item">
                <div class="total-label">剩余闲钱</div>
                <div class="total-value" :class="pctClass(capital.spareCash)">
                  {{ fmtMoney(capital.spareCash) }}
                </div>
              </div>
              <div class="total-item">
                <div class="total-label">总资产（市值+闲钱）</div>
                <div class="total-value">{{ fmtMoney(capital.totalAsset) }}</div>
              </div>
            </div>

            <n-progress
              type="line"
              :percentage="Math.min(100, Math.max(0, capital.usedPct ?? 0))"
              :height="14"
              :border-radius="4"
              :fill-color="
                capital.spareCash !== null && capital.spareCash < 0 ? '#e5484d' : undefined
              "
            />

            <n-alert
              v-if="capital.spareCash !== null && capital.spareCash < 0"
              type="warning"
              :bordered="false"
              class="portfolio-alert"
            >
              已超支 {{ fmtMoney(Math.abs(capital.spareCash)) }} 元：计划资金已全部投入，AI
              建议不会再出现加仓。
            </n-alert>
          </template>
          <p v-else class="muted-line">
            未设置计划投入金额。填写后，本页会按已录入的持仓自动算出剩余闲钱，并把这个资金约束一并交给
            AI ——避免出现"建议加仓但你没有钱"的建议。
          </p>
        </n-card>

        <n-card title="持仓汇总" class="card">
          <div class="totals">
            <div class="total-item">
              <div class="total-label">持仓市值</div>
              <div class="total-value">{{ fmtMoney(totalValue) }}</div>
            </div>
            <div class="total-item">
              <div class="total-label">持仓成本</div>
              <div class="total-value">{{ fmtMoney(totalCost) }}</div>
            </div>
            <div class="total-item">
              <div class="total-label">浮动盈亏</div>
              <div class="total-value" :class="pctClass(totalPnl)">{{ fmtMoney(totalPnl) }}</div>
            </div>
            <div class="total-item">
              <div class="total-label">收益率</div>
              <div class="total-value" :class="pctClass(totalPnlPct)">
                {{ fmtPct(totalPnlPct) }}
              </div>
            </div>
          </div>

          <n-empty
            v-if="positions.length === 0"
            description="还没有持仓记录，点击下方「录入交易」开始"
          />

          <n-table v-else size="small" :bordered="false">
            <thead>
              <tr>
                <th>基金</th>
                <th>份额</th>
                <th>平均成本</th>
                <th>最新净值</th>
                <th>市值</th>
                <th>占组合</th>
                <th>浮动盈亏</th>
                <th>收益率</th>
                <th>已实现盈亏</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in positions" :key="p.fundCode">
                <td class="fund-cell">
                  <div class="fund-name">{{ p.fundName ?? p.fundCode }}</div>
                  <div class="fund-code">{{ p.fundCode }}</div>
                </td>
                <td>{{ p.shares }}</td>
                <td>{{ p.avgCost === null ? '--' : p.avgCost.toFixed(4) }}</td>
                <td>{{ p.latestNav === null ? '--' : p.latestNav.toFixed(4) }}</td>
                <td>{{ fmtMoney(p.marketValue) }}</td>
                <td>{{ fundWeight(p.fundCode) }}</td>
                <td :class="pctClass(p.floatingPnl)">{{ fmtMoney(p.floatingPnl) }}</td>
                <td :class="pctClass(p.pnlPct)">{{ fmtPct(p.pnlPct) }}</td>
                <td :class="pctClass(p.realizedPnl)">{{ fmtMoney(p.realizedPnl) }}</td>
              </tr>
            </tbody>
          </n-table>
        </n-card>

        <n-card title="费率设置" class="card">
          <n-space align="center">
            <span>买入费率 %</span>
            <n-input-number
              v-model:value="profile.buyFeePct"
              :min="0"
              :precision="4"
              style="width: 120px"
            />
            <span>卖出费率 %</span>
            <n-input-number
              v-model:value="profile.sellFeePct"
              :min="0"
              :precision="4"
              style="width: 120px"
            />
            <n-button @click="saveProfile">保存</n-button>
          </n-space>
        </n-card>
      </n-tab-pane>
      <n-tab-pane name="plan" tab="AI 组合建议">
        <n-card title="AI 组合配置建议（全局统筹）" class="card">
          <template #header-extra>
            <n-button size="small" type="primary" :loading="planLoading" @click="generatePlan">
              {{ portfolioPlan ? '重新生成（调用 AI）' : '生成 AI 组合建议' }}
            </n-button>
          </template>

          <div class="plan-style-row">
            <span class="plan-label">建议风格</span>
            <n-select
              v-model:value="planStyle"
              :options="planStyleOptions"
              size="small"
              style="width: 220px"
            />
            <span class="muted-line">{{ planStyleHint }}</span>
          </div>

          <div v-if="planStyle === 'longhold'" class="plan-inputs">
            <div class="plan-input-grid">
              <label class="plan-input-item">
                <span>可长拿期限</span>
                <n-select
                  v-model:value="planHorizon"
                  size="small"
                  :options="horizonOptions"
                  style="width: 110px"
                />
              </label>
              <label class="plan-input-item">
                <span>目标收益率 %</span>
                <n-input-number
                  v-model:value="planTargetReturn"
                  size="small"
                  :min="-100"
                  :max="200"
                  :step="1"
                  style="width: 110px"
                />
              </label>
              <label class="plan-input-item">
                <span>可承受最大回撤 %</span>
                <n-input-number
                  v-model:value="planMaxDrawdown"
                  size="small"
                  :min="0"
                  :max="90"
                  :step="1"
                  style="width: 110px"
                />
              </label>
              <label class="plan-input-item">
                <span>每月可追加</span>
                <n-input-number
                  v-model:value="planMonthlyAdd"
                  size="small"
                  :min="0"
                  :show-button="false"
                  placeholder="留空=均摊"
                  style="width: 130px"
                />
              </label>
              <label class="plan-input-item">
                <span>本次可用资金</span>
                <n-input-number
                  v-model:value="planAvailableCash"
                  size="small"
                  :min="0"
                  :show-button="false"
                  :placeholder="
                    capital && capital.spareCash !== null ? String(capital.spareCash) : '未设置'
                  "
                  style="width: 130px"
                />
              </label>
              <label class="plan-input-item">
                <span>允许换仓</span>
                <n-switch v-model:value="planAllowSwitch" size="small" />
              </label>
            </div>
            <p class="plan-auto-line">
              自动识别（来自持仓台账）：
              <template v-if="capital">
                已投入 {{ fmtMoney(capital.investedCost) }} 元 · 当前市值
                {{ fmtMoney(capital.marketValue) }} 元 · 浮动收益
                <span :class="pctClass(currentPnlPct)">{{ fmtPctPlain(currentPnlPct) }}</span>
                · 剩余闲钱
                {{
                  capital.spareCash === null
                    ? '未设置计划投入'
                    : fmtMoney(capital.spareCash) + ' 元'
                }}
              </template>
              <template v-else>暂无持仓台账</template>
            </p>
          </div>

          <template v-if="portfolioPlan">
            <div class="plan-meta">
              {{ portfolioPlan.styleName }} · 生成时间 {{ fmtTime(portfolioPlan.createdAt) }} ·
              资金口径 {{ fmtMoney(portfolioPlan.totalCapital) }} 元（{{
                portfolioPlan.capitalBasis === 'budget' ? '计划投入' : '当前市值'
              }}） · 目标现金 {{ fmtPctPlain(portfolioPlan.cashPct) }}（{{
                fmtMoney(portfolioPlan.cashAmount)
              }}
              元）
            </div>
            <p class="plan-view"><strong>市场判断：</strong>{{ portfolioPlan.marketView }}</p>
            <p class="plan-reason">{{ portfolioPlan.reason }}</p>
            <n-alert
              v-if="portfolioPlan.cappedByFunding"
              type="info"
              :bordered="false"
              class="portfolio-alert"
            >
              买入总额超出「可用资金 +
              卖出回款」，已按上限等比削减；如需按原计划执行，请提高「本次可用资金」后重新生成。
            </n-alert>
            <n-alert
              v-if="planFeeWarnings.length > 0"
              type="warning"
              :bordered="false"
              class="portfolio-alert"
            >
              有 {{ planFeeWarnings.length }} 只基金建议卖出但近 7 天有买入：立即卖出会收 1.5%
              赎回费，非止损/重大利空建议满 7 天后再卖。
            </n-alert>
            <p class="plan-totals">
              本轮操作：买入 <b class="up">{{ fmtYuan(planBuyTotal) }}</b> 元 · 卖出
              <b class="down">{{ fmtYuan(planSellTotal) }}</b> 元 · 留存现金
              {{ fmtYuan(portfolioPlan.cashAmount) }} 元
            </p>
            <n-table size="small" :bordered="false">
              <thead>
                <tr>
                  <th>基金</th>
                  <th>当前占比</th>
                  <th>目标占比</th>
                  <th>操作建议</th>
                  <th v-if="portfolioPlan.style === 'longhold'">盈亏</th>
                  <th v-if="portfolioPlan.style === 'longhold'">分类</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="it in portfolioPlan.items" :key="it.code">
                  <td class="fund-cell">
                    <div class="fund-name">{{ it.name }}</div>
                    <div class="fund-code">{{ it.code }}</div>
                    <div v-if="portfolioPlan.style === 'longhold'" class="plan-math">
                      <span v-if="it.cost !== null">成本 {{ fmtPrice(it.cost) }}</span>
                      <span v-if="it.nav !== null">净值 {{ fmtPrice(it.nav) }}</span>
                      <span v-if="it.reboundNeededPct !== null">
                        回本需涨 {{ fmtPctPlain(it.reboundNeededPct) }}
                      </span>
                      <span v-if="it.addToBreakeven !== null && it.addToBreakeven > 0">
                        若反弹 {{ it.reboundAssumptionPct }}% 需加
                        {{ fmtMoney(it.addToBreakeven) }} 元
                      </span>
                      <span v-if="it.avgCostAfter !== null">
                        按计划加仓后成本 {{ fmtPrice(it.avgCostAfter) }}（回本需涨
                        {{ fmtPctPlain(it.reboundNeededAfterPct) }}）
                      </span>
                    </div>
                    <div v-if="it.drawdownHistory" class="plan-dd-history">
                      历史回撤：{{ it.drawdownHistory }}
                    </div>
                    <div v-if="it.reason || it.analysis" class="plan-item-logic">
                      <span class="plan-logic-tag">加减仓逻辑</span>
                      <div class="plan-logic-body">
                        <div v-if="it.reason" class="plan-item-reason">{{ it.reason }}</div>
                        <div v-if="it.analysis" class="plan-item-analysis">{{ it.analysis }}</div>
                      </div>
                    </div>
                  </td>
                  <td>{{ fmtPctPlain(it.currentPct) }}</td>
                  <td>{{ fmtPctPlain(it.targetPct) }}</td>
                  <td>
                    <span class="plan-money" :class="planActionClass(it.action)">
                      <template v-if="it.buyAmount > 0"
                        >加仓 {{ fmtYuan(it.buyAmount) }} 元</template
                      >
                      <template v-else-if="it.sellAmount > 0"
                        >减仓 {{ fmtYuan(it.sellAmount) }} 元</template
                      >
                      <template v-else>{{ planActionText(it.action) }}</template>
                    </span>
                    <div v-if="it.action !== 'hold'" class="plan-weight-move">
                      占比 {{ fmtPctPlain(it.currentPct) }} → {{ fmtPctPlain(it.targetPct) }}
                    </div>
                    <div v-if="it.feeWarning" class="plan-fee-warn">{{ it.feeWarning }}</div>
                  </td>
                  <td v-if="portfolioPlan.style === 'longhold'" :class="pctClass(it.pnlPct)">
                    {{ fmtPctPlain(it.pnlPct) }}
                  </td>
                  <td v-if="portfolioPlan.style === 'longhold'">
                    <n-tag size="small" :type="categoryTagType(it.category)" :bordered="false">
                      {{ categoryText(it.category) }}
                    </n-tag>
                  </td>
                </tr>
              </tbody>
            </n-table>
            <p class="plan-summary">{{ portfolioPlan.summary }}</p>

            <template v-if="portfolioPlan.tranches.length > 0">
              <h4 class="plan-section-title">分批执行计划</h4>
              <n-table size="small" :bordered="false">
                <thead>
                  <tr>
                    <th>月份</th>
                    <th>计划投入</th>
                    <th>分配</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="t in portfolioPlan.tranches" :key="t.month">
                    <td>{{ t.month }}</td>
                    <td>{{ fmtYuan(t.amount) }} 元</td>
                    <td class="plan-tranche-alloc">
                      <span v-for="a in t.allocations" :key="a.code">
                        {{ planFundName(a.code) }} {{ fmtYuan(a.amount) }}
                      </span>
                    </td>
                  </tr>
                </tbody>
              </n-table>
            </template>

            <template v-if="portfolioPlan.scenario">
              <h4 class="plan-section-title">情景</h4>
              <p class="plan-scenario">
                <strong>基准：</strong>{{ portfolioPlan.scenario.base || '--' }}
              </p>
              <p class="plan-scenario">
                <strong>悲观：</strong>{{ portfolioPlan.scenario.bear || '--' }}
              </p>
            </template>

            <template v-if="portfolioPlan.riskRules.length > 0">
              <h4 class="plan-section-title">认错与退出条件</h4>
              <ul class="plan-risk-rules">
                <li v-for="(r, i) in portfolioPlan.riskRules" :key="i">{{ r }}</li>
              </ul>
            </template>

            <p class="muted-line">
              <template v-if="portfolioPlan.style === 'longhold'">
                按分批计划按月执行；触发认错条件时停止摊薄并减仓。AI
                建议不构成投资建议，也不保证回本。
              </template>
              <template v-else>
                建议按双周/月度节奏执行；不要每天跟着逐基金建议频繁改仓，除非触发止损 / 跌破 20 日线
                / 重大利空。
              </template>
            </p>
          </template>
          <p v-else class="muted-line">
            让 AI 一次性看全部自选基金的趋势、估值、新闻与当前持仓，按所选风格给出组合层面的配置：
            「趋势轮动」给未来 2~4 周目标权重；「长期修复」按质地区分并给 6~12 个月的分批摊薄计划。
            每只基金会给出加仓/减仓金额、占比变化与具体分析。点击右上角「生成 AI 组合建议」。
          </p>
        </n-card>
      </n-tab-pane>
      <n-tab-pane name="targets" tab="目标仓位">
        <n-card title="目标仓位" class="card">
          <template #header-extra>
            <span class="muted-line"
              >目标占比 = 占「计划投入」的比例；留空 = 不设目标（仍按择时逻辑判断）</span
            >
          </template>

          <p v-if="!fundTargets || fundTargets.targets.length === 0" class="muted-line">
            暂无启用中的自选基金。先在「我的基金」添加，再回来设目标占比。
          </p>
          <template v-else>
            <n-alert
              v-if="fundTargets.budget <= 0"
              type="info"
              :bordered="false"
              class="portfolio-alert"
            >
              还没有「计划投入基金市场」金额，目标占比无法换算成金额。请先在上面的「资金计划」里填写。
            </n-alert>
            <n-alert
              v-else-if="targetSum > 100.01"
              type="warning"
              :bordered="false"
              class="portfolio-alert"
            >
              目标合计 {{ targetSum.toFixed(1) }}% 已超过
              100%：超出计划投入的部分没有资金来源，请下调。
            </n-alert>

            <n-table size="small" :bordered="false">
              <thead>
                <tr>
                  <th>基金</th>
                  <th>当前市值</th>
                  <th>当前占计划</th>
                  <th>目标占计划 %</th>
                  <th>目标金额</th>
                  <th>距目标缺口</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in fundTargets.targets" :key="t.fundCode">
                  <td class="fund-cell">
                    <div class="fund-name">{{ t.fundName ?? t.fundCode }}</div>
                    <div class="fund-code">{{ t.fundCode }}</div>
                  </td>
                  <td>{{ fmtMoney(t.currentValue) }}</td>
                  <td>{{ fmtPctPlain(t.currentPct) }}</td>
                  <td>
                    <n-input-number
                      v-model:value="targetDraft[t.fundCode]"
                      :min="0"
                      :max="100"
                      :step="1"
                      :show-button="false"
                      placeholder="不设"
                      size="small"
                      class="target-input"
                    />
                  </td>
                  <td>
                    {{ draftTargetAmount(t) === null ? '--' : fmtMoney(draftTargetAmount(t)) }}
                  </td>
                  <td :class="gapClass(t.gapAmount)">{{ gapText(t.gapAmount) }}</td>
                </tr>
              </tbody>
            </n-table>

            <div class="target-foot">
              <span class="muted-line">目标合计 {{ targetSum.toFixed(1) }}%</span>
              <n-button
                size="small"
                type="primary"
                secondary
                :disabled="targetDirtyCount === 0"
                @click="saveAllTargets"
              >
                保存目标占比{{ targetDirtyCount > 0 ? `（${targetDirtyCount} 处改动）` : '' }}
              </n-button>
            </div>
          </template>
        </n-card>
      </n-tab-pane>
      <n-tab-pane name="portfolio" tab="组合视角">
        <n-card title="组合视角" class="card">
          <template #header-extra>
            <n-space align="center" size="small">
              <n-tag size="tiny" :bordered="false" type="info">
                权重口径：{{ portfolio?.weightBasis === 'position' ? '按持仓市值' : '等权' }}
              </n-tag>
              <n-tag size="tiny" :bordered="false">前十大重仓口径</n-tag>
            </n-space>
          </template>

          <n-empty
            v-if="!portfolio || portfolio.fundCount === 0"
            description="暂无自选基金，先在「我的基金」添加"
          />
          <template v-else>
            <div class="totals">
              <div class="total-item">
                <div class="total-label">自选基金</div>
                <div class="total-value">{{ portfolio.fundCount }}</div>
              </div>
              <div class="total-item">
                <div class="total-label">已知个股暴露</div>
                <div class="total-value">{{ portfolio.totalExposure.toFixed(2) }}%</div>
              </div>
              <div class="total-item">
                <div class="total-label">涉及个股</div>
                <div class="total-value">{{ portfolio.stockCount }}</div>
              </div>
              <div class="total-item">
                <div class="total-label">Top3 集中度（占已知暴露）</div>
                <div class="total-value">{{ portfolio.concentration.top3.toFixed(1) }}%</div>
              </div>
              <div class="total-item">
                <div class="total-label">HHI</div>
                <div class="total-value">{{ portfolio.concentration.hhi.toFixed(3) }}</div>
              </div>
            </div>

            <n-alert
              v-if="highStocks.length > 0"
              type="warning"
              :bordered="false"
              class="portfolio-alert"
            >
              隐性集中度：{{
                highStocks
                  .map((s) => `${s.stockName ?? s.key} ${s.exposure.toFixed(1)}%`)
                  .join('、')
              }}
              ——单只股票在组合内合计暴露已达 {{ CONCENTRATION_WARN_PCT }}%
              以上，多只基金很可能买的是同一批股票。
            </n-alert>

            <div class="sub-title">重仓股组合暴露（Top {{ portfolio.topStocks.length }}）</div>
            <p v-if="portfolio.topStocks.length === 0" class="muted-line">
              暂无重仓股数据（基金季报持仓未采集）
            </p>
            <n-table v-else size="small" :bordered="false">
              <thead>
                <tr>
                  <th>股票</th>
                  <th>组合暴露</th>
                  <th>基金数</th>
                  <th>涉及基金（组合贡献）</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="s in portfolio.topStocks" :key="s.key">
                  <td class="fund-cell">
                    <div class="fund-name">{{ s.stockName ?? s.key }}</div>
                    <div class="fund-code">{{ s.stockCode ?? '--' }}</div>
                  </td>
                  <td :class="s.high ? 'risk-high' : ''">{{ s.exposure.toFixed(2) }}%</td>
                  <td>{{ s.fundCount }}</td>
                  <td class="chips">
                    <span v-for="f in s.funds" :key="f.code" class="chip"
                      >{{ f.name }} {{ f.contribution.toFixed(2) }}%</span
                    >
                  </td>
                </tr>
              </tbody>
            </n-table>

            <div class="sub-title">重仓股重叠（{{ portfolio.overlaps.length }} 对）</div>
            <p v-if="portfolio.overlaps.length === 0" class="muted-line">
              未发现共同重仓股（或持仓数据不足）
            </p>
            <n-table v-else size="small" :bordered="false">
              <thead>
                <tr>
                  <th>基金对</th>
                  <th>共同重仓</th>
                  <th>重叠度</th>
                  <th>共同股票（各自权重）</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="o in portfolio.overlaps" :key="o.fundA.code + o.fundB.code">
                  <td>{{ o.fundA.name }} × {{ o.fundB.name }}</td>
                  <td>{{ o.commonCount }} 只</td>
                  <td
                    :class="o.overlapPct >= 50 ? 'risk-high' : o.overlapPct >= 25 ? 'risk-mid' : ''"
                  >
                    {{ o.overlapPct.toFixed(1) }}%
                  </td>
                  <td class="chips">
                    <span
                      v-for="c in o.commonStocks"
                      :key="c.stockCode ?? c.stockName ?? ''"
                      class="chip"
                    >
                      {{ c.stockName ?? c.stockCode }}（{{ c.weightA.toFixed(1) }}/{{
                        c.weightB.toFixed(1)
                      }}%）
                    </span>
                  </td>
                </tr>
              </tbody>
            </n-table>

            <div class="sub-title">基金相关性（日收益，需 ≥ 20 个共同交易日）</div>
            <p v-if="portfolio.correlations.length === 0" class="muted-line">
              共同交易日不足，暂无法计算
            </p>
            <n-table v-else size="small" :bordered="false">
              <thead>
                <tr>
                  <th>基金对</th>
                  <th>相关系数</th>
                  <th>共同交易日</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in portfolio.correlations" :key="c.fundA.code + c.fundB.code">
                  <td>{{ c.fundA.name }} × {{ c.fundB.name }}</td>
                  <td :class="corrClass(c.corr)">{{ c.corr.toFixed(3) }}</td>
                  <td>{{ c.commonDays }}</td>
                </tr>
              </tbody>
            </n-table>

            <p class="portfolio-hint">
              暴露 = Σ（基金组合权重 × 该股在基金内权重），仅统计前十大重仓股，故合计暴露通常低于
              100%。 重叠度 = 共同持股 min 权重和 ÷
              较小基金权重合计，越高说明两只基金持仓越像。相关系数 ≥ 0.8
              表示同涨同跌严重、分散效果有限。
            </p>
          </template>
        </n-card>
      </n-tab-pane>
      <n-tab-pane name="trades" tab="交易记录">
        <n-card title="交易记录" class="card">
          <template #header-extra>
            <n-space align="center" size="small">
              <n-tag size="small" :bordered="false">共 {{ filteredTrades.length }} 条</n-tag>
              <n-button size="small" type="primary" @click="showForm = !showForm">
                {{ showForm ? '收起' : '录入交易' }}
              </n-button>
            </n-space>
          </template>

          <div v-if="showForm" class="trade-form">
            <n-form
              label-placement="left"
              label-width="90"
              :show-feedback="false"
              class="trade-form-inner"
            >
              <n-form-item label="基金">
                <n-select
                  v-model:value="form.fundCode"
                  :options="formFunds"
                  placeholder="选择要录入的基金"
                  filterable
                  clearable
                  :render-label="renderFundLabel"
                  popup-class="fund-select-popup"
                  class="f-field f-field-fund"
                />
              </n-form-item>
              <n-form-item label="操作">
                <n-select
                  v-model:value="form.tradeType"
                  :options="[
                    { label: '买入（加仓）', value: 'buy' },
                    { label: '卖出（减仓）', value: 'sell' }
                  ]"
                  class="f-field"
                />
              </n-form-item>
              <n-form-item label="份额">
                <n-input-number
                  v-model:value="form.shares"
                  :min="0"
                  :precision="2"
                  placeholder="如 1000.00"
                  class="f-field"
                />
              </n-form-item>
              <n-form-item label="成交净值">
                <n-input-number
                  v-model:value="form.price"
                  :min="0"
                  :precision="4"
                  placeholder="如 1.8500"
                  class="f-field"
                />
              </n-form-item>
              <n-form-item label="手续费">
                <n-input-number
                  v-model:value="form.fee"
                  :min="0"
                  :precision="2"
                  placeholder="如 1.50，可填 0"
                  class="f-field"
                />
              </n-form-item>
              <n-form-item label="交易时间">
                <n-date-picker v-model:value="form.rawDate" type="datetime" class="f-field" />
              </n-form-item>
              <n-form-item label="备注">
                <n-input
                  v-model:value="form.note"
                  placeholder="可选，如：定投 / 止盈"
                  class="f-field"
                />
              </n-form-item>
            </n-form>
            <div class="trade-preview" :class="{ 'is-ready': tradePreview.ready }">
              <template v-if="tradePreview.ready">
                <span class="trade-preview-main">
                  成交金额：{{ tradePreview.shares }} 份 × {{ tradePreview.price.toFixed(4) }} =
                  <strong>{{ fmtMoney(tradePreview.gross) }} 元</strong>
                </span>
                <span class="trade-preview-sub">
                  {{ tradePreview.isBuy ? '+' : '−' }} 手续费 {{ fmtMoney(tradePreview.fee) }} 元 →
                  {{ tradePreview.isBuy ? '合计支出' : '预计到账' }}
                  <strong>{{ fmtMoney(tradePreview.total) }} 元</strong>
                </span>
              </template>
              <span v-else class="muted-line">输入份额和成交净值后，这里会实时显示成交金额</span>
            </div>
            <div class="trade-form-foot">
              <n-button type="primary" @click="submit">保存交易</n-button>
              <n-button @click="showForm = false">取消</n-button>
            </div>
            <n-alert type="info" :bordered="false" class="trade-form-tip">
              份额 = 买入/卖出的基金份数；成交净值 =
              交易当日的基金单位净值。买入按份额×净值+手续费计入成本，卖出按（净值−平均成本）×份额−手续费计已实现盈亏。
            </n-alert>
          </div>

          <div class="trade-filters">
            <n-select
              v-model:value="tradeFundFilter"
              :options="tradeFundOptions"
              placeholder="全部基金"
              clearable
              filterable
              size="small"
              class="trade-filter-fund"
            />
            <n-select
              v-model:value="tradeTypeFilter"
              :options="[
                { label: '全部类型', value: 'all' },
                { label: '买入', value: 'buy' },
                { label: '卖出', value: 'sell' }
              ]"
              size="small"
              class="trade-filter-type"
            />
            <span class="muted-line">按时间倒序 · 每页 {{ TRADE_PAGE_SIZE }} 条</span>
          </div>

          <n-empty v-if="filteredTrades.length === 0" description="暂无交易记录" />
          <template v-else>
            <n-table size="small" :bordered="false">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>基金</th>
                  <th>类型</th>
                  <th>份额</th>
                  <th>价格</th>
                  <th>手续费</th>
                  <th>备注</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in pagedTrades" :key="t.id">
                  <td class="trade-time">{{ fmtTime(t.tradeDate) }}</td>
                  <td class="fund-cell">
                    <div class="fund-name">{{ t.fundName }}</div>
                    <div class="fund-code">{{ t.fundCode }}</div>
                  </td>
                  <td>
                    <n-tag
                      size="tiny"
                      :type="t.tradeType === 'buy' ? 'success' : 'warning'"
                      :bordered="false"
                    >
                      {{ t.tradeType === 'buy' ? '买入' : '卖出' }}
                    </n-tag>
                  </td>
                  <td>{{ t.shares }}</td>
                  <td>{{ t.price.toFixed(4) }}</td>
                  <td>{{ t.fee.toFixed(2) }}</td>
                  <td>{{ t.note ?? '' }}</td>
                  <td>
                    <n-button size="tiny" text type="error" @click="removeTrade(t.id)"
                      >删除</n-button
                    >
                  </td>
                </tr>
              </tbody>
            </n-table>
            <div class="trade-pager">
              <n-pagination
                v-model:page="tradePage"
                :page-size="TRADE_PAGE_SIZE"
                :item-count="filteredTrades.length"
              />
            </div>
          </template>
        </n-card>
      </n-tab-pane>
    </n-tabs>
  </div>
</template>

<style scoped>
.position-tabs {
  margin-bottom: 8px;
}

.tab-body,
:deep(.n-tab-pane) {
  min-width: 0;
}

.card {
  margin-bottom: 16px;
}

.trade-filters {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 4px 0 12px;
}

.trade-filter-fund {
  width: 260px;
}

.trade-filter-type {
  width: 120px;
}

.trade-time {
  white-space: nowrap;
  font-size: 12px;
}

.trade-pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}

.totals {
  display: flex;
  gap: 40px;
  padding: 8px 0 16px;
}

.total-label {
  font-size: 12px;
  color: var(--text-color-3);
}

.total-value {
  font-size: 20px;
  font-weight: 700;
  margin-top: 4px;
  font-variant-numeric: tabular-nums;
}

.up {
  color: #e5484d;
}

.down {
  color: #1f9d55;
}

.muted {
  color: var(--text-color-3);
}

/* ---------- 组合视角 ---------- */

.risk-high {
  color: #e5484d;
  font-weight: 700;
}

.risk-mid {
  color: #d48806;
}

.portfolio-alert {
  margin: 8px 0 4px;
}

.sub-title {
  margin: 18px 0 8px;
  font-size: 13px;
  font-weight: 600;
}

.muted-line {
  margin: 0;
  font-size: 12px;
  color: var(--text-color-3);
}

/* ---------- 目标仓位 ---------- */

.target-input {
  width: 90px;
}

.target-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 12px;
}

/* ---------- 资金计划 ---------- */

.plan-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}

.plan-label {
  font-size: 13px;
  color: var(--text-color-2);
}

.plan-input {
  width: 170px;
}

.plan-unit {
  font-size: 13px;
  color: var(--text-color-3);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  display: inline-block;
  padding: 1px 6px;
  font-size: 11px;
  border-radius: 3px;
  background: var(--action-color, rgba(128, 128, 128, 0.12));
  color: var(--text-color-2);
}

.plan-meta {
  font-size: 12px;
  color: var(--text-color-3);
  margin-bottom: 8px;
}

.plan-view {
  margin: 6px 0 4px;
  font-size: 13px;
}

.plan-reason {
  margin: 0 0 10px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-color-2);
}

.plan-summary {
  margin: 10px 0 4px;
  font-size: 13px;
  font-weight: 500;
}

.plan-action {
  font-weight: 600;
  font-size: 12px;
}

.plan-fee-warn {
  margin-top: 3px;
  font-size: 11px;
  line-height: 1.5;
  color: #d97706;
}

/* ---------- 组合建议：风格与生成参数 ---------- */

.plan-style-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.plan-label {
  font-size: 13px;
  color: var(--text-color-2);
}

.plan-inputs {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-color-soft, rgba(128, 128, 128, 0.06));
}

.plan-input-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
}

.plan-input-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-color-2);
}

.plan-auto-line {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-color-3);
}

.plan-item-logic {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 6px;
  padding: 6px 8px;
  border-left: 2px solid var(--primary-color, #2080f0);
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.06);
  max-width: 560px;
}

.plan-logic-tag {
  flex: none;
  font-size: 11px;
  line-height: 18px;
  color: var(--primary-color, #2080f0);
  white-space: nowrap;
}

.plan-logic-body {
  min-width: 0;
}

.plan-item-reason {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-color-1);
  font-weight: 500;
}

.plan-item-analysis {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-color-2);
  white-space: pre-line;
}

.plan-weight-move {
  margin-top: 3px;
  font-size: 11px;
  color: var(--text-color-3);
  white-space: nowrap;
}

.plan-math {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin-top: 3px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-color-3);
  max-width: 360px;
}

.plan-dd-history {
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-color-3);
  max-width: 560px;
  white-space: pre-line;
}

.plan-money {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}

.plan-totals {
  margin: 4px 0 8px;
  font-size: 13px;
  color: var(--text-color-2);
}

.plan-section-title {
  margin: 16px 0 6px;
  font-size: 13px;
  font-weight: 600;
}

.plan-tranche-alloc {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 12px;
}

.plan-scenario {
  margin: 2px 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-color-2);
}

.plan-risk-rules {
  margin: 4px 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-color-2);
}

.portfolio-hint {
  margin: 14px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-color-3);
}

.fund-cell .fund-name {
  font-weight: 600;
}

.fund-cell .fund-code {
  font-size: 11px;
  color: var(--text-color-3);
}

.trade-form {
  padding: 12px 0 16px;
}

.trade-form-inner {
  max-width: 640px;
}

.f-field {
  width: 220px;
}

/* 基金下拉触发框加宽，完整显示基金名称 */
.f-field-fund {
  width: 320px;
}

/* 下拉面板宽度（两行布局：名称 + 代码） */
:global(.fund-select-popup) {
  width: 340px !important;
}

.fund-option-name {
  font-size: 13px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fund-option-code {
  font-size: 11px;
  color: var(--text-color-3);
  margin-top: 2px;
}

.trade-preview {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px 18px;
  margin: 4px 0 10px;
  padding: 8px 12px;
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.08);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.trade-preview-main {
  font-weight: 500;
}

.trade-preview-sub {
  color: var(--text-color-2);
}

.trade-form-foot {
  display: flex;
  gap: 12px;
  margin-top: 8px;
  padding-left: 90px;
}

.trade-form-tip {
  margin-top: 12px;
  max-width: 640px;
}

.no-trade {
  color: var(--text-color-3);
  padding: 12px 0;
}

.fund-block {
  margin-bottom: 12px;
}

.fund-block-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}

.fund-block-head .fund-name {
  font-weight: 600;
}

.fund-block-head .fund-code {
  font-size: 11px;
  color: var(--text-color-3);
}
</style>
