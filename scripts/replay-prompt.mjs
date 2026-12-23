/**
 * 历史逐日回放：用 point-in-time 数据（截至 T 收盘）驱动 AI 组合配置，模拟 T+1 收盘成交，
 * 对比不同 prompt / 交互方式在历史窗口上的真实收益与回撤。
 *
 * - 只读数据库（不写 ds_advice / fund_trade / fund_estimate 等业务表）；LLM 结果缓存到 .tmp-ab/replay/
 * - 默认读取应用真实配置（%APPDATA%/fund_monitor/config.json），缺失时回退项目 .env
 * - 无前视：特征只用到 T 及之前；估值取 <=T 最近一版；新闻截至 T 15:40；决策在 T 收盘后做出，
 *   按 T+1 收盘净值成交（申赎确认价），再往后才计入收益
 * - 费用：C 类申购 0、持有 <7 天赎回 1.5%（其余 0）；A 类申购 0.1%、赎回 0.5%（<7 天 1.5%）
 *
 * 用法：
 *   node scripts/replay-prompt.mjs --start 2026-10-13 --end 2026-11-27 --variants v0,v1,v2,v3
 *   node scripts/replay-prompt.mjs --variants v1 --no-cache --news 0
 *   node scripts/replay-prompt.mjs --eval-only        # 不调 LLM，只用缓存/确定性基线重算指标
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { Pool } from 'pg'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(root, '.tmp-ab', 'replay')
mkdirSync(TMP, { recursive: true })

// ---------- 参数 ----------
const argv = process.argv.slice(2)
const argOf = (f, d) => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : d
}
const hasFlag = (f) => argv.includes(f)
const START = argOf('--start', '2026-10-13')
const END = argOf('--end', '2026-11-27')
const USER_ID = Number(argOf('--user', '1'))
const VARIANT_IDS = (argOf('--variants', 'v0,v1,v2,v3,v4') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const INCLUDE_NEWS = argOf('--news', '1') !== '0'
const EVAL_ONLY = hasFlag('--eval-only')
const NO_CACHE = hasFlag('--no-cache')
const LLM_GAP_MS = Number(argOf('--gap', '1200'))
const MAX_TOKENS = Number(argOf('--max-tokens', '900'))
const TAG = argOf('--tag', 'run')

// ---------- 配置：应用 config.json 优先，回退 .env ----------
function loadEnvFile() {
  const env = {}
  const f = join(root, '.env')
  if (!existsSync(f)) return env
  for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (m && !line.trimStart().startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return env
}
function loadAppConfig() {
  const env = loadEnvFile()
  const cfgFile = join(process.env.APPDATA || process.env.HOME || '', 'fund_monitor', 'config.json')
  let cfg = null
  try {
    if (existsSync(cfgFile)) cfg = JSON.parse(readFileSync(cfgFile, 'utf8'))
  } catch {
    cfg = null
  }
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '')
  const pg = cfg?.pg || {}
  const aif = cfg?.aiFund || {}
  const pgHost = pick(pg.host, env.PG_HOST)
  const pgPort = Number(pick(pg.port, env.PG_PORT))
  const pgUser = pick(pg.user, env.PG_USER)
  const pgPassword = pick(pg.password, env.PG_PASSWORD)
  const pgDb = pick(pg.db, env.PG_DB, 'fund_monitor')
  const aiFundDb = pick(aif.db, env.AI_FUND_DB, 'ai_fund')
  return {
    pg: {
      host: pgHost,
      port: pgPort,
      user: pgUser,
      password: pgPassword,
      database: pgDb
    },
    aiFund: {
      host: pick(aif.host, env.AI_FUND_HOST, pgHost),
      port: Number(pick(aif.port, env.AI_FUND_PORT, pgPort)),
      user: pick(aif.user, env.AI_FUND_USER, pgUser),
      password: pick(aif.password, env.AI_FUND_PASSWORD, pgPassword),
      database: aiFundDb
    },
    llm: {
      baseUrl: pick(
        cfg?.deepseek?.baseUrl,
        env.DEEPSEEK_BASE_URL,
        'https://api.deepseek.com'
      ).replace(/\/+$/, ''),
      model: pick(cfg?.deepseek?.model, env.DEEPSEEK_MODEL, 'deepseek-chat'),
      apiKey: pick(cfg?.deepseek?.apiKey, env.DEEPSEEK_API_KEY, '')
    }
  }
}
const CONFIG = loadAppConfig()
const fundPool = new Pool(CONFIG.pg)
const newsPool = new Pool(CONFIG.aiFund)

// ---------- 数据加载（只读） ----------
function dateOnly(d) {
  const dt = typeof d === 'string' ? new Date(d) : d
  const p = (n) => String(n).padStart(2, '0')
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`
}
function dateOffset(iso, days) {
  const d = new Date(iso + 'T00:00:00')
  d.setDate(d.getDate() + days)
  return dateOnly(d)
}

// 与 src/main/analyzer/valuation.ts 的 THEME_INDEX 保持一致（改那里时同步这里）
const THEME_INDEX = [
  ['白酒', '中证白酒'],
  ['食品饮料', '国证食品'],
  ['消费红利', '消费红利'],
  ['消费', '主要消费'],
  ['医药', '全指医药'],
  ['医疗', '中证医疗'],
  ['生物', '全指医药'],
  ['银行', '中证银行'],
  ['证券', '证券公司'],
  ['非银', '证券公司'],
  ['保险', '证券公司'],
  ['军工', '中证军工'],
  ['国防', '中证军工'],
  ['半导体', '中证电子'],
  ['芯片', '中证电子'],
  ['电子', '中证电子'],
  ['科技', '科技龙头'],
  ['信息', '全指信息'],
  ['传媒', '中证传媒'],
  ['通信', '5G通讯'],
  ['5G', '5G通讯'],
  ['计算机', '全指信息'],
  ['软件', '全指信息'],
  ['人工智能', '科技龙头'],
  ['云计算', '全指信息'],
  ['数字', '全指信息'],
  ['新能源车', '新能源车'],
  ['新能源汽车', '新能源车'],
  ['光伏', '新能源车'],
  ['电池', '新能源车'],
  ['新能源', '新能源车'],
  ['煤炭', '中证煤炭'],
  ['有色', '中证有色'],
  ['钢铁', '中证煤炭'],
  ['环保', '中证环保'],
  ['地产', '国证地产'],
  ['房地产', '国证地产'],
  ['红利', '中证红利'],
  ['恒生科技', '恒生科技'],
  ['港股', '恒生指数'],
  ['中概', '中概互联50'],
  ['互联', '中国互联'],
  ['纳斯达克', '纳指100'],
  ['标普', '标普500'],
  ['沪深300', '沪深300'],
  ['中证500', '中证500'],
  ['中证1000', '中证1000'],
  ['上证50', '上证50'],
  ['创业板', '创业板'],
  ['科创', '科创50']
]
const themeIndexOf = (name) => THEME_INDEX.find(([kw]) => name.includes(kw))?.[1] ?? null

async function loadData() {
  const funds = (
    await fundPool.query(
      `SELECT uf.fund_code, f.fund_name
         FROM user_fund uf JOIN fund_basic f ON f.fund_code = uf.fund_code
        WHERE uf.user_id = $1 AND uf.is_active = 1
        ORDER BY uf.fund_code`,
      [USER_ID]
    )
  ).rows.map((r) => ({ code: r.fund_code, name: r.fund_name }))
  const codes = funds.map((f) => f.code)
  if (codes.length === 0) throw new Error('没有活跃自选基金')

  // 净值：从窗口前 160 个交易日左右开始，够算 60 日指标（按自然日约 300 天）
  const navFrom = dateOffset(START, -320)
  const navRows = (
    await fundPool.query(
      `SELECT fund_code, to_char(trade_date, 'YYYY-MM-DD') AS d, dwjz::float8 AS v
         FROM fund_nav_daily
        WHERE fund_code = ANY($1) AND trade_date >= $2::date
        ORDER BY fund_code, trade_date`,
      [codes, navFrom]
    )
  ).rows
  const navByFund = new Map(codes.map((c) => [c, []]))
  for (const r of navRows) navByFund.get(r.fund_code)?.push({ d: r.d, v: r.v })
  const allDates = [...new Set(navRows.map((r) => r.d))].sort()

  // 估值：<=T 最近一版（按基金名匹配主题指数）
  const indexNames = [...new Set(funds.map((f) => themeIndexOf(f.name)).filter(Boolean))]
  const valRows = indexNames.length
    ? (
        await fundPool.query(
          `SELECT index_name, to_char(trade_date, 'YYYY-MM-DD') AS d,
                  pe_percentile::float8 AS pe, pb_percentile::float8 AS pb,
                  roe::float8 AS roe, eva_type
             FROM index_valuation
            WHERE index_name = ANY($1) AND trade_date <= $2::date
            ORDER BY index_name, trade_date`,
          [indexNames, END]
        )
      ).rows
    : []
  const valByIndex = new Map()
  for (const r of valRows) {
    const arr = valByIndex.get(r.index_name) ?? []
    arr.push(r)
    valByIndex.set(r.index_name, arr)
  }

  // 持仓股名（新闻检索关键词）：每个基金每个报告期，回放时按 <=T 取最新
  const holdRows = (
    await fundPool.query(
      `SELECT fund_code, to_char(report_date, 'YYYY-MM-DD') AS rd, stock_name
         FROM fund_holdings
        WHERE fund_code = ANY($1) AND stock_name IS NOT NULL AND stock_name <> ''
        ORDER BY fund_code, report_date, rank`,
      [codes]
    )
  ).rows
  const holdingsByFundDate = new Map()
  for (const r of holdRows) {
    const key = `${r.fund_code}|${r.rd}`
    const arr = holdingsByFundDate.get(key) ?? []
    arr.push(r.stock_name)
    holdingsByFundDate.set(key, arr)
  }
  const reportDatesByFund = new Map()
  for (const r of holdRows) {
    const s = reportDatesByFund.get(r.fund_code) ?? new Set()
    s.add(r.rd)
    reportDatesByFund.set(r.fund_code, s)
  }

  // 新闻：窗口前 30 天 ~ 窗口结束（含盘后）一次读入内存
  const newsRows = (
    await newsPool.query(
      `SELECT (extract(epoch from pub_time) * 1000)::float8 AS ts,
              title, summary, sentiment,
              llm_tags::text AS llm_tags, tags::text AS tags
         FROM raw_news
        WHERE pub_time >= $1::date AND pub_time < ($2::date + interval '1 day')
        ORDER BY pub_time DESC`,
      [dateOffset(START, -30), END]
    )
  ).rows.map((r) => ({
    ts: r.ts,
    title: r.title,
    summary: r.summary,
    sentiment: r.sentiment,
    llmTags: safeJsonArr(r.llm_tags),
    tags: safeJsonArr(r.tags)
  }))

  // 基准（沪深300）：优先拉一次腾讯/东财日K并缓存；失败则用池内等权价格代理
  const benchmark = await loadBenchmark()

  return {
    funds,
    codes,
    navByFund,
    allDates,
    valByIndex,
    holdingsByFundDate,
    reportDatesByFund,
    newsRows,
    benchmark
  }
}
function safeJsonArr(v) {
  if (!v) return []
  try {
    const a = JSON.parse(v)
    return Array.isArray(a) ? a.map(String) : []
  } catch {
    return []
  }
}
async function loadBenchmark() {
  const cacheFile = join(TMP, 'csi300.json')
  try {
    if (existsSync(cacheFile)) {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8'))
      if (cached?.length > 100) return new Map(cached.map((p) => [p.d, p.v]))
    }
  } catch {
    /* ignore */
  }
  try {
    const url =
      'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.000300&klt=101&fqt=1' +
      '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&end=20500101&lmt=400'
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
      signal: AbortSignal.timeout(15000)
    })
    const j = await res.json()
    const klines = j?.data?.klines ?? []
    const pts = klines
      .map((line) => {
        const p = line.split(',')
        return { d: p[0], v: Number(p[2]) }
      })
      .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.d) && Number.isFinite(p.v) && p.v > 0)
    if (pts.length > 100) {
      writeFileSync(cacheFile, JSON.stringify(pts, null, 2))
      return new Map(pts.map((p) => [p.d, p.v]))
    }
  } catch (e) {
    console.warn(`[replay] 沪深300日K获取失败（${e.message}），改用池内动量相对强弱`)
  }
  return null
}

