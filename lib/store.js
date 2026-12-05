// lib/store.js
// 确定性记忆引擎：工作区脚手架 / 原子写入 / 索引维护 / 40KB 归档 / 索引重建
// 纯文件操作，不依赖 dsh 宿主，可独立测试（node --test）。
// 红线对应：
//   红线2 README ≤40KB → enforceArchive()（字节数判定）
//   红线3 原子写入 → writeEntry() 明细→校验→索引→计数，失败回滚
//   红线5 路径不出 memory/ → validateCategory() / 地址只由已校验字段拼装
// 索引位置：memory/README.md（v0.2 起移入 memory/，同时修正 v1「索引在根目录」
// 与红线5 自相矛盾的问题，并避免覆盖项目自身的 README.md）

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
} from 'node:fs'
import { join, dirname, sep } from 'node:path'

export const MEMORY_DIR = 'memory'
export const INDEX_REL = 'memory/README.md'
export const ARCHIVE_DIR = 'memory/archive'
export const DETAIL_TEMPLATE_REL = 'memory/_TEMPLATE.md'

export const REDLINE_MAX_INDEX_BYTES = 40 * 1024
export const RECENT_WINDOW = 30 // 活跃区·近期容纳条数，超出压缩进早期

const FIVE_HEADERS = [
  '## 1. 时间',
  '## 2. 对话原文',
  '## 3. 代码变更',
  '## 4. 决策记录',
  '## 5. 待办',
]

const DETAIL_TEMPLATE_BODY = `# 对话记录 · YYYY-MM-DD HH:mm — <slug>

## 1. 时间
- 开始：YYYY-MM-DD HH:mm
- 结束：YYYY-MM-DD HH:mm

## 2. 对话原文
> 完整保留用户消息与 AI 回复，不删减

## 3. 代码变更
- \`<文件路径>\`：变更摘要（无变更写"无"）

## 4. 决策记录
| 决策 | 备选 | 理由 |
|------|------|------|

## 5. 待办
- [ ] ...
`

const INDEX_SKELETON = `# 记忆索引

> **恢复指引**：最近 [0000]｜活跃 0 条 · 已归档 0 条｜分类：—｜常用标签：—

---

## 归档区（只留指针，AI 默认不读）

*（暂无归档）*

---

## 活跃区 · 近期（近 30 条，完整七字段）

*（暂无）*

---

## 活跃区 · 早期（近 30 条之外，单行压缩）

*（暂无）*
`

/** 输入非法（模型可修正后重试的错误）。 */
export class MemoryInputError extends Error {
  constructor(message) {
    super(message)
    this.name = 'MemoryInputError'
  }
}

// ---------------------------------------------------------------------------
// 输入校验与规整
// ---------------------------------------------------------------------------

/** 分类：≤3 层，每段 ≤16 字符，无空格与路径保留字符，禁 . / ..（红线5）。 */
export function validateCategory(raw) {
  if (typeof raw !== 'string') throw new MemoryInputError('category 必须是字符串')
  const cat = raw.trim().replace(/\\/g, '/')
  if (!cat) throw new MemoryInputError('category 不能为空')
  const segments = cat.split('/').filter((s) => s.length > 0)
  if (segments.length === 0) throw new MemoryInputError('category 不能为空')
  if (segments.length > 3) throw new MemoryInputError(`category 层级超过 3 层（收到 ${segments.length} 层）`)
  for (const seg of segments) {
    if (seg === '.' || seg === '..') throw new MemoryInputError(`category 含非法段 "${seg}"`)
    if (/\s/.test(seg)) throw new MemoryInputError(`category "${seg}" 含空格（红线5：分类名无空格）`)
    if (/[:*?"<>|]/.test(seg)) throw new MemoryInputError(`category "${seg}" 含非法字符`)
    if (seg.length > 16) throw new MemoryInputError(`category "${seg}" 超过 16 字符（收到 ${seg.length}）`)
  }
  return segments.join('/')
}

/** slug：小写字母/数字/短横线，≤30 字符。 */
export function validateSlug(raw) {
  if (typeof raw !== 'string') throw new MemoryInputError('slug 必须是字符串')
  const slug = raw.trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(slug)) {
    throw new MemoryInputError(`slug "${raw}" 非法：需为小写字母/数字/短横线且 ≤30 字符，如 login-refactor`)
  }
  return slug
}

/** 摘要：≤100 字符（按字符计），超长报错让模型压缩重写，禁截断（E1）。 */
export function validateSummary(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new MemoryInputError('summary 不能为空')
  const summary = raw.trim()
  if (summary.length > 100) {
    throw new MemoryInputError(`summary 超长（${summary.length} 字符 > 100），请压缩重写后重试，不要截断`)
  }
  return summary.replaceAll('-->', '—>') // 防破坏 meta 注释
}

/** 标签：≤5 个，去 # 号与空白；非法项丢弃。 */
export function normalizeTags(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const tag = item.trim().replace(/^#/, '').replace(/\s+/g, '-')
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= 5) break
  }
  return out
}

