// DeepSeek 客户端（OpenAI 兼容，计划书 §7.5：Key 未配置跳过；M6 建议）
// 用 Node 原生 https 而非全局 fetch：Electron 主进程 fetch 走代理栈，对部分域名连接不稳
import { loadConfig } from '../config'
import { logInfo } from '../logger'
import { request as httpsRequest } from 'https'
import { request as httpRequest } from 'http'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatOptions {
  temperature?: number
  maxTokens?: number
}

/** 是否已配置 API Key（未配置则 AI 相关功能自动跳过） */
export function hasDeepseekKey(): boolean {
  return Boolean(loadConfig().deepseek.apiKey)
}

export class DeepseekError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'DeepseekError'
  }
}

/** 原生 http/https POST（与 httpClient 同栈，避开 Electron 代理网络）；按 baseUrl 协议选择，兼容本地 http 网关 */
function rawPost(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const isHttps = u.protocol !== 'http:'
    const lib = isHttps ? httpsRequest : httpRequest
    const req = lib(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时 ${timeoutMs}ms`)))
    req.on('error', (e) => reject(e))
    req.write(body)
    req.end()
  })
}

/** 单轮对话补全，返回文本（baseUrl 以 https://api.deepseek.com 为例，自动补 /chat/completions） */
export async function chatComplete(
  messages: ChatMessage[],
  opts: ChatOptions = {}
): Promise<string> {
  const cfg = loadConfig()
  if (!cfg.deepseek.apiKey) throw new DeepseekError('未配置 DeepSeek API Key')
  const base = cfg.deepseek.baseUrl.replace(/\/+$/, '')
  // 默认 0：本项目全部是决策类调用（买卖建议/回测），需要可复现而非多样性。
  // 实测 0.3 下同一份数据重复调用会给出不同建议（见 scripts/ab-prompt-compare.mjs）。
  const temperature = opts.temperature ?? 0
  const maxTokens = opts.maxTokens ?? 1200
  // 关闭思考链：DeepSeek 官方 API 用 thinking.type，第三方中转（如硅基流动）用 enable_thinking。
  // 官方 API 默认 thinking=enabled，思维链与 max_tokens 共用额度，长 prompt 下 reasoning 吃满会导致
  // content 为空（finish_reason=length）；且思考模式下 temperature 不生效。两个开关同时发：
  // 官方会忽略未知的 enable_thinking，中转站会忽略未知的 thinking，两边都能落到非思考模式。
  const body = JSON.stringify({
    model: cfg.deepseek.model,
    messages,
    temperature,
    max_tokens: maxTokens,
    thinking: { type: 'disabled' },
    enable_thinking: false
  })

  // 记录发往大模型的完整请求与原始响应全文（含 reasoning_content / finish_reason / usage），
  // 便于排查空响应、解析失败等问题；落盘 userData/logs/app-YYYY-MM-DD.log
  logInfo(
    `[llm] >>> model=${cfg.deepseek.model} max_tokens=${maxTokens} temperature=${temperature}\n` +
      messages.map((m) => `>>> [${m.role}]\n${m.content}`).join('\n')
  )
  const { status, text } = await rawPost(
    `${base}/chat/completions`,
    {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.deepseek.apiKey}`,
      Accept: 'application/json'
    },
    body,
    60000
  )
  logInfo(`[llm] <<< HTTP ${status}\n${text}`)
  if (status < 200 || status >= 300) {
    // 附带响应体细节（如中转站 SERVICE_BUSY 等业务错误），便于诊断
    const detail = (() => {
      try {
        const j = JSON.parse(text) as { message?: string; code?: string }
        return j.message ? ` (${j.code ?? ''}: ${j.message})` : ''
      } catch {
        return ''
      }
    })()
    throw new DeepseekError(`DeepSeek HTTP ${status}${detail}`, status)
  }
  let d: {
    choices?: {
      message?: { content?: string; reasoning_content?: string }
      finish_reason?: string
    }[]
  }
  try {
    d = JSON.parse(text)
  } catch {
    throw new DeepseekError(
      `DeepSeek 响应不是合法 JSON（HTTP ${status}）：${text.slice(0, 200)}`,
      status
    )
  }
  const choice = d.choices?.[0]
  const content = choice?.message?.content
  if (!content) {
    // 空响应时附带 finish_reason 与响应体片段，便于区分"思考token吃满/中转站空返回/内容过滤"
    const reason = choice?.finish_reason ?? '无choices或空choices'
    const snippet = text.length > 300 ? `${text.slice(0, 300)}…` : text
    throw new DeepseekError(`DeepSeek 空响应（finish_reason=${reason}，响应：${snippet}）`)
  }
  return content.trim()
}