// ---------- 指标工具（point-in-time，全部只用 <=T 数据） ----------
function makeHelpers(data) {
  const idxCache = new Map()
  const idxOf = (code, date) => {
    const key = `${code}|${date}`
    if (idxCache.has(key)) return idxCache.get(key)
    const arr = data.navByFund.get(code) ?? []
    let lo = 0
    let hi = arr.length - 1
    let ans = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (arr[mid].d <= date) {
        ans = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    idxCache.set(key, ans)
    return ans
  }
  const navAt = (code, date) => {
    const arr = data.navByFund.get(code) ?? []
    const i = idxOf(code, date)
    return i >= 0 ? arr[i] : null
  }
  const ret = (code, date, n) => {
    const arr = data.navByFund.get(code) ?? []
    const i = idxOf(code, date)
    if (i < n) return null
    return (arr[i].v / arr[i - n].v - 1) * 100
  }
  const sma = (code, date, n) => {
    const arr = data.navByFund.get(code) ?? []
    const i = idxOf(code, date)
    if (i < n - 1) return null
    let s = 0
    for (let k = i - n + 1; k <= i; k++) s += arr[k].v
    return s / n
  }
  const vol = (code, date, n = 20) => {
    const arr = data.navByFund.get(code) ?? []
    const i = idxOf(code, date)
    if (i < n) return null
    const rets = []
    for (let k = i - n + 1; k <= i; k++) rets.push(arr[k].v / arr[k - 1].v - 1)
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length
    return Math.sqrt(variance) * Math.sqrt(252) * 100
  }
  const maxDD = (code, date, n = 60) => {
    const arr = data.navByFund.get(code) ?? []
    const i = idxOf(code, date)
    if (i < 1) return null
    const start = Math.max(0, i - n + 1)
    let peak = arr[start].v
    let dd = 0
    for (let k = start; k <= i; k++) {
      peak = Math.max(peak, arr[k].v)
      dd = Math.min(dd, arr[k].v / peak - 1)
    }
    return dd * 100
  }
  const valuationAt = (code, date) => {
    const fund = data.funds.find((f) => f.code === code)
    const idx = fund ? themeIndexOf(fund.name) : null
    if (!idx) return null
    const arr = data.valByIndex.get(idx) ?? []
    let lo = 0
    let hi = arr.length - 1
    let ans = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (arr[mid].d <= date) {
        ans = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    return ans >= 0 ? arr[ans] : null
  }
  return { idxOf, navAt, ret, sma, vol, maxDD, valuationAt }
}

function fundFeatures(data, h, fund, date) {
  const last = h.navAt(fund.code, date)
  const ma20 = h.sma(fund.code, date, 20)
  const ma60 = h.sma(fund.code, date, 60)
  const v = h.valuationAt(fund.code, date)
  let bench = null
  if (data.benchmark) {
    const arr = [...data.benchmark.entries()].filter(([d]) => d <= date).sort()
    if (arr.length >= 61) {
      const cur = arr[arr.length - 1][1]
      bench = {
        r5: (cur / arr[arr.length - 6][1] - 1) * 100,
        r20: (cur / arr[arr.length - 21][1] - 1) * 100,
        r60: (cur / arr[arr.length - 61][1] - 1) * 100,
        ma20Dev: ma20PctFromSeries(arr.slice(-20).map((x) => x[1]))
      }
    }
  }
  return {
    code: fund.code,
    name: fund.name,
    nav: last?.v ?? null,
    r1: h.ret(fund.code, date, 1),
    r5: h.ret(fund.code, date, 5),
    r10: h.ret(fund.code, date, 10),
    r20: h.ret(fund.code, date, 20),
    r60: h.ret(fund.code, date, 60),
    vol20: h.vol(fund.code, date, 20),
    maxDD60: h.maxDD(fund.code, date, 60),
    ma20Dev: ma20 && last ? (last.v / ma20 - 1) * 100 : null,
    ma60Dev: ma60 && last ? (last.v / ma60 - 1) * 100 : null,
    pePctl: v?.pe ?? null,
    pbPctl: v?.pb ?? null,
    roe: v?.roe ?? null,
    evaType: v?.eva_type ?? null,
    bench
  }
}
function ma20PctFromSeries(arr) {
  if (arr.length === 0) return null
  const ma = arr.reduce((a, b) => a + b, 0) / arr.length
  return (arr[arr.length - 1] / ma - 1) * 100
}

function fmt(v, digits = 1, suffix = '') {
  if (v === null || v === undefined || Number.isNaN(v)) return '--'
  return `${v >= 0 ? (digits === 0 ? '' : '') : ''}${v.toFixed(digits)}${suffix}`
}

// 新闻：point-in-time 过滤 + 可用性排序（复刻 news/reader.ts 的思路，日期相对 T 计算）
const CST = '+08:00'
const cstDayStartMs = (iso) => new Date(`${iso}T00:00:00${CST}`).getTime()
const cstCutoffMs = (date) => new Date(`${date}T15:40:00${CST}`).getTime()

function newsForFund(data, fund, date, limit = 2) {
  const cutoffMs = cstCutoffMs(date)
  const fromMs = cstDayStartMs(dateOffset(date, -30))
  const kw = fund.name.replace(/[联接A-C0-9]+$/g, '').slice(0, 6)
  // 取 <=T 最近一期持仓股名
  const rds = [...(data.reportDatesByFund.get(fund.code) ?? [])].filter((d) => d <= date).sort()
  const rd = rds[rds.length - 1]
  const stockNames = rd ? (data.holdingsByFundDate.get(`${fund.code}|${rd}`) ?? []).slice(0, 8) : []
  const tags = [kw, ...stockNames].filter((x) => x && x.trim())
  if (tags.length === 0) return []
  const matched = []
  for (const n of data.newsRows) {
    if (n.ts > cutoffMs || n.ts < fromMs) continue
    const hay = `${n.title ?? ''}`
    const hit =
      n.llmTags.some((t) => tags.includes(t)) ||
      n.tags.some((t) => tags.includes(t)) ||
      tags.some((t) => hay.includes(t))
    if (!hit) continue
    matched.push(n)
  }
  const dayMs = 86400000
  const ageDays = (n) => Math.max(0, (cutoffMs - n.ts) / dayMs)
  const quality = (n) => (n.summary && n.summary.trim() ? 0 : n.title && n.title.trim() ? 3 : 6)
  const usable = (n) => (n.summary && n.summary.trim()) || n.sentiment !== null
  const ranked = matched
    .filter((n) => usable(n))
    .sort((a, b) => quality(a) + ageDays(a) / 5 - (quality(b) + ageDays(b) / 5))
    .slice(0, limit)
  return ranked.map((n) => {
    const age = Math.round(ageDays(n))
    const title = (n.title || '(无标题)').slice(0, 42)
    const sum = n.summary ? ' | ' + n.summary.slice(0, 46) : ''
    return `[${age === 0 ? '今天' : age + '天前'}|${n.sentiment ?? '未知'}] ${title}${sum}`
  })
}
function marketNews(data, date, limit = 3) {
  const cutoffMs = cstCutoffMs(date)
  const fromMs = cstDayStartMs(dateOffset(date, -3))
  const rows = data.newsRows.filter(
    (n) => n.ts <= cutoffMs && n.ts >= fromMs && n.title && n.title.trim()
  )
  const quality = (n) => (n.summary && n.summary.trim() ? 0 : 3)
  const ageDays = (n) => Math.max(0, (cutoffMs - n.ts) / 86400000)
  return rows
    .sort((a, b) => quality(a) + ageDays(a) / 5 - (quality(b) + ageDays(b) / 5))
    .slice(0, limit)
    .map((n) => `[${Math.round(ageDays(n))}天前|${n.sentiment ?? '未知'}] ${n.title.slice(0, 46)}`)
}

// ---------- Prompt 变体 ----------
const OUTPUT_SPEC = `输出格式（必须严格遵守，只输出一个 JSON 对象，不要 markdown 代码块、不要任何额外文字）：
{"cashPct": 数字, "allocations":[{"code":"6位基金代码","weightPct":数字}], "marketView":"不超过40字", "reason":"不超过120字"}
约束：cashPct 与所有 weightPct 均为 0~100 的数字，且 cashPct + ΣweightPct = 100；不买的基金不要列入；只使用下面列出的基金代码。`

const VARIANTS = {
  v0: {
    name: '通用组合经理（基线）',
    system: `你是一位专业的A股场外基金组合投资经理。你的目标是在未来 5~10 个交易日（约 1~2 周）内，让组合获得尽可能高的收益，同时控制最大回撤。你可以把资金配置到给定基金，或保留现金（现金收益按 0 计）。只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请给出你今天收盘后的目标配置权重（未来 1~2 周有效）。${OUTPUT_SPEC}`
  },
  v1: {
    name: '趋势跟踪 + 风控（显式规则）',
    system: `你是一位以趋势跟踪和风险控制为核心的A股基金组合经理，只做右侧交易。目标：未来 1~3 周让组合收益尽可能高，同时严控回撤。
必须遵守的决策框架：
1. 只买趋势向上的基金：近20日收益 > 0 且 净值在20日均线之上；同时看5/10/60日动量、波动率、相对沪深300强弱。优先选动量排名靠前且未短期过热（近5日涨幅未超过12%）的基金。
2. 趋势破坏立即退出：某基金近20日收益转负、净值跌破20日均线、或近5日明显加速下跌 → 目标权重设为 0。
3. 市场环境：若沪深300在20日均线之下，或池内上涨的基金不足一半，降低权益仓位并提高现金（至少30%~50%现金）；若沪深300在20日线上且动量为正，可保持较高权益仓位。
4. 估值分位只作辅助参考：低估不是买入理由，高估时降低权重；又贵又弱的基金坚决不买。
5. 集中而非平均：最多持有 3~5 只强势基金，单只不超过35%；优先选择不同板块的趋势领先者；不要为了分散而买弱势基金。
6. 控制换手：只在趋势或排名发生实质变化时调整；调仓后原则上持有至少一周，除非触发止损/跌破均线。
7. 不抄底、不摊平亏损、不追逐单日暴涨。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请按上述框架给出今天收盘后的目标配置权重。${OUTPUT_SPEC}`
  },
  v2: {
    name: '强势动量轮动',
    system: `你是一位进攻型的A股基金趋势轮动经理，目标是在未来 1~2 周获得尽可能高的收益，同时用趋势止损控制回撤。
策略：
- 只持有当前趋势最强的 1~3 只基金（按 20日/60日动量、相对沪深300强弱、净值相对20日均线位置综合排序）；单只权重 30%~50%。
- 若没有任何基金同时满足“近20日收益>0 且在20日均线之上”，则 100% 持现金，空仓等待。
- 持有的基金一旦近20日收益转负或跌破20日均线，下一交易日清仓。
- 不买估值极高且动量走弱的基金；不抄底、不补跌。
- 尽量保持权重稳定，减少无意义换手。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请给出今天收盘后的目标配置权重。${OUTPUT_SPEC}`
  },
  v6: {
    name: '动量轮动·新闻风控版',
    system: `你是一位以趋势跟随为核心的A股基金轮动经理，目标是在未来 1~2 周获得尽可能高的收益，同时用趋势止损控制回撤。
决策框架：
1. 只从同时满足“近20日收益 > 0”且“最新净值在20日均线之上”的基金中选择；没有基金满足 → 100% 持有现金。
2. 排序标准：优先 近20日动量 最强，其次参考 60日动量、相对沪深300的20日超额、相对20日均线位置；选最强的 1~3 只，单只权重 30%~50%。
3. 趋势破坏立即退出：持有的基金近20日收益转负或跌破20日均线 → 目标权重设为 0。
4. 新闻只用于风险否决：某基金出现明确的重大利空（监管调查/处罚、业绩暴雷、大额减持、行业政策冲击）时，降低或清零其权重；普通利好/情绪新闻不能单独作为买入理由，不要因为新闻追涨。
5. 估值分位只作辅助：低估值不是买入理由；PE分位极高且动量走弱的基金回避。
6. 不抄底、不摊平亏损、不追单日暴涨（近5日涨幅>15%且偏离20日线>12%时谨慎/降权）。
7. 保持操作稳定：趋势未破坏时不要因排名微小变化频繁换仓，调仓后尽量持有至少一周（除非触发止损/跌破均线）。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请按上述框架给出今天收盘后的目标配置权重。${OUTPUT_SPEC}`
  },
  v8: {
    name: '双周/月度趋势配置（低换手）',
    system: `你是一位以趋势跟踪为主的A股基金组合经理，做双周/月度调仓（本次决策后计划持有约 10~20 个交易日，期间不频繁交易）。目标：未来 2~4 周让组合收益尽可能高，同时控制回撤。
决策框架：
1. 趋势筛选：只配置 近20日收益 > 0 且 最新净值在20日均线之上 的基金；按 20日动量（主）、60日动量、相对沪深300的20日超额、相对20日均线位置 综合选最强。
2. 持有 1~3 只最强趋势基金，单只 30%~50%；没有基金满足趋势条件 → 100% 现金。
3. 低换手纪律（重要）：场外基金持有不足7天赎回费1.5%，且频繁调仓会侵蚀收益。只有出现以下情况才换仓：持仓基金近20日收益转负、或跌破20日均线、或出现综合趋势显著更强的基金（20日动量差距≥5个百分点）；不要因为单日波动或排名微小变化换仓。估值分位/普通新闻不构成换仓理由。
4. 新闻只作风险否决：重大利空（监管查处、业绩暴雷、大额减持、行业政策冲击）可降低或清零权重；普通利好不能单独作为买入理由，不追新闻。
5. 极端弱势防守：沪深300在20日均线下方且近20日跌幅>5%、池内几乎没有基金站上20日线时，可保持高比例现金。
6. 不抄底、不摊平亏损、不追单日暴涨（近5日涨幅>15%且偏离20日线>12%时谨慎/降权）；低估值不是买入理由。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请按上述框架给出未来 2~4 周的目标配置权重，并尽量保持与上次调仓的一致性。${OUTPUT_SPEC}`
  },
  v7: {
    name: '趋势候选 + AI风险审查（约束交互）',
    system: `你是一位A股基金趋势轮动经理兼风险审查员。用户消息里会给出“趋势候选池”——由确定性规则按 近20日动量 选出的前 3 只（都满足近20日收益>0且站上20日均线）。
你的任务是在候选池内做配置与风险否决：
1. 默认配置：持有候选池中动量最强的 2 只，各 50%；如果只有 1 只候选，可根据市场环境给 50%~100%（其余现金）；如果候选池为空，则 100% 现金。
2. 你有有限否决权：若候选基金出现明确的重大利空新闻（监管调查/处罚、业绩暴雷、大额减持、行业政策冲击），或短期严重过热（近5日涨幅>15%且偏离20日线>12%），或从数据看趋势明显减弱，可将其权重降为 0 或降低，空出的仓位转为现金或给同为候选的另一只。
3. 只能在候选池内选择，绝对不要买入候选池外的基金。
4. 低估值不是买入理由；不抄底、不摊平亏损、不追逐单日暴涨。
5. 保持操作稳定：趋势未破坏时不要因为排名微小变化或普通新闻频繁换仓。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请给出今天收盘后的目标配置权重（只包含候选池内的基金代码；无候选则 100% 现金）。${OUTPUT_SPEC}`,
    shortlist: true
  },
  v4: {
    name: '动量轮动·周频稳定版',
    system: `你是一位以趋势跟随为核心的A股基金轮动经理。每 5 个交易日做一次周度调仓，请给出未来一周的目标配置权重。
决策框架：
1. 趋势筛选：只考虑 近20日收益 > 0 且 最新净值在20日均线之上 的基金；同时参考 60日收益、相对沪深300的20日超额、相对20/60日均线的位置，选出综合趋势最强的基金。
2. 持仓数量：持有 1~3 只最强趋势基金，单只权重 30%~50%。
3. 仓位控制：如果没有任何基金通过趋势筛选 → 100% 现金；如果只有 1 只通过且沪深300在20日均线下方 → 该只最多 50%、其余现金；否则保持较高权益仓位。
4. 稳定性：已持有的基金只要没有跌破20日均线且近20日收益仍为正，不要因单日波动或排名微小变化就卖出；只有跌破均线、20日收益转负，或出现动量显著更强的基金（20日动量差距≥5个百分点）才换仓。
5. 避免追高：近5日涨幅超过15%且偏离20日均线超过12%的基金，降低权重或等回调；不抄底、不摊平亏损、不买20日动量为负的基金。
6. 估值分位只作风险提示：PE分位>90%且趋势减弱时降低权重；低估值不是买入理由。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请按上述框架给出未来一周（5个交易日）的目标配置权重，尽量保持与上周操作的一致性、只在趋势变化时调仓。${OUTPUT_SPEC}`
  },
  v3: {
    name: '估值+趋势混合',
    system: `你是一位兼顾估值安全边际与趋势确认的A股基金组合经理。目标：未来 2~4 周获得较高收益并控制回撤。
决策规则：
1. 优先选择“趋势向上且估值不贵”的基金：近20日收益 > 0、净值在20日均线之上，且 PE 历史分位不高于70%（越低越好）；如果有多个候选，用20日/60日动量和相对沪深300超额排序。
2. 若某基金趋势向上但 PE 分位高于80%，只可小仓位（≤15%）或回避；若趋势破坏（近20日收益转负或跌破20日均线），无论估值多低都清仓。
3. 若没有同时满足“趋势向上+估值合理”的基金，保留至少50%现金。
4. 最多持有 4 只，单只不超过30%，不同板块优先；避免高相关重复暴露。
5. 不抄底、不摊平、不追逐单日暴涨；控制换手，调仓后尽量持有一周以上。
只依据提供的数据判断，不编造未提供的信息。`,
    userPrefix: '',
    userSuffix: `请给出今天收盘后的目标配置权重（未来 2~4 周视角）。${OUTPUT_SPEC}`
  }
}

// v2n：与 v2 相同提示词，但不注入新闻（做新闻消融）
VARIANTS.v2n = { ...VARIANTS.v2, name: '强势动量轮动（无新闻）', noNews: true }

function buildUserPrompt(data, h, features, date, market, newsText, includeNews = true) {
  const lines = []
  lines.push(`分析日期：${date}（收盘后）。`)
  if (market.bench) {
    lines.push(
      `市场基准：沪深300 近5日 ${fmt(market.bench.r5)}%、近20日 ${fmt(market.bench.r20)}%、近60日 ${fmt(market.bench.r60)}%，相对20日均线 ${fmt(market.bench.ma20Dev)}%。`
    )
  }
  lines.push(
    `池内概况：${features.length} 只自选基金，近20日上涨 ${market.up20}/${features.length} 只，站上20日均线 ${market.aboveMA}/${features.length} 只，20日平均收益 ${fmt(market.avgR20)}%。`
  )
  lines.push('')
  lines.push('基金池（截至 T 收盘；收益/波动/回撤单位 %，估值分位为 0~1 的绝对值，越低越便宜）：')
  lines.push(
    '代码 名称 | 1日 5日 20日 60日收益 | 20日年化波动 | 60日最大回撤 | 相对20日线 | 相对60日线 | PE分位 PB分位'
  )
  for (const f of features) {
    const val =
      f.pePctl === null && f.pbPctl === null
        ? '估值 --'
        : `PE分位 ${f.pePctl === null ? '--' : (f.pePctl * 100).toFixed(0) + '%'} PB分位 ${f.pbPctl === null ? '--' : (f.pbPctl * 100).toFixed(0) + '%'}`
    lines.push(
      `${f.code} ${f.name} | ${fmt(f.r1)} ${fmt(f.r5)} ${fmt(f.r20)} ${fmt(f.r60)} | ${fmt(f.vol20)} | ${fmt(f.maxDD60)} | ${fmt(f.ma20Dev)}% | ${fmt(f.ma60Dev)}% | ${val}`
    )
    if (includeNews) {
      const ns = newsForFund(
        data,
        data.funds.find((x) => x.code === f.code),
        date,
        2
      )
      if (ns.length > 0) lines.push(`  相关新闻：${ns.join(' ；')}`)
    }
  }
  if (includeNews && newsText.length > 0) {
    lines.push('')
    lines.push(`近3天市场要闻：${newsText.join(' ；')}`)
  }
  lines.push('')
  lines.push(`现金视为无风险资产，收益为 0；所有基金均为场外基金，按次日收盘净值成交。`)
  return lines.join('\n')
}

// ---------- LLM 调用 + 缓存 ----------
const cacheFile = join(TMP, 'cache.json')
let cache = {}
if (existsSync(cacheFile)) {
  try {
    cache = JSON.parse(readFileSync(cacheFile, 'utf8'))
  } catch {
    cache = {}
  }
}
const usage = { calls: 0, hits: 0, prompt: 0, completion: 0, errors: 0 }
let lastCallAt = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function chat(system, user, attempt = 1) {
  const key = createHash('sha256').update(`${CONFIG.llm.model}\n${system}\n${user}`).digest('hex')
  if (!NO_CACHE && cache[key]) {
    usage.hits++
    return cache[key]
  }
  const gap = LLM_GAP_MS - (Date.now() - lastCallAt)
  if (gap > 0) await sleep(gap)
  lastCallAt = Date.now()
  try {
    const res = await fetch(`${CONFIG.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CONFIG.llm.apiKey}`,
        Accept: 'application/json'
      },
      body: JSON.stringify({
        model: CONFIG.llm.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        temperature: 0,
        max_tokens: MAX_TOKENS,
        thinking: { type: 'disabled' },
        enable_thinking: false
      }),
      signal: AbortSignal.timeout(90000)
    })
    const text = await res.text()
    usage.calls++
    if (res.status === 429 && attempt <= 3) {
      const m = text.match(/"retryAfterSeconds":\s*(\d+)/)
      const wait = ((m ? Number(m[1]) : 3) + 1) * 1000
      console.warn(`  [429] 等待 ${wait / 1000}s 重试`)
      await sleep(wait)
      return chat(system, user, attempt + 1)
    }
    if (!res.ok) {
      usage.errors++
      const out = { raw: '', error: `HTTP ${res.status}: ${text.slice(0, 200)}` }
      cache[key] = out
      saveCache()
      return out
    }
    const j = JSON.parse(text)
    usage.prompt += j.usage?.prompt_tokens ?? 0
    usage.completion += j.usage?.completion_tokens ?? 0
    const content = (j.choices?.[0]?.message?.content ?? '').trim()
    const out = content
      ? { raw: content, error: null }
      : { raw: '', error: `空响应（finish_reason=${j.choices?.[0]?.finish_reason ?? '?'}）` }
    cache[key] = out
    saveCache()
    return out
  } catch (e) {
    usage.errors++
    const out = { raw: '', error: (e && e.message) || String(e) }
    return out
  }
}
function saveCache() {
  try {
    writeFileSync(cacheFile, JSON.stringify(cache))
  } catch {
    /* ignore */
  }
}