/** 代码变更：字符串或 {file, change} 均可。 */
export function normalizeCodeChanges(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw.slice(0, 20)) {
    if (typeof item === 'string' && item.trim()) out.push({ file: item.trim(), change: '变更' })
    else if (item && typeof item === 'object' && typeof item.file === 'string' && item.file.trim()) {
      out.push({ file: item.file.trim(), change: typeof item.change === 'string' ? item.change.trim() : '变更' })
    }
  }
  return out
}

/** 决策：字符串或 {decision, alternatives, reason} 均可。 */
export function normalizeDecisions(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw.slice(0, 20)) {
    if (typeof item === 'string' && item.trim()) out.push({ decision: item.trim(), alternatives: '', reason: '' })
    else if (item && typeof item === 'object') {
      const decision = typeof item.decision === 'string' ? item.decision.trim() : ''
      if (!decision) continue
      out.push({
        decision,
        alternatives: String(item.alternatives ?? item.alternatives_ ?? item.alternative ?? '').trim(),
        reason: String(item.reason ?? '').trim(),
      })
    }
  }
  return out
}

/** 待办：字符串数组。 */
export function normalizeTodos(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((t) => typeof t === 'string' && t.trim())
    .map((t) => t.trim().replace(/^[-*]\s*/, '').replace(/^\[[ xX]?\]\s*/, ''))
    .slice(0, 20)
}

/** 一次性校验并规整工具入参，返回结构化字段（code_changes/codeChanges 两种键名均可）。 */
export function normalizeArgs(args) {
  if (!args || typeof args !== 'object') throw new MemoryInputError('缺少写入参数')
  return {
    category: validateCategory(args.category),
    slug: validateSlug(args.slug),
    summary: validateSummary(args.summary),
    tags: normalizeTags(args.tags),
    codeChanges: normalizeCodeChanges(args.code_changes ?? args.codeChanges),
    decisions: normalizeDecisions(args.decisions),
    todos: normalizeTodos(args.todos),
    transcriptLevel: validateTranscriptLevel(args.transcript_level ?? args.transcriptLevel),
  }
}

function validateTranscriptLevel(level) {
  if (level === undefined || level === null) return 'full'
  if (!TRANSCRIPT_LEVELS.includes(level)) throw new MemoryInputError(`transcript_level 必须是 ${TRANSCRIPT_LEVELS.join('/')} 之一`)
  return level
}

// ---------------------------------------------------------------------------
// 时间与文件名
// ---------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0')

/** 本地时区 YYYY-MM-DD HH:mm（协议数据契约）。 */
export function formatStamp(date) {
  const d = date instanceof Date && !Number.isNaN(date) ? date : new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

const fileStamp = (date) => formatStamp(date).replace(' ', '_').replace(/:/g, '')

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value) ? new Date() : value
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value > 1e12 ? value : value * 1000)
    return Number.isNaN(d) ? new Date() : d
  }
  if (typeof value === 'string') {
    const d = new Date(value)
    if (!Number.isNaN(d)) return d
  }
  return new Date()
}

function quarterOf(date) {
  return `${date.getFullYear()}Q${Math.floor(date.getMonth() / 3) + 1}`
}

// ---------------------------------------------------------------------------
// 工作区脚手架（修复缺口1：模板由代码落盘，不再依赖 AI 自建）
// ---------------------------------------------------------------------------

/** 确保 memory/ 骨架存在；模板缺失则由内置常量生成。幂等。 */
export function ensureWorkspace(root) {
  const memoryDir = join(root, MEMORY_DIR)
  mkdirSync(memoryDir, { recursive: true })
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  const detailTpl = join(memoryDir, '_TEMPLATE.md')
  if (!existsSync(detailTpl)) writeFileSync(detailTpl, DETAIL_TEMPLATE_BODY, 'utf8')
  const indexFile = join(memoryDir, 'README.md')
  if (!existsSync(indexFile)) writeFileSync(indexFile, INDEX_SKELETON, 'utf8')
}

// ---------------------------------------------------------------------------
// 索引解析与序列化（R6：容错解析，无法解析的行原样保留）
// ---------------------------------------------------------------------------

