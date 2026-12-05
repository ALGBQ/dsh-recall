// lib/index.js
// dsh 记忆插件主入口 v2（工具 + 事件型）
// v2 架构：模型只产出 ≤100 字摘要并调用 memory_write，其余全部由代码完成——
//   - 对话原文从 session 事件流捕获（模型零输出成本，v1 需模型重述全文）
//   - turn/end 事件触发落盘（红线4：轮次结束后执行、不阻塞）
//   - 明细→校验→索引→计数→归档原子管线（红线2/3，见 store.js）
// 红线（不可违背）：
// 1 纯本地，不上云
// 2 README 分层 ≤40KB，超限归档并原位留指针
// 3 原子写入：明细→校验→索引→计数，失败回滚
// 4 写入不阻塞，<500ms，轮次结束后执行
// 5 路径不出 memory/，禁 ../，分类名无空格

import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as store from './store.js'

export const name = 'dsh-memory-plugin'

// dsh 基于 cordis：systemPrompt 是受保护服务，插件须声明 inject 才能访问，
// 否则激活报 "cannot get property "systemPrompt" without inject"
// tools 声明在注入回调内单独进行，避免个别 profile 缺 tools 服务时拖垮协议注入
export const inject = ['systemPrompt']

const __dirname = dirname(fileURLToPath(import.meta.url))
const SECTION_NAME = 'dsh-memory-plugin:protocol'

// 宿主 logger：apply 时记录，供工具执行 / 落盘路径使用（execute 拿不到 ctx）
let hostLogger = null

/** 会话冷启动提醒（仅在索引已存在时注入，无记忆的工作区零开销）。 */
const COLD_START_HINT =
  '[dsh-memory] 记忆索引已就绪。会话开始请先读 memory/README.md（冷启动，只读不写）；' +
  '本轮有实质内容结束时调用一次 memory_write 工具记录（summary ≤100 字，对话原文无需复述）。'

// ---------------------------------------------------------------------------
// 工具注册
// ---------------------------------------------------------------------------

const WRITE_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', description: '分类目录名，如 前端；≤16字符，无空格，可用 / 分层（最多3层）' },
    slug: { type: 'string', description: '小写英文短标识，≤30字符，如 login-refactor' },
    summary: { type: 'string', description: '本轮摘要，≤100 字符；超长会被拒绝，需压缩重写' },
    tags: { type: 'array', items: { type: 'string' }, description: '可选，标签 ≤5 个，如 ["bug","登录"]' },
    transcript_level: {
      type: 'string',
      enum: ['full', 'brief', 'none'],
      description: '可选，对话原文保留程度：full=完整（≤20K）、brief=摘要、none=不记录，默认 full',
    },
    code_changes: {
      type: 'array',
      description: '可选，本轮代码变更',
      items: {
        type: 'object',
        properties: { file: { type: 'string' }, change: { type: 'string' } },
        required: ['file'],
      },
    },
    decisions: {
      type: 'array',
      description: '可选，关键决策',
      items: {
        type: 'object',
        properties: { decision: { type: 'string' }, alternatives: { type: 'string' }, reason: { type: 'string' } },
        required: ['decision'],
      },
    },
    todos: { type: 'array', items: { type: 'string' }, description: '可选，待办事项' },
  },
  required: ['category', 'slug', 'summary'],
}

const writeToolDefinition = {
  name: 'memory_write',
  description:
    '写入一条本轮记忆（索引条目 + 五区块明细）。对话原文由插件自动捕获，不要复述。' +
    '每轮有实质内容结束时调用一次；纯问候/单字确认/重复上轮不必调用。' +
    '写入在轮次结束后由插件落盘，本调用只做校验和排队。',
  parameters: WRITE_TOOL_SCHEMA,
  execute: (args, exec) => {
    try {
      const input = store.normalizeArgs(args) // 非法输入立即反馈，模型可修正重试
      const session = exec?.agent?.session
      const root = session?.header?.cwd || process.cwd()
      enqueueWrite(session?.id ?? 'default', session, root, input)
      return { ok: true, message: `已排队：${input.category}/${input.slug}，本轮结束后落盘` }
    } catch (err) {
      if (err instanceof store.MemoryInputError) return { ok: false, error: err.message }
      return { ok: false, error: `写入排队失败：${err?.message ?? err}` }
    }
  },
}