function parsePortfolio(raw, codes) {
  if (!raw) return null
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0])
    const cash = Number(j.cashPct)
    if (!Number.isFinite(cash)) return null
    const alloc = Array.isArray(j.allocations) ? j.allocations : []
    const weights = {}
    for (const a of alloc) {
      const code = String(a?.code ?? '').trim()
      const w = Number(a?.weightPct)
      if (!codes.includes(code) || !Number.isFinite(w)) continue
      weights[code] = Math.max(0, Math.min(100, (weights[code] ?? 0) + w))
    }
    let total = Math.max(0, Math.min(100, cash)) + Object.values(weights).reduce((a, b) => a + b, 0)
    if (total <= 0)
      return {
        weights: {},
        cashPct: 100,
        marketView: String(j.marketView ?? ''),
        reason: String(j.reason ?? ''),
        adjusted: true
      }
    // 归一化到 100（模型偶尔差几个百分点；避免整条作废）
    const scale = 100 / total
    const outW = {}
    for (const [k, v] of Object.entries(weights)) outW[k] = (v * scale) / 100 // 转成 0~1 权重
    return {
      weights: outW,
      cashPct: Math.max(0, Math.min(100, cash)) * scale,
      marketView: String(j.marketView ?? ''),
      reason: String(j.reason ?? ''),
      adjusted: Math.abs(total - 100) > 0.5
    }
  } catch {
    return null
  }
}