const RE_NEAR_HEAD = /^## \[(\d{4})\]/
const RE_EARLY_HEAD = /^- \[(\d{4})\] /
const RE_POINTER_HEAD = /^### \[(\d{4})[~～-](\d{4})\]\s*(.*)$/
const RE_COUNT = /\*\*条目数\*\*：\s*(\d+)/
const isPlaceholder = (line) => /^\*（暂无/.test(line.trim())
const isSeparator = (line) => /^-{3,}\s*$/.test(line.trim()) // 区块分隔线由序列化重建，不算外来内容

/**
 * 解析索引。返回 { titleLines, guideLine, archive{foreign,pointers}, near{foreign,entries},
 * early{foreign,entries}, rest }；entries 各自保留原始行。
 */
export function parseIndex(text) {
  const lines = text.split(/\r?\n/)
  const idxGuide = lines.findIndex((l) => l.startsWith('> **恢复指引**'))
  const idxArchive = lines.findIndex((l) => /^## 归档区/.test(l))
  const idxNear = lines.findIndex((l) => /^## 活跃区 · 近期/.test(l))
  const idxEarly = lines.findIndex((l) => /^## 活跃区 · 早期/.test(l))
  if (idxGuide < 0 || idxArchive < 0 || idxNear < 0 || idxEarly < 0) return null // 结构被破坏 → 调 rebuild 重建

  const slice = (from, to) => lines.slice(from + 1, to < 0 ? lines.length : to)

  // 近期：## [NNNN] 块（保留原始行 + 解析结构化字段，供计数/降级/归档使用）
  const nearForeign = []
  const nearEntries = []
  let current = null
  for (const line of slice(idxNear, idxEarly)) {
    const m = line.match(RE_NEAR_HEAD)
    if (m) {
      if (current) nearEntries.push(current)
      current = { seq: Number(m[1]), lines: [line] }
    } else if (current) {
      current.lines.push(line)
    } else if (line.trim() && !isPlaceholder(line) && !isSeparator(line)) {
      nearForeign.push(line)
    }
  }
  if (current) nearEntries.push(current)
  for (const e of nearEntries) Object.assign(e, entryFromNearBlock(e.seq, e.lines))

  // 早期：- [NNNN] 单行
  const earlyForeign = []
  const earlyEntries = []
  for (const line of slice(idxEarly, -1)) {
    const m = line.match(RE_EARLY_HEAD)
    if (m) earlyEntries.push({ seq: Number(m[1]), line, ...parseEarlyLine(line) })
    else if (line.trim() && !isPlaceholder(line) && !isSeparator(line)) earlyForeign.push(line)
  }

  // 归档区：### [NNNN~MMMM] 指针块
  const archiveForeign = []
  const pointers = []
  let ptr = null
  for (const line of slice(idxArchive, idxNear)) {
    const m = line.match(RE_POINTER_HEAD)
    if (m) {
      if (ptr) pointers.push(ptr)
      ptr = { from: Number(m[1]), to: Number(m[2]), lines: [line], count: 0, file: '', range: (m[3] ?? '').trim() || '—' }
    } else if (ptr) {
      ptr.lines.push(line)
      const c = line.match(RE_COUNT)
      if (c) ptr.count = Number(c[1])
      const a = line.match(/\[([^\]]+)\]\(([^)]+)\)/)
      if (a && !ptr.file) ptr.file = a[2]
    } else if (line.trim() && !isPlaceholder(line) && !isSeparator(line)) {
      archiveForeign.push(line)
    }
  }
  if (ptr) pointers.push(ptr)

  return {
    title: lines.slice(0, idxGuide).filter((l) => l.trim() && l.trim() !== '---').join('\n') || '# 记忆索引',
    guideLine: lines[idxGuide],
    archive: { foreign: archiveForeign, pointers },
    near: { foreign: nearForeign, entries: nearEntries },
    early: { foreign: earlyForeign, entries: earlyEntries },
  }
}

const pad4 = (n) => String(n).padStart(4, '0')

/** 由结构化字段渲染近期完整块（七字段）。 */
export function renderNearBlock(e) {
  return [
    `## [${pad4(e.seq)}] ${e.time} — ${e.slug}`,
    '',
    `- **分类**：${e.category}`,
    `- **摘要**：${e.summary}`,
    `- **地址**：[${e.address}](${e.address})`,
    `- **标签**：${e.tags.length ? e.tags.map((t) => `#${t}`).join(' ') : '—'}`,
    `- **状态**：${e.status}`,
  ].join('\n')
}

/** 由结构化字段渲染早期单行（≈40 token/条）。 */
export function renderEarlyLine(e) {
  return `- [${pad4(e.seq)}] ${e.time} · ${e.category} · ${e.summary} · [明细](${e.address}) · ${e.status}`
}

const RE_EARLY_FULL = /^- \[(\d{4})\] (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (.+?) · (.+?) · \[[^\]]*\]\(([^)]+)\) · (\w+)\s*$/

