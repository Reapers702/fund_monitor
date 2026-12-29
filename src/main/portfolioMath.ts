// 组合建议的金额计算（纯函数，便于单测）：
// 模型只负责「目标权重 + 处置分类 + 节奏」，具体买/卖多少钱、怎么摊薄成本由这里确定性算出，
// 避免模型给百分比后四舍五入出不可执行的金额，也避免「买入总额超过可用资金」。

/** 向下取整到 100 元（买入不能超过资金、卖出不能超过持仓） */
export function floorYuan100(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.floor(v / 100 + 1e-7) * 100
}

/** 四舍五入到 100 元（用于「需追加多少钱」这类测算值） */
export function roundYuan100(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.round(v / 100) * 100
}

export interface RawTarget {
  code: string
  currentValue: number
  targetAmount: number
}

export interface PlannedAmount {
  code: string
  /** 计划买入（≥0，100 元取整） */
  buyAmount: number
  /** 计划卖出（≥0，100 元取整） */
  sellAmount: number
  /** 校准后的目标金额 = 当前市值 + 买入 − 卖出 */
  targetAmount: number
}

/**
 * 把「目标金额」换算成可执行的买入/卖出金额：
 * - 卖出按 100 元向下取整，避免超出持仓；
 * - 买入可用资金 = 本次可用资金 + 卖出回款；不够时按比例削减所有买入（不改变卖出），
 *   保证方案不会建议用户花掉没有的钱。
 */
export function buildPlannedAmounts(
  rows: RawTarget[],
  availableCash: number | null
): { rows: PlannedAmount[]; capped: boolean } {
  const rawBuy = rows.map((r) => Math.max(0, r.targetAmount - r.currentValue))
  const rawSell = rows.map((r) => Math.max(0, r.currentValue - r.targetAmount))
  const buyTotal = rawBuy.reduce((a, b) => a + b, 0)
  const sellTotal = rawSell.reduce((a, b) => a + b, 0)
  const funding =
    availableCash === null || !Number.isFinite(availableCash)
      ? null
      : Math.max(0, availableCash) + sellTotal
  const k = funding !== null && buyTotal > funding && buyTotal > 0 ? funding / buyTotal : 1
  const out = rows.map((r, i) => {
    const buyAmount = floorYuan100(rawBuy[i] * k)
    const sellAmount = floorYuan100(rawSell[i])
    return {
      code: r.code,
      buyAmount,
      sellAmount,
      targetAmount: r.currentValue + buyAmount - sellAmount
    }
  })
  return { rows: out, capped: k < 1 }
}

/** 不加仓时回本所需涨幅 %（成本/市值 − 1 × 100）；无持仓或市值为 0 返回 null */
export function reboundNeededPct(costTotal: number, marketValue: number): number | null {
  if (costTotal <= 0 || marketValue <= 0) return null
  return (costTotal / marketValue - 1) * 100
}

/**
 * 在「基金从当前净值反弹 reboundPct%」的假设下，需追加多少钱才能回本（含追加部分一起反弹）：
 *   (V + A)(1 + r) = C + A  →  A = (C − V) / r − V
 * 已回本或反弹假设 ≤0 时返回 0/null。
 */
export function breakevenAddAmount(
  costTotal: number,
  marketValue: number,
  reboundPct: number
): number | null {
  if (costTotal <= 0 || marketValue <= 0 || !(reboundPct > 0)) return null
  const r = reboundPct / 100
  const need = (costTotal - marketValue) / r - marketValue
  return need > 0 ? roundYuan100(need) : 0
}

/** 追加 buyAmount 后的持仓成本（份额按最新净值折算） */
export function avgCostAfter(
  costTotal: number,
  shares: number,
  nav: number,
  buyAmount: number
): number | null {
  if (shares <= 0 || nav <= 0 || costTotal <= 0 || buyAmount < 0) return null
  const newShares = shares + buyAmount / nav
  return newShares > 0 ? (costTotal + buyAmount) / newShares : null
}

/** 追加后回本所需涨幅 %（新成本/净值 − 1 × 100） */
export function reboundNeededAfterPct(avgCostNew: number, nav: number): number | null {
  if (avgCostNew <= 0 || nav <= 0) return null
  return (avgCostNew / nav - 1) * 100
}

export interface RawTranche {
  month: number
  amount: number
  allocations: { code: string; amount: number }[]
}

export interface BuiltTranche {
  month: string
  amount: number
  allocations: { code: string; amount: number }[]
}

/**
 * 把模型给的分批计划校准成「每只基金各月金额之和 = 该基金计划买入额」：
 * - 模型只决定月份节奏与相对分配，绝对金额由目标差额决定（避免分批合计 ≠ 目标差额）；
 * - 缺权重时按月均摊；余数（100 元的整数倍）补到最后一个有分配的月份；
 * - 只保留计划买入额 >0 的基金，金额为 0 的月份直接丢弃。
 */
export function buildTranches(
  raw: RawTranche[],
  buyByCode: Record<string, number>,
  maxMonths: number,
  label: (month: number) => string
): BuiltTranche[] {
  const budgets = Object.entries(buyByCode).filter(([, v]) => v > 0)
  if (budgets.length === 0) return []
  const limit = Math.max(1, Math.min(24, Math.floor(maxMonths) || 12))
  const modelMonths = [...new Set(raw.map((t) => t.month))].filter(
    (m) => Number.isFinite(m) && m >= 1 && m <= limit
  )
  modelMonths.sort((a, b) => a - b)
  const months =
    modelMonths.length > 0
      ? modelMonths
      : Array.from({ length: Math.min(limit, 12) }, (_, i) => i + 1)

  const weights = new Map<string, Map<number, number>>()
  for (const t of raw) {
    for (const a of t.allocations) {
      if (!(a.code in buyByCode)) continue
      const m = weights.get(a.code) ?? new Map<number, number>()
      m.set(t.month, (m.get(t.month) ?? 0) + Math.max(0, a.amount))
      weights.set(a.code, m)
    }
  }

  const perMonth = new Map<number, { code: string; amount: number }[]>()
  const push = (month: number, code: string, amount: number): void => {
    const list = perMonth.get(month) ?? []
    list.push({ code, amount })
    perMonth.set(month, list)
  }

  for (const [code, budget] of budgets) {
    const w = weights.get(code)
    const rawShares = months.map((m) => w?.get(m) ?? 0)
    const sum = rawShares.reduce((a, b) => a + b, 0)
    const shares = sum > 0 ? rawShares.map((x) => x / sum) : months.map(() => 1 / months.length)
    const lastIdx = (() => {
      for (let i = months.length - 1; i >= 0; i--) if (shares[i] > 0) return i
      return months.length - 1
    })()
    let assigned = 0
    months.forEach((m, i) => {
      const amt = floorYuan100(budget * shares[i])
      assigned += amt
      if (amt > 0) push(m, code, amt)
    })
    const remainder = budget - assigned
    if (remainder > 0) push(months[lastIdx], code, remainder)
  }

  return months
    .map((m) => {
      const allocations = (perMonth.get(m) ?? [])
        .filter((a) => a.amount > 0)
        .sort((a, b) => b.amount - a.amount)
      const amount = allocations.reduce((s, a) => s + a.amount, 0)
      return { month: label(m), amount, allocations }
    })
    .filter((t) => t.amount > 0)
}