const rebuildToolDefinition = {
  name: 'memory_rebuild',
  description:
    '扫描 memory/ 全部明细并重建 memory/README.md 索引。' +
    '用于：清空记忆库后重建、索引与明细不一致、挪动分类后刷新、条目丢失修复。',
  parameters: { type: 'object', properties: {} },
  execute: (_args, exec) => {
    try {
      const session = exec?.agent?.session
      const root = session?.header?.cwd || process.cwd()
      const summary = store.rebuild(root)
      const noMetaNote = summary.noMeta.length > 0 ? `；${summary.noMeta.length} 条手写明细缺元数据，已按 incomplete 收录` : ''
      return { ok: true, message: `索引已重建：活跃 ${summary.active} 条 · 已归档 ${summary.archived} 条${noMetaNote}` }
    } catch (err) {
      return { ok: false, error: `重建失败：${err?.message ?? err}` }
    }
  },
}

function registerMemoryTools(scope) {
  const host = scope?.root ?? scope
  const tools = typeof host?.tools?.register === 'function' ? host.tools : scope?.tools
  if (typeof tools?.register !== 'function') {
    scope?.logger?.warn?.('[dsh-memory-plugin] tools 服务接口不符（缺少 register），写入工具未注册')
    return
  }
  tools.register(writeToolDefinition)
  tools.register(rebuildToolDefinition)
  scope?.logger?.info?.('[dsh-memory-plugin] tools registered: memory_write, memory_rebuild')
}

// ---------------------------------------------------------------------------
// 写入队列：工具调用只排队，turn/end 落盘（红线4）
// ---------------------------------------------------------------------------

const pendingWrites = new Map() // sessionId -> { session, root, items: [] }
const writeChain = { tail: Promise.resolve() } // 串行化，避免并发写交叉（R2）
const fallbackTimers = new Map()
const FALLBACK_FLUSH_MS = 8000 // turn/end 事件缺失时的兜底落盘

function enqueueWrite(sessionId, session, root, input) {
  let entry = pendingWrites.get(sessionId)
  if (!entry) {
    entry = { session, root, items: [] }
    pendingWrites.set(sessionId, entry)
  }
  entry.items.push(input)
  scheduleFallback(sessionId, entry)
}

function scheduleFallback(sessionId, entry) {
  if (fallbackTimers.has(sessionId)) return
  const timer = setTimeout(() => {
    fallbackTimers.delete(sessionId)
    drainSession(sessionId, null).catch(() => {})
  }, FALLBACK_FLUSH_MS)
  timer.unref?.()
  fallbackTimers.set(sessionId, timer)
}

/** 落盘一个会话的所有排队写入。幂等：队列空则无事发生。 */
function drainSession(sessionId, turn) {
  const entry = pendingWrites.get(sessionId)
  if (!entry || entry.items.length === 0) return Promise.resolve()
  pendingWrites.delete(sessionId)
  const { session, root, items } = entry
  // 回写 tail 形成串行链；整体兜底 catch 防止链断裂
  writeChain.tail = writeChain.tail.then(async () => {
    for (const input of items) {
      try {
        // input 已由 normalizeArgs 规范化：字段名是 transcriptLevel，不是 transcript_level
        const level = input.transcriptLevel || 'full'
        const turnInfo = { sessionId, turn: turn ?? null, ...transcriptInfo(session, turn, level) }
        const result = store.writeEntry(root, input, turnInfo)
        hostLogger?.info?.(`[dsh-memory-plugin] 已写入 #${String(result.seq).padStart(4, '0')} ${result.address}${result.archived ? '（触发归档）' : ''}`)
      } catch (err) {
        // 失败不阻塞对话，日志告警（红线3/4）
        hostLogger?.warn?.(`[dsh-memory-plugin] 写入失败（已回滚）：${err?.message ?? err}`)
      }
    }
  }).catch((err) => {
    hostLogger?.warn?.(`[dsh-memory-plugin] 队列处理异常：${err?.message ?? err}`)
  })
  return writeChain.tail
}