/** 早期单行 → 结构化字段（容错：不合式的行只保留原文）。 */
function parseEarlyLine(line) {
  const m = line.match(RE_EARLY_FULL)
  if (!m) return {}
  return { time: m[2], category: m[3], summary: m[4], address: m[5], status: m[6], tags: [] }
}

function renderPointer(p) {
  return [
    `### [${pad4(p.from)}~${pad4(p.to)}] ${p.range}`,
    '',
    `- **地址**：[${p.file}](${p.file})`,
    `- **条目数**：${p.count} ｜ **状态**：archived`,
  ].join('\n')
}

/** 序列化索引（恢复指引三计数在此重算：协议 §4.3）。 */
export function serializeIndex(struct) {
  const allActive = [...struct.early.entries, ...struct.near.entries]
  const seqs = allActive.map((e) => e.seq)
  const maxSeq = Math.max(0, ...seqs, ...struct.archive.pointers.map((p) => p.to))
  const archivedTotal = struct.archive.pointers.reduce((sum, p) => sum + (p.count || 0), 0)
  const categories = [...new Set(allActive.map((e) => e.category).filter(Boolean))]
  const tagFreq = new Map()
  for (const e of allActive) for (const t of e.tags ?? []) tagFreq.set(t, (tagFreq.get(t) ?? 0) + 1)
  const topTags = [...tagFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t]) => `#${t}`)

  const guide = `> **恢复指引**：最近 [${pad4(maxSeq)}]｜活跃 ${allActive.length} 条 · 已归档 ${archivedTotal} 条｜分类：${categories.slice(0, 8).join('、') || '—'}｜常用标签：${topTags.join(' ') || '—'}`

  const out = [struct.title || '# 记忆索引', '', guide, '', '---', '', '## 归档区（只留指针，AI 默认不读）', '']
  if (struct.archive.pointers.length === 0 && struct.archive.foreign.length === 0) out.push('*（暂无归档）*')
  for (const line of struct.archive.foreign) out.push(line)
  for (const p of struct.archive.pointers) out.push(renderPointer(p), '')
  out.push('---', '', '## 活跃区 · 近期（近 30 条，完整七字段）', '')
  if (struct.near.entries.length === 0 && struct.near.foreign.length === 0) out.push('*（暂无）*')
  for (const line of struct.near.foreign) out.push(line)
  for (const e of struct.near.entries) out.push(e.lines?.length ? e.lines.join('\n') : renderNearBlock(e), '')
  out.push('---', '', '## 活跃区 · 早期（近 30 条之外，单行压缩）', '')
  if (struct.early.entries.length === 0 && struct.early.foreign.length === 0) out.push('*（暂无）*')
  for (const line of struct.early.foreign) out.push(line)
  for (const e of struct.early.entries) out.push(e.category ? renderEarlyLine(e) : e.line) // 不合式的行原样保留（R6）
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

function entryFromNearBlock(seq, lines) {
  const pick = (re) => {
    const line = lines.find((l) => re.test(l))
    return line ? line.replace(re, '').trim() : ''
  }
  const title = lines[0] ?? ''
  const tm = title.match(/^## \[\d{4}\] (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) — (.+)$/)
  return {
    seq,
    time: tm ? tm[1] : '',
    slug: tm ? tm[2] : '',
    category: pick(/^- \*\*分类\*\*：/),
    summary: pick(/^- \*\*摘要\*\*：/),
    address: pick(/^- \*\*地址\*\*：\[[^\]]*\]\(/).replace(/\)$/, ''),
    tags: pick(/^- \*\*标签\*\*：/).split(/\s+/).filter((t) => t.startsWith('#')).map((t) => t.slice(1)),
    status: pick(/^- \*\*状态\*\*：/) || 'indexed',
  }
}

const maxSeqOf = (struct) =>
  Math.max(
    0,
    ...struct.near.entries.map((e) => e.seq),
    ...struct.early.entries.map((e) => e.seq),
    ...struct.archive.pointers.map((p) => p.to),
  )

function loadStruct(root) {
  const indexFile = join(root, MEMORY_DIR, 'README.md')
  ensureWorkspace(root)
  const text = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : INDEX_SKELETON
  const struct = parseIndex(text)
  if (struct) return struct
  // 结构损坏 → 从骨架重建（明细文件不受影响，可用 rebuild 找回条目）
  return parseIndex(INDEX_SKELETON)
}