// ---------- 回测执行引擎（真实费用 + FIFO 持有期） ----------
function isAClass(fund) {
  const n = fund.name.trim()
  return /A$/.test(n) || (!/C$/.test(n) && !/E$/.test(n))
}
function feeRates(fund) {
  if (isAClass(fund)) return { buy: 0.001, sell: 0.005, sellShort: 0.015 }
  return { buy: 0, sell: 0, sellShort: 0.015 }
}

/**
 * decisions: Map<date, {weights: {code: fraction 0..1}, cashPct}>
 * 规则：date T 收盘后决策 → 下一交易日（T+1）收盘按净值成交，T+2 起才享受新持仓收益。
 */
function simulate(data, h, dates, decisions, opts = {}) {
  const feeMode = opts.feeMode ?? 'real' // real | zero
  const threshold = opts.tradeThresholdPct ?? 0.5 // 目标变化 <0.5% 组合价值不交易
  const startIdx = dates.indexOf(START)
  if (startIdx < 0) throw new Error('START 不在交易日列表')
  const lastIdx = dates.indexOf(END)
  if (lastIdx < 0) throw new Error('END 不在交易日列表')
  const fundByCode = new Map(data.funds.map((f) => [f.code, f]))

  const lots = new Map() // code -> [{units, date}]
  let cash = 100000
  let peak = 100000
  let maxDD = 0
  let fees = 0
  let tradedValue = 0
  let trades = 0
  const curve = [] // {date, value}
  const values = []

  const portfolioValue = (date) => {
    let v = cash
    for (const [code, lts] of lots) {
      const nav = h.navAt(code, date)?.v
      if (nav !== undefined) for (const l of lts) v += l.units * nav
    }
    return v
  }
  const execute = (decision, date) => {
    if (!decision) return
    const valueBefore = portfolioValue(date)
    // 归一化：确保基金权重合计 <=1
    const totalW = Object.values(decision.weights ?? {}).reduce((a, b) => a + b, 0)
    const scale = totalW > 1 ? 1 / totalW : 1
    const targets = new Map()
    for (const [code, w] of Object.entries(decision.weights ?? {})) {
      if (!fundByCode.has(code)) continue
      const nav = h.navAt(code, date)?.v
      if (nav === undefined) continue
      targets.set(code, { target: w * scale * valueBefore, nav })
    }
    // 先卖后买：必须覆盖"旧持仓但新决策不再持有"的基金（目标权重=0，全部卖出）
    const sells = []
    const buys = []
    const allCodes = new Set([...lots.keys(), ...targets.keys()])
    for (const code of allCodes) {
      const lts = lots.get(code) ?? []
      const t = targets.get(code)
      const curNav = t?.nav ?? h.navAt(code, date)?.v
      if (curNav === undefined) continue
      const curVal = lts.reduce((a, l) => a + l.units * curNav, 0)
      const delta = (t?.target ?? 0) - curVal
      if (Math.abs(delta) < (threshold / 100) * valueBefore) continue
      if (delta < 0) sells.push({ code, delta, nav: curNav })
      else buys.push({ code, delta, nav: curNav })
    }
    for (const s of sells) {
      const fund = fundByCode.get(s.code)
      const rates = feeMode === 'zero' ? { buy: 0, sell: 0, sellShort: 0 } : feeRates(fund)
      let need = -s.delta
      const lts = lots.get(s.code) ?? []
      while (need > 1e-6 && lts.length > 0) {
        const lot = lts[0]
        const lotVal = lot.units * s.nav
        const sellVal = Math.min(lotVal, need)
        const sellUnits = sellVal / s.nav
        const heldDays = Math.round(
          (new Date(date + 'T00:00:00') - new Date(lot.date + 'T00:00:00')) / 86400000
        )
        // 可选交互：持有不足 N 天的份额不卖（避免 C 类 1.5% 短期赎回费），顺延到下次决策
        if (opts.minHoldDays && heldDays < opts.minHoldDays) break
        const feeRate = heldDays < 7 ? rates.sellShort : rates.sell
        const fee = sellVal * feeRate
        fees += fee
        tradedValue += sellVal
        cash += sellVal - fee
        lot.units -= sellUnits
        need -= sellVal
        if (lot.units <= 1e-8) lts.shift()
      }
      lots.set(s.code, lts)
      trades++
    }
    for (const b of buys) {
      const amount = Math.min(b.delta, cash)
      if (amount <= 1e-6) continue
      const fund = fundByCode.get(b.code)
      const rates = feeMode === 'zero' ? { buy: 0, sell: 0, sellShort: 0 } : feeRates(fund)
      const fee = amount * rates.buy
      fees += fee
      tradedValue += amount
      cash -= amount
      const units = (amount - fee) / b.nav
      const lts = lots.get(b.code) ?? []
      lts.push({ units, date })
      lots.set(b.code, lts)
      trades++
    }
  }

  let pending = null
  for (let i = startIdx; i <= lastIdx; i++) {
    const date = dates[i]
    // 今天收盘：先按 T-1 收盘后的决策在今日收盘成交（决策日 T-1）
    if (pending) {
      execute(pending, date)
      pending = null
    }
    // 记录当日收盘市值（已含今日成交费用）
    const v = portfolioValue(date)
    peak = Math.max(peak, v)
    maxDD = Math.min(maxDD, v / peak - 1)
    values.push(v)
    curve.push({ date, value: +v.toFixed(2) })
    // 今日收盘后的决策，留到下一交易日收盘执行
    const dec = decisions.get(date)
    if (dec) pending = dec
  }
  const endValue = values[values.length - 1]
  // 年化收益（按交易日 252）
  const days = values.length - 1
  const totalRet = (endValue / 100000 - 1) * 100
  const ann = days > 0 ? (Math.pow(endValue / 100000, 252 / days) - 1) * 100 : 0
  // 夏普（相对现金 0）
  const rets = []
  for (let i = 1; i < values.length; i++) rets.push(values[i] / values[i - 1] - 1)
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1)
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length || 1)
  const sharpe = variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(252) : 0
  const avgValue = values.reduce((a, b) => a + b, 0) / values.length
  return {
    totalRet: +totalRet.toFixed(2),
    annualized: +ann.toFixed(1),
    maxDD: +(maxDD * 100).toFixed(2),
    sharpe: +sharpe.toFixed(2),
    fees: +fees.toFixed(1),
    feePct: +((fees / avgValue) * 100).toFixed(2),
    turnoverPct: +((tradedValue / avgValue) * 100).toFixed(1),
    trades,
    endValue: +endValue.toFixed(0),
    curve
  }
}

