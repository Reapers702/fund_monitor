// 基金数据存储（计划书 §8：UNIQUE + ON CONFLICT 幂等，多客户端并发安全）
import type { Pool } from 'pg'
import type { FundDetail } from '../crawler/danjuan'
import type { NavRow } from '../crawler/eastmoney'

// ---------- fund_basic ----------

export interface FundBasicInput {
  code: string
  name: string
  fullName?: string | null
  manager?: string | null
  keeper?: string | null
  foundDate?: string | null
}

/** 基础信息 upsert（蛋卷详情 / 东财降级名称） */
export async function upsertFundBasic(pool: Pool, fund: FundBasicInput): Promise<void> {
  await pool.query(
    `INSERT INTO fund_basic (fund_code, fund_name, fund_full_name, manager, keeper, found_date, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (fund_code) DO UPDATE SET
       fund_name = EXCLUDED.fund_name,
       fund_full_name = COALESCE(EXCLUDED.fund_full_name, fund_basic.fund_full_name),
       manager = COALESCE(EXCLUDED.manager, fund_basic.manager),
       keeper = COALESCE(EXCLUDED.keeper, fund_basic.keeper),
       found_date = COALESCE(EXCLUDED.found_date, fund_basic.found_date),
       updated_at = now()`,
    [
      fund.code,
      fund.name,
      fund.fullName ?? null,
      fund.manager ?? null,
      fund.keeper ?? null,
      fund.foundDate ?? null
    ]
  )
}

export function fundBasicFromDetail(d: FundDetail): FundBasicInput {
  return {
    code: d.code,
    name: d.name,
    fullName: d.fullName,
    manager: d.manager,
    keeper: d.keeper,
    foundDate: d.foundDate
  }
}

// ---------- fund_nav_daily ----------

/** 库里已有的基金名称（fund_basic 有记录返回名称，否则 null）。
 *  用途：例行净值轮询时跳过"基金详情"抓取——详情字段（经理/托管/成立日）不会每天变，
 *  没必要每轮都向蛋卷发一次请求（P0 降请求量） */
export async function fundBasicName(pool: Pool, code: string): Promise<string | null> {
  const r = await pool.query<{ fund_name: string | null }>(
    `SELECT fund_name FROM fund_basic WHERE fund_code = $1`,
    [code]
  )
  return r.rows[0]?.fund_name ?? null
}

/** 最新净值日期；无数据返回 null */
export async function latestNavDate(pool: Pool, code: string): Promise<string | null> {
  const r = await pool.query<{ d: string | null }>(
    `SELECT to_char(max(trade_date), 'YYYY-MM-DD') AS d FROM fund_nav_daily WHERE fund_code = $1`,
    [code]
  )
  return r.rows[0]?.d ?? null
}

/**
 * 幂等写入净值。
 * mode=seed：历史补种 DO NOTHING（可安全重跑）
 * mode=daily：当日滚动更新 DO UPDATE（T 日净值可能盘后多次公布修正）
 */
export async function saveNavRows(
  pool: Pool,
  code: string,
  rows: NavRow[],
  mode: 'seed' | 'daily'
): Promise<number> {
  const valid = rows.filter((r) => r.fsrq)
  if (valid.length === 0) return 0
  // 整批 unnest upsert：首次补种一只老基金可能上千条净值，逐行 INSERT 要走上千次往返。
  // 语义与逐行一致：seed 用 DO NOTHING 可重跑；daily 用 DO UPDATE 滚动当日修正。
  const conflict =
    mode === 'seed'
      ? 'DO NOTHING'
      : `DO UPDATE SET
           dwjz = EXCLUDED.dwjz, ljjz = EXCLUDED.ljjz, jzzzl = EXCLUDED.jzzzl,
           sgzt = EXCLUDED.sgzt, shzt = EXCLUDED.shzt`
  const res = await pool.query(
    `INSERT INTO fund_nav_daily (fund_code, trade_date, dwjz, ljjz, jzzzl, sgzt, shzt)
     SELECT $1, t.d, t.dwjz, t.ljjz, t.jzzzl, t.sgzt, t.shzt
     FROM unnest($2::date[], $3::numeric[], $4::numeric[], $5::numeric[], $6::text[], $7::text[])
          AS t(d, dwjz, ljjz, jzzzl, sgzt, shzt)
     ON CONFLICT (fund_code, trade_date) ${conflict}
     RETURNING 1`,
    [
      code,
      valid.map((r) => r.fsrq),
      valid.map((r) => r.dwjz),
      valid.map((r) => r.ljjz),
      valid.map((r) => r.jzzzl),
      valid.map((r) => r.sgzt),
      valid.map((r) => r.shzt)
    ]
  )
  return res.rowCount ?? 0
}

// ---------- fund_holdings ----------

/** 最近持仓报告日期；无返回 null */
export async function latestHoldingsDate(pool: Pool, code: string): Promise<string | null> {
  const r = await pool.query<{ d: string | null }>(
    `SELECT to_char(max(report_date), 'YYYY-MM-DD') AS d FROM fund_holdings WHERE fund_code = $1`,
    [code]
  )
  return r.rows[0]?.d ?? null
}

export async function saveHoldings(
  pool: Pool,
  code: string,
  reportDate: string,
  rows: {
    rank: number
    stockCode: string | null
    stockName: string | null
    weight: number | null
  }[]
): Promise<number> {
  if (rows.length === 0) return 0
  const res = await pool.query(
    `INSERT INTO fund_holdings (fund_code, report_date, rank, stock_code, stock_name, weight)
     SELECT $1, $2::date, t.r, t.c, t.n, t.w
     FROM unnest($3::int[], $4::text[], $5::text[], $6::numeric[])
          AS t(r, c, n, w)
     ON CONFLICT (fund_code, report_date, rank) DO NOTHING
     RETURNING 1`,
    [
      code,
      reportDate,
      rows.map((r) => r.rank),
      rows.map((r) => r.stockCode),
      rows.map((r) => r.stockName),
      rows.map((r) => r.weight)
    ]
  )
  return res.rowCount ?? 0
}