// ---------------------------------------------------------------------------
// 明细文档
// ---------------------------------------------------------------------------

/** meta 注释：机器维护的字段，rebuild 靠它找回索引（E3/E14）。 */
function metaComment({ seq, category, slug, summary, tags, status, time, sessionId, turn }) {
  const payload = { v: 2, seq, cat: category, slug, summary, tags, status, time, sid: sessionId ?? '', turn: turn ?? null }
  return `<!-- dsh-memory:${JSON.stringify(payload).replaceAll('-->', '—>')} -->`
}

export function parseMetaComment(text) {
  const m = text.match(/<!-- dsh-memory:(\{.*?\}) -->/s)
  if (!m) return null
  try {
    const p = JSON.parse(m[1].replaceAll('—>', '-->'))
    return {
      seq: Number(p.seq) || 0,
      category: String(p.cat ?? ''),
      slug: String(p.slug ?? ''),
      summary: String(p.summary ?? ''),
      tags: Array.isArray(p.tags) ? p.tags : [],
      status: String(p.status ?? 'indexed'),
      time: String(p.time ?? ''),
    }
  } catch {
    return null
  }
}

/** 渲染五区块明细全文（标题原文固定，缺一即 incomplete）。 */
export function renderDetail({ category, slug, summary, tags, codeChanges, decisions, todos, startedAt, endedAt, transcript, transcriptLevel = 'full', sessionId, turn, seq, status, address }) {
  const lines = []
  lines.push(metaComment({ seq, category, slug, summary, tags, status, time: formatStamp(startedAt), sessionId, turn }))
  lines.push('', `# 对话记录 · ${formatStamp(startedAt)} — ${slug}`, '')
  lines.push('## 1. 时间', `- 开始：${formatStamp(startedAt)}`, `- 结束：${formatStamp(endedAt)}`, '')
  lines.push('## 2. 对话原文', '')
  if (transcriptLevel === 'none') {
    lines.push('（对话原文：未记录 / transcriptLevel=none）')
  } else if (!transcript || !transcript.trim()) {
    lines.push('（本轮对话原文未能捕获）')
  } else {
    lines.push(transcript.trimEnd())
  }
  lines.push('')
  lines.push('## 3. 代码变更')
  if (codeChanges.length === 0) lines.push('- 无')
  else for (const c of codeChanges) lines.push(`- \`${c.file}\`：${c.change}`)
  lines.push('')
  lines.push('## 4. 决策记录')
  if (decisions.length === 0) lines.push('- 无')
  else {
    lines.push('| 决策 | 备选 | 理由 |', '|------|------|------|')
    for (const d of decisions) lines.push(`| ${d.decision.replaceAll('|', '＼')} | ${d.alternatives.replaceAll('|', '＼') || '—'} | ${d.reason.replaceAll('|', '＼') || '—'} |`)
  }
  lines.push('')
  lines.push('## 5. 待办')
  if (todos.length === 0) lines.push('- 无')
  else for (const t of todos) lines.push(`- [ ] ${t}`)
  lines.push('')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 轮次对话原文捕获（代码从 session 事件渲染，模型零输出成本）
// ---------------------------------------------------------------------------

// 默认保留最多 20K 字符的原文（P0 优化）；transcriptLevel 可控制
// 明细中的对话原文保留程度：full=原样（≤20K）、brief=截断摘要、none=不写原文
export const TRANSCRIPT_DEFAULT_MAX_CHARS = 20_000
export const TRANSCRIPT_LEVELS = ['full', 'brief', 'none']

const TRANSCRIPT_MAX_CHARS = TRANSCRIPT_DEFAULT_MAX_CHARS

function textFromContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * 从 dsh session 事件流提取本轮 [User]/[Assistant]/[Tool call] 原文。
 * 参照 memsearch renderTurn：优先 snapshotEvents()，回退 events 数组；
 * 以 turn/start 与 turn/end（同轮号）夹取。
 * @param {Object} opts - 可选配置
 * @param {string} [opts.level='full'] - transcriptLevel：'full'/'brief'/'none'
 * @returns {Object} - { text, startedAt, endedAt } 或 null
 */
export function renderTranscript(session, turn, opts = {}) {
  const level = (opts && opts.level && TRANSCRIPT_LEVELS.includes(opts.level) ? opts.level : 'full')
  if (turn === undefined || turn === null) return null
  let events = null
  if (typeof session?.snapshotEvents === 'function') {
    try { events = session.snapshotEvents() } catch { events = null }
  }
  if (!Array.isArray(events) || events.length === 0) events = session?.events
  if (!Array.isArray(events) || events.length === 0) return null

  const endIdx = events.findLastIndex((e) => e?.type === 'turn/end' && e?.data?.turn === turn)
  if (endIdx < 0) return null
  let startIdx = -1
  for (let i = endIdx - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/start' && events[i]?.data?.turn === turn) { startIdx = i; break }
  }
  if (startIdx < 0) return null

  const lines = []
  let hasUser = false
  let startedAt
  let endedAt
  for (const e of events.slice(startIdx + 1, endIdx)) {
    if (typeof e?.time === 'number' && startedAt === undefined) startedAt = e.time
    if (typeof e?.time === 'number') endedAt = e.time
    if (e?.type === 'user/message') {
      if (e.data?.source?.kind !== 'user') continue
      const text = textFromContent(e.data?.content)
      if (!text) continue
      lines.push('', `[User]: ${text}`)
      hasUser = true
    } else if (e?.type === 'assistant/message') {
      const text = textFromContent(e.data?.message?.content)
      if (!text) continue
      lines.push('', `[Assistant]: ${text}`)
    } else if (e?.type === 'tool/call' && e.data?.name) {
      lines.push('', `[Tool call]: ${e.data.name}`)
    }
  }
  if (!hasUser) return null
  let text = lines.join('\n').trim()
  if (text.length > TRANSCRIPT_MAX_CHARS) {
    text = `${text.slice(0, TRANSCRIPT_MAX_CHARS)}\n\n（……原文超 ${TRANSCRIPT_MAX_CHARS} 字符，已截断）`
  }
  if (level === 'brief') {
    // brief：只保留开头的 2000 字符并标注
    if (text.length > 2000) {
      text = `${text.slice(0, 2000)}\n\n（……原文已压缩为 brief 模式）`
    }
  }
  if (level === 'none') {
    return null
  }
  return { text, startedAt, endedAt }
}

// ---------------------------------------------------------------------------
// 归档（红线2：README 字节数 > 40KB 时触发，只移索引不动明细）
// ---------------------------------------------------------------------------

/** 最旧一半活跃条目复制进 archive/README-YYYYQn.md，原位置留指针。 */
export function enforceArchive(struct, root, budgetBytes = REDLINE_MAX_INDEX_BYTES) {
  const indexFile = join(root, MEMORY_DIR, 'README.md')
  let text = serializeIndex(struct)
  if (Buffer.byteLength(text, 'utf8') <= budgetBytes) return { archived: false, text }

  const active = [...struct.early.entries, ...struct.near.entries].sort((a, b) => a.seq - b.seq)
  const moveCount = Math.ceil(active.length / 2)
  const moving = active.slice(0, moveCount)
  if (moving.length === 0) return { archived: false, text } // 已无条目仍超标：保留现状（R7 提示降阈值）

  const oldestDate = toDate(moving[0].time)
  const quarter = quarterOf(oldestDate)
  const archiveRel = `${ARCHIVE_DIR}/README-${quarter}.md`
  const archiveFile = join(root, archiveRel)

  // 追加进归档文件（同季度多次归档合并）；近区块保留原文，早期为单行
  const movingSeqs = new Set(moving.map((e) => e.seq))
  const parts = []
  for (const e of moving) {
    parts.push(e.lines?.length ? e.lines.join('\n') : e.line ?? renderNearBlock(e))
  }
  const archiveHeader = `# 归档 · ${quarter}\n\n> 由插件自动归档，条目 ${movingSeqs.size} 个（seq ${pad4(Math.min(...movingSeqs))}~${pad4(Math.max(...movingSeqs))}）。\n`
  if (existsSync(archiveFile)) {
    writeFileSync(archiveFile, `${readFileSync(archiveFile, 'utf8').trimEnd()}\n\n${parts.join('\n\n')}\n`, 'utf8')
  } else {
    writeFileSync(archiveFile, `${archiveHeader}\n${parts.join('\n\n')}\n`, 'utf8')
  }

  // 从活跃区移除
  struct.near.entries = struct.near.entries.filter((e) => !movingSeqs.has(e.seq))
  struct.early.entries = struct.early.entries.filter((e) => !movingSeqs.has(e.seq))

  // 原位置写指针块（协议 §6.3）；时间缺省时留空区间
  const dayOf = (t) => (typeof t === 'string' && t.includes(' ') ? t.split(' ')[0] : t || '')
  const range = `${dayOf(moving[0].time)} ~ ${dayOf(moving[moving.length - 1].time)}`
  const existing = struct.archive.pointers.find((p) => p.file === archiveRel)
  if (existing) {
    existing.from = Math.min(existing.from, Math.min(...movingSeqs))
    existing.to = Math.max(existing.to, Math.max(...movingSeqs))
    existing.count += movingSeqs.size
    existing.range = range
  } else {
    struct.archive.pointers.push({ from: Math.min(...movingSeqs), to: Math.max(...movingSeqs), count: movingSeqs.size, range, file: archiveRel, lines: [] })
  }

  text = serializeIndex(struct)
  return { archived: true, text, quarter, moved: movingSeqs.size }
}

// ---------------------------------------------------------------------------
// 写入管线（红线3：明细→校验→索引→计数，失败回滚；E2 同分钟冲突加 -2/-3）
// ---------------------------------------------------------------------------

/**
 * 原子写入一条记忆。input 为 normalizeArgs 的产物；
 * turnInfo = { transcript, startedAt, endedAt, sessionId, turn }；
 * hooks.beforeIndexWrite 供测试注入失败以验证回滚路径。
 * 返回 { seq, address, archived }。
 */
export function writeEntry(root, rawInput, turnInfo = {}, hooks = {}) {
  const input = normalizeArgs(rawInput) // 先校验后落盘：直调也要守住路径安全（红线5）
  ensureWorkspace(root)
  const startedAt = toDate(turnInfo.startedAt)
  const endedAt = toDate(turnInfo.endedAt ?? turnInfo.startedAt)

  const struct = loadStruct(root)
  const seq = maxSeqOf(struct) + 1
  const address = `memory/${input.category}/${fileStamp(startedAt)}_${input.slug}.md`
  const detailFile = join(root, MEMORY_DIR, ...input.category.split('/'), `${fileStamp(startedAt)}_${input.slug}.md`)

  // E2 同分钟冲突：slug 加 -2/-3…（上限 100 个后缀，全部占用才放弃）
  let finalFile = detailFile
  let finalRel = address
  let bump = 0
  while (bump <= 98) {
    const candidate = bump === 0 ? detailFile : detailFile.replace(/\.md$/, `-${bump + 1}.md`)
    const candidateRel = bump === 0 ? address : address.replace(/\.md$/, `-${bump + 1}.md`)
    if (!existsSync(candidate)) {
      finalFile = candidate
      finalRel = candidateRel
      break
    }
    bump += 1
  }
  if (bump > 98) throw new Error('同分钟冲突过多（>99 个同名明细），放弃写入')

  const detailText = renderDetail({
    ...input,
    seq,
    status: 'indexed',
    address: finalRel,
    startedAt,
    endedAt,
    transcript: turnInfo.transcript,
    transcriptLevel: input.transcriptLevel || 'full',
    sessionId: turnInfo.sessionId,
    turn: turnInfo.turn,
  })

  // 第 1 步：写明细
  mkdirSync(dirname(finalFile), { recursive: true })
  writeFileSync(finalFile, detailText, 'utf8')

  const indexFile = join(root, MEMORY_DIR, 'README.md')
  const snapshot = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : null

  try {
    // 第 2 步：回读校验五标题齐全（协议 §4.1）
    const verify = readFileSync(finalFile, 'utf8')
    const missing = FIVE_HEADERS.filter((h) => !verify.includes(h))
    if (missing.length > 0) throw new Error(`明细五区块缺项：${missing.join('、')}`)

    // 第 3 步：README 活跃区追加 + 近期>30 压缩进早期
    struct.near.entries.push({
      seq,
      time: formatStamp(startedAt),
      slug: input.slug,
      category: input.category,
      summary: input.summary,
      address: finalRel,
      tags: input.tags,
      status: 'indexed',
      lines: [],
    })
    while (struct.near.entries.length > RECENT_WINDOW) {
      const oldest = struct.near.entries.shift()
      const full = oldest.lines?.length && !oldest.category ? entryFromNearBlock(oldest.seq, oldest.lines) : oldest
      // 带上结构化字段：归档取时间区间、指引计数都依赖它们
      struct.early.entries.push({ ...full, seq: oldest.seq, line: renderEarlyLine(full) })
    }

    // 第 4 步：更新恢复指引计数 + 40KB 归档（字节数判定，R5 缓解）
    hooks.beforeIndexWrite?.()
    const archiveResult = enforceArchive(struct, root)
    writeFileSync(indexFile, archiveResult.text, 'utf8')
    return { seq, address: finalRel, archived: archiveResult.archived === true }
  } catch (err) {
    // 回滚：撤索引、删本次明细、标 broken 告警（协议 §4.4）
    try {
      if (snapshot !== null) writeFileSync(indexFile, snapshot, 'utf8')
      else if (existsSync(indexFile)) unlinkSync(indexFile)
    } catch { /* 回滚失败仅告警 */ }
    try { unlinkSync(finalFile) } catch { /* 明细可能未落盘 */ }
    throw err
  }
}

// ---------------------------------------------------------------------------
// 索引重建（E3 明细被删 / E14 索引被清 / C2 清空后恢复 / E9 重组后刷新）
// ---------------------------------------------------------------------------

function walkMarkdown(dir, out = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) walkMarkdown(full, out)
    else if (e.isFile() && e.name.endsWith('.md')) out.push(full)
  }
  return out
}