function benchmarkBuyHold(data, h, dates, equalWeight = true) {
  const startIdx = dates.indexOf(START)
  const lastIdx = dates.indexOf(END)
  const buyDate = dates[startIdx + 1] // 与策略首次成交日一致（T+1 收盘）
  const endDate = dates[lastIdx]
  const funds = data.funds
  const rets = funds.map((f) => {
    const a = h.navAt(f.code, buyDate)?.v
    const b = h.navAt(f.code, endDate)?.v
    return a && b ? (b / a - 1) * 100 : null
  })
  const valid = rets.filter((x) => x !== null)
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length
  // 最大回撤（等权每日再平衡近似：每日平均净值）
  let peak = 100000
  let maxDD = 0
  for (let i = dates.indexOf(buyDate); i <= lastIdx; i++) {
    const d = dates[i]
    const vals = funds
      .map((f) => {
        const a = h.navAt(f.code, buyDate)?.v
        const c = h.navAt(f.code, d)?.v
        return a && c ? c / a : null
      })
      .filter((x) => x !== null)
    const v = 100000 * (vals.reduce((a, b) => a + b, 0) / vals.length)
    peak = Math.max(peak, v)
    maxDD = Math.min(maxDD, v / peak - 1)
  }
  return { buyDate, endDate, ret: +avg.toFixed(2), maxDD: +(maxDD * 100).toFixed(2) }
}