function transcriptInfo(session, turn, level = 'full') {
  const rendered = store.renderTranscript(session, turn, { level })
  if (!rendered) return { transcript: null, startedAt: undefined, endedAt: undefined }
  return { transcript: rendered.text, startedAt: rendered.startedAt, endedAt: rendered.endedAt }
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export async function apply(ctx) {
  ctx.logger?.info?.('[dsh-memory-plugin] loading')
  hostLogger = ctx.logger

  // 读取协议全文，注入系统提示词
  const protocolPath = join(__dirname, '..', 'protocol', 'memory-protocol.md')
  const protocol = await readFile(protocolPath, 'utf8')

  // 与 dsh-context 同款注入方式：ctx.inject 解锁服务访问，
  // systemPrompt 提供 section()/getSectionOrder()，按锚点定位插入协议
  ctx.inject(['systemPrompt'], (scope) => {
    try {
      const sp = scope.systemPrompt
      if (sp == null || typeof sp.section !== 'function' || typeof sp.getSectionOrder !== 'function') {
        scope.logger?.warn?.('[dsh-memory-plugin] systemPrompt 服务接口不符（缺少 section/getSectionOrder），协议未注入，请检查 dsh 版本')
        return
      }
      sp.section({
        name: SECTION_NAME,
        order: sp.getSectionOrder('HARNESS_IDENTITY') - 1000,
        text: protocol,
        interpolate: false,
      })
      scope.logger?.info?.('[dsh-memory-plugin] protocol injected')
    } catch (err) {
      scope.logger?.warn?.(`[dsh-memory-plugin] 协议注入失败：${err?.message ?? err}`)
    }
  })

  // 写入工具（tools 服务缺失时仅告警，不影响协议注入）
  ctx.inject(['tools'], (scope) => {
    try {
      registerMemoryTools(scope)
    } catch (err) {
      scope.logger?.warn?.(`[dsh-memory-plugin] 工具注册失败：${err?.message ?? err}`)
    }
  })

  // 轮次结束 → 落盘（升级1：事件钩子）
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return
      try {
        drainSession(String(session?.id ?? 'default'), event?.data?.turn).catch((err) =>
          ctx.logger?.warn?.(`[dsh-memory-plugin] 落盘失败：${err?.message ?? err}`),
        )
      } catch (err) {
        ctx.logger?.warn?.(`[dsh-memory-plugin] turn/end 处理失败：${err?.message ?? err}`)
      }
    })

    // 会话销毁 → 冲刷未落盘的排队写入
    ctx.on('session/disposed', (session) => {
      try {
        drainSession(String(session?.id ?? 'default'), null).catch(() => {})
      } catch { /* 销毁路径尽力而为 */ }
    })

    // 每会话第 1 步前注入冷启动提醒（索引不存在则零开销，R1 缓解）
    ctx.on(
      'agent/pre-step',
      async ({ agent, step, signal }, next) => {
        const decision = await next()
        if (step !== 1) return decision
        if (!decision || decision.kind === 'reject' || signal?.aborted) return decision
        const root = agent?.session?.header?.cwd || process.cwd()
        if (!existsSync(join(root, 'memory', 'README.md'))) return decision
        return { ...decision, messages: [...decision.messages, coldStartMessage()] }
      },
      { prepend: true },
    )
  } else {
    ctx.logger?.warn?.('[dsh-memory-plugin] ctx.on 不可用，轮次落盘退化为 8s 兜底定时器')
  }

  ctx.logger?.info?.('[dsh-memory-plugin] loaded')
}

/** 用户消息形状参照 memsearch 兜底实现（dsh-llm 不可用时宿主仍接受）。 */
function coldStartMessage() {
  return Object.freeze({
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: COLD_START_HINT }],
    source: {
      kind: `plugin:${name}`,
      form: 'snapshot',
      sections: [{ name, text: COLD_START_HINT }],
    },
  })
}

// 兼容以 apply 函数为插件主体的加载方式
apply.inject = ['systemPrompt']