function seqsInArchiveFile(file) {
  const text = readFileSync(file, 'utf8')
  const seqs = new Set()
  for (const m of text.matchAll(/^## \[(\d{4})\]|^- \[(\d{4})\] /gm)) seqs.add(Number(m[1] ?? m[2]))
  return seqs
}

/**
 * 扫描 memory/**，以明细 meta 注释为准重建 memory/README.md。
 * 明细缺 meta（手写文件）→ status=incomplete 单行收录，原样保留告警由调用方转达。
 */
export function rebuild(root) {
  ensureWorkspace(root)
  const memoryDir = join(root, MEMORY_DIR)

  // 收集归档文件 → { quarter: {seqs, file} }
  const archiveFiles = []
  const archiveDir = join(memoryDir, 'archive')
  try {
    for (const name of readdirSync(archiveDir)) {
      const m = name.match(/^README-(\d{4}Q\d)\.md$/)
      if (m) archiveFiles.push({ quarter: m[1], file: join(archiveDir, name), rel: `${ARCHIVE_DIR}/README-${m[1]}.md` })
    }
  } catch { /* 无归档 */ }
  const archivedSeqs = new Set()
  for (const a of archiveFiles) for (const s of seqsInArchiveFile(a.file)) archivedSeqs.add(s)

  // 收集明细（rel 统一正斜杠，README 地址与平台无关；索引自身与模板不算明细）
  const details = walkMarkdown(memoryDir).filter((f) => {
    const rel = f.slice(memoryDir.length + 1).replaceAll(sep, '/')
    return rel !== '_TEMPLATE.md' && rel !== 'README.md' && !rel.startsWith('archive/')
  })
  const entries = []
  const noMeta = []
  for (const file of details) {
    const text = readFileSync(file, 'utf8')
    const meta = parseMetaComment(text)
    const rel = `memory/${file.slice(memoryDir.length + 1).replaceAll(sep, '/')}`
    if (meta) {
      if (archivedSeqs.has(meta.seq)) continue // 已归档 → 不进活跃区
      entries.push({ ...meta, address: rel })
    } else {
      noMeta.push(rel)
      const title = text.match(/^# 对话记录 · (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) — (.+)$/)
      entries.push({
        seq: 0, category: rel.replace(/^memory\//, '').replace(/\/[^/]+\.md$/, ''), slug: title?.[2] ?? '', summary: '（缺 meta，待补写）',
        tags: [], status: 'incomplete', time: title?.[1] ?? '', address: rel,
      })
    }
  }
  entries.sort((a, b) => a.seq - b.seq)

  // 无序号的手写条目补序号（接在已知最大序号之后），再按序号归位
  const knownMax = Math.max(0, ...entries.map((e) => e.seq))
  let next = knownMax
  for (const e of entries) if (!e.seq) e.seq = ++next
  entries.sort((a, b) => a.seq - b.seq)

  const struct = parseIndex(INDEX_SKELETON)
  const nearList = entries.slice(-RECENT_WINDOW)
  const earlyList = entries.slice(0, -RECENT_WINDOW)
  struct.near.entries = nearList.map((e) => ({ ...e, lines: [] }))
  struct.early.entries = earlyList.map((e) => ({ seq: e.seq, line: renderEarlyLine(e) }))

  // 归档指针从归档文件内容反推（协议 §7 指针丢失重建）
  for (const a of archiveFiles) {
    const seqs = [...seqsInArchiveFile(a.file)].sort((x, y) => x - y)
    if (seqs.length === 0) continue
    struct.archive.pointers.push({
      from: seqs[0], to: seqs[seqs.length - 1], count: seqs.length,
      range: `（由 ${a.quarter} 归档文件反推）`, file: a.rel, lines: [],
    })
  }

  const text = serializeIndex(struct)
  writeFileSync(join(memoryDir, 'README.md'), text, 'utf8')
  return { active: entries.length, archived: struct.archive.pointers.reduce((s, p) => s + p.count, 0), noMeta }
}
