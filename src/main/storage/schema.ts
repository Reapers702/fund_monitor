// 数据库 DDL（与计划书 §6 一致）。全部幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS。
// 启动时由 storage/db.ts ensureSchema() 在单事务内执行。
// 多用户（M9）：app_user / user_fund 用户与自选；fund_trade / ds_advice / fund_profile 带 user_id；
// 基金数据（fund_basic 基本信息、净值/估值/重仓股/行情）全局共享，多用户收藏同一基金不重复抓取。
export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS fund_basic (
      fund_code   VARCHAR(8)  PRIMARY KEY,
      fund_name   TEXT        NOT NULL,
      fund_full_name TEXT,
      manager     TEXT,
      keeper      TEXT,
      found_date  DATE,
      is_active   INT         NOT NULL DEFAULT 1,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS fund_nav_daily (
      id          BIGSERIAL PRIMARY KEY,
      fund_code   VARCHAR(8)  NOT NULL,
      trade_date  DATE        NOT NULL,
      dwjz        NUMERIC(10,4),
      ljjz        NUMERIC(10,4),
      jzzzl       NUMERIC(8,4),
      sgzt        VARCHAR(16),
      shzt        VARCHAR(16),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_nav UNIQUE (fund_code, trade_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nav ON fund_nav_daily (fund_code, trade_date DESC)`,

  `CREATE TABLE IF NOT EXISTS fund_estimate (
      id         BIGSERIAL PRIMARY KEY,
      fund_code  VARCHAR(8)  NOT NULL,
      est_time   TIMESTAMPTZ NOT NULL,
      est_nav    NUMERIC(10,4),
      est_pct    NUMERIC(8,4),
      source     VARCHAR(24),
      CONSTRAINT uq_est UNIQUE (fund_code, est_time)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_est ON fund_estimate (fund_code, est_time DESC)`,

  `CREATE TABLE IF NOT EXISTS fund_estimate_diff (
      fund_code   VARCHAR(8)  NOT NULL,
      trade_date  DATE        NOT NULL,
      source      VARCHAR(24),
      est_pct     NUMERIC(8,4),
      nav_pct     NUMERIC(8,4),
      diff_pct    NUMERIC(8,4),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT pk_est_diff PRIMARY KEY (fund_code, trade_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_est_diff ON fund_estimate_diff (fund_code, trade_date DESC)`,

  `CREATE TABLE IF NOT EXISTS fund_holdings (
      id           BIGSERIAL PRIMARY KEY,
      fund_code    VARCHAR(8) NOT NULL,
      report_date  DATE       NOT NULL,
      rank         INT        NOT NULL,
      stock_code   VARCHAR(16),
      stock_name   TEXT,
      weight       NUMERIC(8,4),
      CONSTRAINT uq_hold UNIQUE (fund_code, report_date, rank)
  )`,

  // 通用"抓取标记"：记录某个抓取动作上次发生的时间，用于按周期节流低频但需要定期刷新的数据。
  // 为什么要在 fund_holdings 之外单独记：
  //   - 报告期（季末日期）不是抓取时间，不能用来判断"该不该重抓"（报告期可能已过数月）；
  //   - 某些标的解析结果可能为 0 行（如纯债基没有股票持仓表），没有行可以顺带更新时间戳，
  //     若只看 fund_holdings 是否存在就会每轮都重抓、白白增加请求。
  // 键约定：'holdings:<基金代码>'（持仓刷新周期，见 fetcher.holdingsRefreshDays）。
  `CREATE TABLE IF NOT EXISTS crawl_marker (
      marker     TEXT        PRIMARY KEY,
      at         TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS stock_daily (
      id          BIGSERIAL PRIMARY KEY,
      stock_code  VARCHAR(16) NOT NULL,
      trade_date  DATE        NOT NULL,
      close       NUMERIC(10,2),
      open        NUMERIC(10,2),
      high        NUMERIC(10,2),
      low         NUMERIC(10,2),
      pct         NUMERIC(8,4),
      volume      NUMERIC(20,0),
      amount      NUMERIC(24,2),
      -- 行来源：kline=数据源官方日K（收盘后定型，权威）；quote=盘中实时价快照；
      -- NULL=升级前的历史行（来源不可考，视为非官方，遇到官方日K 会校正覆盖）
      source      VARCHAR(8),
      CONSTRAINT uq_stock UNIQUE (stock_code, trade_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_stock ON stock_daily (stock_code, trade_date DESC)`,

  // 说明：新闻表不在本库——raw_news 由另一个 24h 程序维护于 ai_fund 库，本应用只读（见 news/reader.ts）。
  // 历史遗留表 raw_news 若存在可安全 DROP，由 storage/cleanup.ts 或手动清理。

  `CREATE TABLE IF NOT EXISTS ds_advice (
      id            BIGSERIAL PRIMARY KEY,
      fund_code     VARCHAR(8) NOT NULL,
      trade_date    DATE       NOT NULL,
      action        VARCHAR(8) NOT NULL,
      reason        TEXT,
      confidence    NUMERIC(4,2),
      response_raw  JSONB,
      strategy      VARCHAR(16) NOT NULL DEFAULT 'rule',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_advice ON ds_advice (fund_code, trade_date DESC)`,

  `CREATE TABLE IF NOT EXISTS fund_trade (
      id         BIGSERIAL PRIMARY KEY,
      fund_code  VARCHAR(8)  NOT NULL,
      trade_type VARCHAR(4)  NOT NULL,
      shares     NUMERIC(14,2) NOT NULL,
      price      NUMERIC(10,4) NOT NULL,
      fee        NUMERIC(10,4) NOT NULL DEFAULT 0,
      trade_date TIMESTAMPTZ NOT NULL,
      note       TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ftrade ON fund_trade (fund_code, trade_date)`,

  // ---------- 多用户（M9） ----------

  `CREATE TABLE IF NOT EXISTS app_user (
      id         SERIAL PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  // 用户自选基金（is_active 1=启用/0=停用）；fund_basic.is_active 弃用，查询全部走本表
  // target_pct = 该基金的目标占比 %（占「计划投入基金市场」总额）；NULL = 未设目标（仍走择时逻辑）
  `CREATE TABLE IF NOT EXISTS user_fund (
      user_id    INT NOT NULL REFERENCES app_user(id),
      fund_code  VARCHAR(8) NOT NULL,
      is_active  INT NOT NULL DEFAULT 1,
      target_pct NUMERIC(6,2),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, fund_code)
  )`,

  // 费率与资金计划（按用户）：
  //   market_budget = 该用户计划投入基金市场的总金额（元，0 = 未设置）。
  //   有了它才能把"已投入本金/当前市值"与"还剩多少闲钱"放在同一口径下，
  //   供 UI 展示并写进 AI prompt（见 position/position.ts computeCapitalSummary）。
  `CREATE TABLE IF NOT EXISTS fund_profile (
      user_id       INT PRIMARY KEY,
      buy_fee_pct   NUMERIC(6,4) NOT NULL DEFAULT 0,
      sell_fee_pct  NUMERIC(6,4) NOT NULL DEFAULT 0,
      market_budget NUMERIC(14,2) NOT NULL DEFAULT 0
  )`,

  // 提醒去重：同一用户同一基金的同类提醒每天只推一次（插入冲突即表示已推过）。
  // fund_code 用 '' 表示"与具体基金无关"的提醒——PG 唯一约束中 NULL 互不相等，故不能留 NULL。
  `CREATE TABLE IF NOT EXISTS alert_log (
      id         BIGSERIAL PRIMARY KEY,
      user_id    INT NOT NULL,
      fund_code  VARCHAR(8) NOT NULL DEFAULT '',
      alert_type VARCHAR(24) NOT NULL,
      trade_date DATE NOT NULL,
      detail     TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_alert_log UNIQUE (user_id, fund_code, alert_type, trade_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_alert_log ON alert_log (trade_date DESC)`,

  // ---------- 指数估值分位（价值因子，M10） ----------
  // 数据源：蛋卷 index_eva 快照（免鉴权），每日落一版。pe/pb 及历史分位（0~1）。
  // eva_type：low/mid/high（低估/适中/高估）。index_code 为数据源自有代码（如 SZ399975）。
  // 用途：基金→跟踪板块指数估值分位，作为"当前贵/便宜"的长周期参考轴（不直接做短周期方向）。
  `CREATE TABLE IF NOT EXISTS index_valuation (
      id             BIGSERIAL PRIMARY KEY,
      index_code     VARCHAR(32)  NOT NULL,
      index_name     TEXT         NOT NULL,
      trade_date     DATE         NOT NULL,
      source         VARCHAR(16)  NOT NULL DEFAULT 'danjuan',
      pe             NUMERIC(10,4),
      pe_percentile  NUMERIC(6,4),
      pb             NUMERIC(10,4),
      pb_percentile  NUMERIC(6,4),
      roe            NUMERIC(8,4),
      pe_over_history NUMERIC(6,4),
      pb_over_history NUMERIC(6,4),
      eva_type       VARCHAR(8),
      created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
      CONSTRAINT uq_index_val UNIQUE (index_code, trade_date, source)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_index_val ON index_valuation (index_code, trade_date DESC)`,

  // AI 组合全局配置建议（未来 2~4 周目标权重；按用户/日期留痕）
  `CREATE TABLE IF NOT EXISTS portfolio_plan (
      id         BIGSERIAL PRIMARY KEY,
      user_id    INT NOT NULL,
      trade_date DATE NOT NULL,
      plan       JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_portfolio_plan ON portfolio_plan (user_id, created_at DESC)`
]

// 单用户 → 多用户迁移（幂等，仅对已有旧库生效；新库直接走 SCHEMA_STATEMENTS 新结构）：
// 历史数据统一归默认用户 "guanxin"（id=1）。
export const MIGRATION_STATEMENTS: string[] = [
  // 用户表：确保 guanxin 存在（新库由 ensureDefaultUser 兜底，此处幂等插入 id=1）
  `INSERT INTO app_user (id, name) VALUES (1, 'guanxin') ON CONFLICT (id) DO NOTHING`,
  // 显式 id 插入不推进 SERIAL 序列，同步 nextval 防止后续新建用户撞主键
  `SELECT setval('app_user_id_seq', (SELECT max(id) FROM app_user))`,

  // 用户自选：把旧 fund_basic.is_active=1 的自选灌入 guanxin
  `INSERT INTO user_fund (user_id, fund_code, is_active)
   SELECT 1, fund_code, is_active FROM fund_basic WHERE is_active = 1
   ON CONFLICT (user_id, fund_code) DO NOTHING`,

  // 持仓 / AI 建议加用户维度，存量归 guanxin
  `ALTER TABLE fund_trade ADD COLUMN IF NOT EXISTS user_id INT`,
  `UPDATE fund_trade SET user_id = 1 WHERE user_id IS NULL`,
  `ALTER TABLE ds_advice ADD COLUMN IF NOT EXISTS user_id INT`,
  `UPDATE ds_advice SET user_id = 1 WHERE user_id IS NULL`,
  // AI 建议附带"建议仓位占组合比例 %"（可选字段：老记录/模型未给出时为 NULL）
  `ALTER TABLE ds_advice ADD COLUMN IF NOT EXISTS suggested_pct NUMERIC(6,2)`,
  // 多策略：建议归属哪个策略（rule=规则主导 / autonomous=自主判断；存量记录归 rule）
  `ALTER TABLE ds_advice ADD COLUMN IF NOT EXISTS strategy VARCHAR(16) NOT NULL DEFAULT 'rule'`,
  `CREATE INDEX IF NOT EXISTS idx_advice_strategy ON ds_advice (fund_code, trade_date DESC, strategy)`,

  // 个股日K 加"行来源"：区分官方日K（kline）与盘中实时价快照（quote）。
  // 存量行留 NULL（来源不可考）→ 补拉官方日K 时会被校正覆盖，历史脏行随之自愈。
  `ALTER TABLE stock_daily ADD COLUMN IF NOT EXISTS source VARCHAR(8)`,
  `CREATE INDEX IF NOT EXISTS idx_stock_source ON stock_daily (stock_code, source, trade_date DESC)`,

  // 费率表重建为按用户（旧结构 id=1 单行 → 新结构 user_id 主键），存量归 guanxin
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_name = 'fund_profile' AND column_name = 'id')
        AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'fund_profile' AND column_name = 'user_id') THEN
       CREATE TABLE fund_profile_v2 (
         user_id       INT PRIMARY KEY,
         buy_fee_pct   NUMERIC(6,4) NOT NULL DEFAULT 0,
         sell_fee_pct  NUMERIC(6,4) NOT NULL DEFAULT 0,
         market_budget NUMERIC(14,2) NOT NULL DEFAULT 0
       );
       INSERT INTO fund_profile_v2 (user_id, buy_fee_pct, sell_fee_pct)
         SELECT 1, buy_fee_pct, sell_fee_pct FROM fund_profile;
       DROP TABLE fund_profile;
       ALTER TABLE fund_profile_v2 RENAME TO fund_profile;
     END IF;
   END $$`,

  // 基金市场计划投入总额（老库补列；0 = 未设置）
  `ALTER TABLE fund_profile ADD COLUMN IF NOT EXISTS market_budget NUMERIC(14,2) NOT NULL DEFAULT 0`,

  // 自选基金的目标占比 %（老库补列；NULL = 未设目标，保持原择时逻辑）
  `ALTER TABLE user_fund ADD COLUMN IF NOT EXISTS target_pct NUMERIC(6,2)`
]