// ---------- 主流程 ----------
async function main() {
  const data = await loadData()
  const h = makeHelpers(data)
  const dates = data.allDates.filter((d) => d >= START && d <= END)
  console.log(
    `基金 ${data.funds.length} 只；窗口 ${START}~${END}（${dates.length} 个交易日）；快照起点 ${dates[0]}`
  )
  if (data.benchmark) console.log('基准：沪深300 日K（已缓存/拉取）')

  // 每日特征 + prompt 缓存
  const featuresByDate = new Map()
  const marketByDate = new Map()
  const newsByDate = new Map()
  for (const d of dates) {
    const fs = data.funds.map((f) => fundFeatures(data, h, f, d))
    featuresByDate.set(d, fs)
    const up20 = fs.filter((x) => (x.r20 ?? 0) > 0).length
    const aboveMA = fs.filter((x) => (x.ma20Dev ?? -1) > 0).length
    const avgR20 = fs.reduce((a, x) => a + (x.r20 ?? 0), 0) / fs.length
    const bench = fs[0]?.bench ?? null
    marketByDate.set(d, { up20, aboveMA, avgR20, bench })
    newsByDate.set(d, marketNews(data, d, 3))
  }

  // 生成/读取决策
  const decisionsByVariant = new Map()
  for (const vid of VARIANT_IDS) {
    if (vid.startsWith('det:')) {
      // 确定性动量基线：det:<topK>:<lookback r5/r10/r20/r60>[:trend]
      const [, kStr, lb, trendFlag] = vid.split(':')
      const k = Number(String(kStr).replace(/^top/, '')) || 2
      const trendOnly = trendFlag === 'trend'
      const map = new Map()
      for (const d of dates) {
        const fs = featuresByDate
          .get(d)
          .filter((f) => typeof f[lb] === 'number')
          .filter((f) => (trendOnly ? (f.r20 ?? -1) > 0 && (f.ma20Dev ?? -1) > 0 : true))
          .sort((a, b) => b[lb] - a[lb] || (b.r60 ?? 0) - (a.r60 ?? 0))
        const picked = fs.slice(0, k)
        const weights = {}
        if (picked.length > 0) for (const f of picked) weights[f.code] = 1 / picked.length
        map.set(d, {
          weights,
          cashPct: picked.length === 0 ? 100 : 0,
          marketView: `det top${k} ${lb}${trendOnly ? '+trend' : ''}`,
          reason: picked.map((f) => f.code).join(',')
        })
      }
      decisionsByVariant.set(vid, map)
      console.log(`[${vid}] 确定性规则：${dates.length} 天决策`)
      continue
    }
    const variant = VARIANTS[vid]
    if (!variant) {
      console.warn(`未知变体 ${vid}，跳过`)
      continue
    }
    if (EVAL_ONLY) {
      // 仅评估：从已有缓存重建（缓存按 hash 取不到就直接跳过）
      const map = new Map()
      decisionsByVariant.set(vid, map)
      continue
    }
    const map = new Map()
    let fail = 0
    let first = true
    for (const d of dates) {
      const fsDay = featuresByDate.get(d)
      let userPrompt = buildUserPrompt(
        data,
        h,
        fsDay,
        d,
        marketByDate.get(d),
        newsByDate.get(d),
        INCLUDE_NEWS && !variant.noNews
      )
      let shortlistCodes = null
      if (variant.shortlist) {
        const ranked = fsDay
          .filter((f) => (f.r20 ?? -1) > 0 && (f.ma20Dev ?? -1) > 0)
          .sort((a, b) => b.r20 - a.r20 || (b.r60 ?? 0) - (a.r60 ?? 0))
          .slice(0, 3)
        shortlistCodes = ranked.map((f) => f.code)
        const slText =
          ranked.length === 0
            ? '趋势候选池：空（当前没有基金同时满足近20日收益>0且站上20日均线，按规则应 100% 现金）。'
            : '趋势候选池（按20日动量降序，只允许在这些代码中配置）：\n' +
              ranked
                .map(
                  (f, i) =>
                    `${i + 1}. ${f.code} ${f.name}｜近5日 ${fmt(f.r5)}% 近20日 ${fmt(f.r20)}% 近60日 ${fmt(f.r60)}%｜相对20日线 ${fmt(f.ma20Dev)}%｜波动 ${fmt(f.vol20)}%`
                )
                .join('\n')
        userPrompt = `${slText}\n\n${userPrompt}`
      }
      const system = variant.system
      const res = await chat(system, variant.userPrefix + userPrompt + '\n\n' + variant.userSuffix)
      let parsed = res.error ? null : parsePortfolio(res.raw, data.codes)
      if (!parsed && !res.error) {
        // 解析失败重试一次（把格式约束再说一遍）
        const retry = await chat(
          system,
          variant.userPrefix +
            userPrompt +
            '\n\n' +
            variant.userSuffix +
            '\n注意：只输出一个合法 JSON 对象。'
        )
        parsed = retry.error ? null : parsePortfolio(retry.raw, data.codes)
      }
      if (parsed && shortlistCodes) {
        // 交互约束：只接受候选池内的代码；池外权重忽略（转现金）
        const allowed = new Set(shortlistCodes)
        const kept = {}
        for (const [code, w] of Object.entries(parsed.weights ?? {})) {
          if (allowed.has(code)) kept[code] = w
        }
        parsed.weights = kept
      }
      if (!parsed) {
        fail++
        if (first)
          console.warn(
            `  [${vid}] ${d} 首次调用失败：${res.error ?? '解析失败'} ${(res.raw || '').slice(0, 120)}`
          )
        // 失败日保持空仓位（全部现金）；保持公平但记录
        map.set(d, { weights: {}, cashPct: 100, failed: true })
      } else {
        map.set(d, parsed)
      }
      first = false
    }
    decisionsByVariant.set(vid, map)
    console.log(`[${vid}] ${variant.name}：${dates.length} 天决策完成，失败 ${fail} 天`)
  }

  // 输出：确定性基线
  console.log('\n========== 基准（同窗口、T+1 收盘成交） ==========')
  const bh = benchmarkBuyHold(data, h, dates, true)
  console.log(`等权买入持有 ${bh.buyDate}→${bh.endDate}: 收益 ${bh.ret}% / 最大回撤 ${bh.maxDD}%`)
  // 现金 0%
  console.log('全现金: 收益 0.00% / 最大回撤 0%')

  // 逐个变体评估：重仓频率 × 确定性闸门网格（从同一份每日决策派生，不再调 LLM）
  const results = []
  const evalOne = (label, decisions, opts = {}) => {
    const r = simulate(data, h, dates, decisions, opts)
    results.push({ label, ...opts, ...r, curve: undefined })
    return r
  }
  const rebalanceDecisions = (map, step, offset = 0) => {
    const m = new Map()
    dates.forEach((d, i) => {
      if (i % step === offset && map.has(d)) m.set(d, map.get(d))
    })
    return m
  }
  const gateTrend = (map, capPct = null) => {
    const m = new Map()
    for (const [d, dec] of map) {
      const fs = featuresByDate.get(d)
      const byCode = new Map(fs.map((f) => [f.code, f]))
      const next = { ...dec, weights: {} }
      for (const [code, w] of Object.entries(dec.weights ?? {})) {
        const f = byCode.get(code)
        if (!f) continue
        // 确定性趋势闸门：20日收益>0 且 站上20日线 才允许配置
        if ((f.r20 ?? -1) <= 0 || (f.ma20Dev ?? -1) <= 0) continue
        next.weights[code] = w
      }
      if (capPct !== null) {
        for (const c of Object.keys(next.weights))
          next.weights[c] = Math.min(next.weights[c], capPct / 100)
      }
      const sum = Object.values(next.weights).reduce((a, b) => a + b, 0)
      if (sum > 1) for (const c of Object.keys(next.weights)) next.weights[c] /= sum
      m.set(d, next)
    }
    return m
  }
  const gateRegime = (map, mode) => {
    const m = new Map()
    for (const [d, dec] of map) {
      const mk = marketByDate.get(d)
      const bench = mk?.bench
      const benchWeak = !!bench && bench.ma20Dev < 0 && bench.r20 < 0
      const benchBad = !!bench && bench.r20 < -5 && bench.ma20Dev < 0
      const breadthWeak = mk.aboveMA <= 3 || mk.up20 <= 3
      const extreme = (benchBad && mk.aboveMA <= 1) || (mk.aboveMA <= 1 && mk.up20 <= 1)
      let cap = 1
      if (mode === 'bench' || mode === 'both') {
        if (benchWeak) cap = Math.min(cap, 0.5)
      }
      if (mode === 'breadth' || mode === 'both') {
        if (breadthWeak) cap = Math.min(cap, 0.5)
      }
      if (extreme) cap = Math.min(cap, 0.2)
      const weights = { ...(dec.weights ?? {}) }
      const sum = Object.values(weights).reduce((a, b) => a + b, 0)
      if (sum > cap) for (const c of Object.keys(weights)) weights[c] *= cap / sum
      m.set(d, { ...dec, weights })
    }
    return m
  }
  const gateFns = {
    none: (m) => m,
    trend: (m) => gateTrend(m, null),
    trendCap30: (m) => gateTrend(m, 30),
    regimeBench: (m) => gateRegime(m, 'bench'),
    regimeBreadth: (m) => gateRegime(m, 'breadth'),
    regimeBoth: (m) => gateRegime(m, 'both'),
    trendRegime: (m) => gateRegime(gateTrend(m, null), 'both'),
    trendRegimeCap30: (m) => gateRegime(gateTrend(m, 30), 'both')
  }
  for (const vid of VARIANT_IDS) {
    const map = decisionsByVariant.get(vid)
    if (!map || map.size === 0) continue
    const name = `${vid} ${VARIANTS[vid]?.name ?? ''}`
    console.log(`\n[${name}]`)
    const combos = []
    for (const [gate, gateFn] of Object.entries(gateFns)) {
      const base = gateFn(map)
      for (const step of [1, 3, 5, 10, 20]) {
        for (let offset = 0; offset < step; offset++) {
          const decMap = step === 1 ? base : rebalanceDecisions(base, step, offset)
          const r = evalOne(`${name}|gate=${gate}|step=${step}|off=${offset}`, decMap)
          combos.push({
            gate,
            step,
            offset,
            totalRet: r.totalRet,
            maxDD: r.maxDD,
            sharpe: r.sharpe,
            fees: r.fees,
            turnoverPct: r.turnoverPct,
            trades: r.trades
          })
        }
      }
    }
    const find = (gate, step, offset) =>
      combos.find((c) => c.gate === gate && c.step === step && c.offset === offset)
    const show = (r) =>
      `收益 ${r.totalRet.toFixed(2)}% | 最大回撤 ${r.maxDD}% | 夏普 ${r.sharpe} | 费用 ${r.fees.toFixed(0)}元 | 换手 ${r.turnoverPct}% | 交易 ${r.trades}`
    const weekAvg = (gate) => {
      const arr = [0, 1, 2, 3, 4].map((off) => find(gate, 5, off))
      const avg = (k) => arr.reduce((a, x) => a + x[k], 0) / arr.length
      return `5日均值 收益 ${avg('totalRet').toFixed(2)}%（${arr.map((x) => x.totalRet.toFixed(2)).join('/')}）| 回撤均值 ${avg('maxDD').toFixed(2)}% | 换手均值 ${avg('turnoverPct').toFixed(0)}%`
    }
    console.log('  每日 none              :', show(find('none', 1, 0)))
    console.log('  每日 trend             :', show(find('trend', 1, 0)))
    console.log('  每日 trendRegime       :', show(find('trendRegime', 1, 0)))
    console.log('  每日 regimeBoth        :', show(find('regimeBoth', 1, 0)))
    console.log(
      '  每日 minHold7         :',
      show(evalOne(`${name}|minHold7`, map, { minHoldDays: 7 }))
    )
    console.log(
      '  每周(5)+minHold7      :',
      show(evalOne(`${name}|w5minHold7`, rebalanceDecisions(map, 5, 0), { minHoldDays: 7 }))
    )
    const avgStep = (gate, step) => {
      const arr = []
      for (let off = 0; off < step; off++) {
        const c = find(gate, step, off)
        if (c) arr.push(c)
      }
      const avg = (k) => arr.reduce((a, x) => a + x[k], 0) / arr.length
      return `均值 收益 ${avg('totalRet').toFixed(2)}%（${arr.map((x) => x.totalRet.toFixed(2)).join('/')}）| 回撤 ${avg('maxDD').toFixed(2)}% | 费用 ${avg('fees').toFixed(0)} | 换手 ${avg('turnoverPct').toFixed(0)}%`
    }
    console.log('  每周(5) none           :', weekAvg('none'))
    console.log('  每周(5) trend          :', weekAvg('trend'))
    console.log('  每周(5) trendRegime    :', weekAvg('trendRegime'))
    console.log('  双周(10) none          :', avgStep('none', 10))
    console.log('  双周(10) trend         :', avgStep('trend', 10))
    console.log('  月频(20) none          :', avgStep('none', 20))
    console.log('  月频(20) trend         :', avgStep('trend', 20))
    const top = [...combos].sort((a, b) => b.totalRet - a.totalRet).slice(0, 5)
    console.log('  Top5（谨慎参考，勿只看最优）:')
    for (const c of top) {
      console.log(
        `    ${c.gate} step${c.step} off${c.offset}: 收益 ${c.totalRet}% 回撤 ${c.maxDD}% 夏普 ${c.sharpe} 费用 ${c.fees.toFixed(0)} 换手 ${c.turnoverPct}%`
      )
    }
  }

  // 如果提供 --prompt-file，可额外跑一个自定义 system prompt（用于迭代）
  const promptFile = argOf('--prompt-file')
  if (promptFile && !EVAL_ONLY) {
    const system = readFileSync(promptFile, 'utf8')
    const map = new Map()
    let fail = 0
    for (const d of dates) {
      const userPrompt = buildUserPrompt(
        data,
        h,
        featuresByDate.get(d),
        d,
        marketByDate.get(d),
        newsByDate.get(d),
        INCLUDE_NEWS
      )
      const res = await chat(system, userPrompt + '\n\n' + OUTPUT_SPEC)
      const parsed = res.error ? null : parsePortfolio(res.raw, data.codes)
      if (!parsed) fail++
      map.set(d, parsed ?? { weights: {}, cashPct: 100, failed: true })
    }
    const label = `自定义 ${promptFile}`
    const r = simulate(data, h, dates, map, {})
    console.log(
      `\n[${label}] 失败 ${fail} 天：收益 ${r.totalRet}% | 最大回撤 ${r.maxDD}% | 夏普 ${r.sharpe} | 换手 ${r.turnoverPct}%`
    )
  }

  // 保存明细
  const out = {
    generatedAt: new Date().toISOString(),
    start: START,
    end: END,
    model: CONFIG.llm.model,
    includeNews: INCLUDE_NEWS,
    usage,
    benchmark: bh,
    results: results.map(({ curve, ...rest }) => rest),
    features: Object.fromEntries(
      [...featuresByDate.entries()].map(([d, fs]) => [
        d,
        Object.fromEntries(
          fs.map((f) => [
            f.code,
            {
              name: f.name,
              r1: f.r1,
              r5: f.r5,
              r10: f.r10,
              r20: f.r20,
              r60: f.r60,
              vol20: f.vol20,
              maxDD60: f.maxDD60,
              ma20Dev: f.ma20Dev,
              ma60Dev: f.ma60Dev,
              pePctl: f.pePctl,
              pbPctl: f.pbPctl
            }
          ])
        )
      ])
    ),
    decisions: Object.fromEntries(
      [...decisionsByVariant.entries()].map(([vid, map]) => [
        vid,
        Object.fromEntries(
          [...map.entries()].map(([d, dec]) => [
            d,
            {
              cashPct: +Number(dec.cashPct ?? 0).toFixed(1),
              weights: Object.fromEntries(
                Object.entries(dec.weights ?? {}).map(([c, w]) => [c, +((w || 0) * 100).toFixed(1)])
              ),
              failed: !!dec.failed,
              marketView: dec.marketView,
              reason: dec.reason
            }
          ])
        )
      ])
    )
  }
  const resultPath = join(TMP, `result-${TAG}.json`)
  writeFileSync(resultPath, JSON.stringify(out, null, 2))
  console.log(
    `\nLLM 用量：实际调用 ${usage.calls} 次，缓存命中 ${usage.hits} 次，失败 ${usage.errors} 次；token in=${usage.prompt} out=${usage.completion}`
  )
  console.log(`结果已写入 ${resultPath.replace(root + '/', '')}`)
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(async () => {
    await fundPool.end().catch(() => {})
    await newsPool.end().catch(() => {})
  })
