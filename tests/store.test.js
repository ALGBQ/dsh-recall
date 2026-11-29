// tests/store.test.js
// 记忆引擎测试：node --test tests/
// 覆盖：脚手架、原子写入与回滚、序号/冲突、校验拒绝、降级压缩、40KB 归档、索引重建、对话原文捕获

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as store from '../lib/store.js'

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), 'dsh-memory-test-'))
}

const validInput = (over = {}) => ({
  category: '设计',
  slug: 'login-refactor',
  summary: '重构登录流程，抽出会话校验中间件',
  tags: ['登录', '重构'],
  codeChanges: [{ file: 'src/auth.js', change: '抽出中间件' }],
  decisions: [{ decision: '用中间件校验', alternatives: '每个路由单独校验', reason: '统一入口' }],
  todos: ['补充单测'],
  ...over,
})

// ---------------------------------------------------------------------------
// 脚手架（缺口1：模板由代码落盘）
// ---------------------------------------------------------------------------

test('ensureWorkspace 创建骨架与模板', () => {
  const root = tmpRoot()
  store.ensureWorkspace(root)
  assert.ok(existsSync(join(root, 'memory', 'README.md')))
  assert.ok(existsSync(join(root, 'memory', '_TEMPLATE.md')))
  assert.ok(existsSync(join(root, 'memory', 'archive')))
  const tpl = readFileSync(join(root, 'memory', '_TEMPLATE.md'), 'utf8')
  for (const h of ['## 1. 时间', '## 2. 对话原文', '## 3. 代码变更', '## 4. 决策记录', '## 5. 待办']) {
    assert.ok(tpl.includes(h), `模板缺 ${h}`)
  }
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 写入管线
// ---------------------------------------------------------------------------

test('writeEntry 生成明细 + 索引条目 + 计数', () => {
  const root = tmpRoot()
  const r = store.writeEntry(root, validInput(), { transcript: '[User]: 帮我重构\n[Assistant]: 已完成', sessionId: 's1', turn: 1 })
  assert.equal(r.seq, 1)
  assert.equal(r.archived, false)

  // 直接按地址读明细
  const text = readFileSync(join(root, r.address), 'utf8')
  for (const h of ['## 1. 时间', '## 2. 对话原文', '## 3. 代码变更', '## 4. 决策记录', '## 5. 待办']) {
    assert.ok(text.includes(h), `明细缺 ${h}`)
  }
  assert.ok(text.includes('[User]: 帮我重构'), '对话原文未捕获')
  assert.ok(text.includes('src/auth.js'), '代码变更未写入')

  const index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(index.includes('## [0001]'), '索引缺条目')
  assert.ok(index.includes('重构登录流程'), '索引缺摘要')
  assert.ok(index.includes('活跃 1 条'), '恢复指引计数错误')
  assert.ok(index.includes('设计'), '恢复指引缺分类')
  assert.ok(index.includes('#登录'), '恢复指引缺标签')
  rmSync(root, { recursive: true, force: true })
})

test('序号递增 + 同分钟 slug 冲突加 -2', () => {
  const root = tmpRoot()
  const a = store.writeEntry(root, validInput(), {})
  const b = store.writeEntry(root, validInput({ summary: '第二轮' }), {})
  assert.equal(b.seq, 2)
  assert.ok(a.address !== b.address)
  assert.ok(b.address.includes('-2.md'), `冲突未加后缀：${b.address}`)
  rmSync(root, { recursive: true, force: true })
})

test('校验拒绝：空格分类 / 路径穿越 / 超长摘要 / 坏 slug / 超深层级', () => {
  const root = tmpRoot()
  assert.throws(() => store.writeEntry(root, validInput({ category: '有 空格' }), {}), /空格/)
  assert.throws(() => store.writeEntry(root, validInput({ category: '../逃逸' }), {}))
  assert.throws(() => store.writeEntry(root, validInput({ category: 'a/b/c/d' }), {}), /3 层/)
  assert.throws(() => store.writeEntry(root, validInput({ summary: '长'.repeat(101) }), {}), /超长/)
  assert.throws(() => store.writeEntry(root, validInput({ slug: 'Bad Slug!' }), {}))
  // 拒绝后无残留
  assert.equal(existsSync(join(root, 'memory', 'README.md')), false, '拒绝写入不应创建索引')
  rmSync(root, { recursive: true, force: true })
})

test('回滚：索引写入失败 → 明细被删除、索引恢复原状', () => {
  const root = tmpRoot()
  store.writeEntry(root, validInput(), {})
  const indexBefore = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.throws(
    () => store.writeEntry(root, validInput({ summary: '本轮必然失败' }), {}, {
      beforeIndexWrite: () => { throw new Error('injected failure') },
    }),
    /injected failure/,
  )
  const indexAfter = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.equal(indexAfter, indexBefore, '索引未回滚')
  // 失败明细已删除：memory/设计/ 下只有第一条
  const catDir = join(root, 'memory', '设计')
  assert.equal(readdirSync(catDir).length, 1, '失败明细未删除')
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 分层：近期 >30 → 压缩进早期
// ---------------------------------------------------------------------------

test('第 31 条起压缩进早期单行', () => {
  const root = tmpRoot()
  for (let i = 1; i <= 31; i += 1) {
    store.writeEntry(root, validInput({ summary: `第 ${i} 轮` }), {})
  }
  const index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(index.includes('活跃 31 条'), '恢复指引计数错误')
  const earlySection = index.split('## 活跃区 · 早期')[1] ?? ''
  assert.ok(earlySection.includes('- [0001]'), '第 1 条未压缩进早期')
  assert.ok(earlySection.includes('第 1 轮'), '早期缺摘要')
  assert.ok(!index.includes('## [0001]'), '近期不应再有第 1 条完整块')
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 归档（缺口2：字节数由代码判定）
// ---------------------------------------------------------------------------

test('README 超 40KB 触发归档：最旧一半入档、留指针、计数更新', () => {
  const root = tmpRoot()
  // 100 字中文摘要 ≈ 300B/条，100 条 ≈ 40KB+
  for (let i = 1; i <= 100; i += 1) {
    store.writeEntry(root, validInput({ slug: `round-${i}`, summary: `第${i}轮：${'记'.repeat(90)}` }), {})
  }
  let index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(Buffer.byteLength(index, 'utf8') <= store.REDLINE_MAX_INDEX_BYTES, '归档后索引仍超标')
  assert.ok(index.includes('archived'), '归档区缺指针')
  assert.ok(index.includes('memory/archive/README-'), '指针缺归档地址')

  const archiveDir = join(root, 'memory', 'archive')
  const files = readdirSync(archiveDir).filter((f) => f.startsWith('README-'))
  assert.equal(files.length, 1, '归档文件数量异常')
  const archiveText = readFileSync(join(archiveDir, files[0]), 'utf8')
  assert.ok(archiveText.includes('第1轮'), '最旧条目未入档')

  // 不变量：活跃 + 已归档 = 总数；索引回到预算内；最旧的先进档
  const guide = index.split('\n').find((l) => l.startsWith('> **恢复指引**'))
  const activeCount = Number(guide.match(/活跃 (\d+) 条/)[1])
  const archivedCount = Number(guide.match(/已归档 (\d+) 条/)[1])
  assert.equal(activeCount + archivedCount, 100, '活跃+归档应等于总数')
  assert.ok(activeCount < 100 && archivedCount > 0, '归档应已发生')
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 重建
// ---------------------------------------------------------------------------

test('rebuild：索引删除后从明细 meta 恢复', () => {
  const root = tmpRoot()
  const r1 = store.writeEntry(root, validInput(), {})
  store.writeEntry(root, validInput({ slug: 'second', summary: '第二条' }), {})
  rmSync(join(root, 'memory', 'README.md'))
  const summary = store.rebuild(root)
  assert.equal(summary.active, 2)
  const index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(index.includes('## [0001]'), '重建缺第 1 条')
  assert.ok(index.includes('## [0002]'), '重建缺第 2 条')
  assert.ok(index.includes(r1.address), '重建缺地址')
  rmSync(root, { recursive: true, force: true })
})

test('rebuild：手写明细（无 meta）按 incomplete 收录并补序号', () => {
  const root = tmpRoot()
  store.writeEntry(root, validInput(), {})
  mkdirSync(join(root, 'memory', '手写'), { recursive: true })
  writeFileSync(
    join(root, 'memory', '手写', '2026-01-01_0800_manual.md'),
    '# 对话记录 · 2026-01-01 08:00 — manual\n\n## 1. 时间\n\n## 2. 对话原文\n\n## 3. 代码变更\n\n## 4. 决策记录\n\n## 5. 待办\n',
    'utf8',
  )
  const summary = store.rebuild(root)
  assert.equal(summary.active, 2)
  assert.equal(summary.noMeta.length, 1)
  const index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(index.includes('incomplete'), '手写条目状态错误')
  assert.ok(index.includes('manual'), '手写条目地址缺失')
  rmSync(root, { recursive: true, force: true })
})

test('归档后再写入：指针区间不丢（回归 undefined）', () => {
  const root = tmpRoot()
  for (let i = 1; i <= 100; i += 1) {
    store.writeEntry(root, validInput({ slug: `round-${i}`, summary: `第${i}轮：${'记'.repeat(90)}` }), {})
  }
  // 触发过归档后，再写一条 → loadStruct 解析旧指针 → 序列化不得出现 undefined
  store.writeEntry(root, validInput({ slug: 'after-archive', summary: '归档后新条目' }), {})
  const index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(!index.includes('undefined'), '指针区间往返丢失，序列化出现 undefined')
  assert.ok(index.includes('### ['), '归档后指针丢失')
  assert.ok(index.includes('## [0101]'), '归档后新条目序号应接续')
  rmSync(root, { recursive: true, force: true })
})

test('rebuild：归档条目不回活跃区，指针从归档文件反推', () => {
  const root = tmpRoot()
  for (let i = 1; i <= 100; i += 1) {
    store.writeEntry(root, validInput({ slug: `round-${i}`, summary: `第${i}轮：${'记'.repeat(90)}` }), {})
  }
  rmSync(join(root, 'memory', 'README.md'))
  const summary = store.rebuild(root)
  assert.ok(summary.archived > 0 && summary.active + summary.archived === 100, `归档计数异常：${JSON.stringify(summary)}`)
  const index = readFileSync(join(root, 'memory', 'README.md'), 'utf8')
  assert.ok(index.includes('## [0001]') === false, '已归档条目不应出现在活跃区')
  assert.ok(index.includes('已归档'), '重建后缺归档指针计数')
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 解析与序列化
// ---------------------------------------------------------------------------

test('parseIndex/serializeIndex 往返 + 外来行保留（R6）', () => {
  const root = tmpRoot()
  store.writeEntry(root, validInput(), {})
  const indexFile = join(root, 'memory', 'README.md')
  const original = readFileSync(indexFile, 'utf8')
  const struct = store.parseIndex(original)
  assert.ok(struct)
  assert.equal(struct.near.entries[0].seq, 1)
  assert.equal(struct.near.entries[0].category, '设计')
  const round = store.serializeIndex(struct)
  assert.ok(round.includes('## [0001]'), '往返丢条目')
  assert.ok(round.includes('重构登录流程'), '往返丢摘要')

  // 无法解析的外来行保留
  const polluted = original.replace('*（暂无归档）*', '*（暂无归档）*\n\n用户手写的一行备注')
  const s2 = store.parseIndex(polluted)
  assert.ok(s2.archive.foreign.includes('用户手写的一行备注'), '外来行未保留')
  assert.ok(store.serializeIndex(s2).includes('用户手写的一行备注'), '序列化丢外来行')
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 对话原文捕获
// ---------------------------------------------------------------------------

test('renderTranscript：从 session 事件提取 User/Assistant/Tool', () => {
  const session = {
    header: { cwd: 'G:/proj' },
    snapshotEvents: () => [
      { type: 'session/start', time: 1700000000000 },
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'user/message', time: 1700000001000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修复登录 bug' }] } },
      { type: 'tool/call', data: { name: 'edit_file' } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已修复' }] } } },
      { type: 'turn/end', data: { turn: 3 } },
    ],
  }
  const r = store.renderTranscript(session, 3)
  assert.ok(r)
  assert.ok(r.text.includes('[User]: 修复登录 bug'))
  assert.ok(r.text.includes('[Tool call]: edit_file'))
  assert.ok(r.text.includes('[Assistant]: 已修复'))
  assert.ok(r.startedAt > 0 && r.endedAt >= r.startedAt)
  // 非本轮 / 无用户消息 → null
  assert.equal(store.renderTranscript(session, 99), null)
  const noUser = { snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } }, { type: 'turn/end', data: { turn: 1 } }] }
  assert.equal(store.renderTranscript(noUser, 1), null)
})

test('meta 注释往返 + --&gt; 防破坏', () => {
  const meta = store.parseMetaComment('<!-- dsh-memory:{"v":2,"seq":7,"cat":"设计","slug":"x","summary":"含-->箭头","tags":[],"status":"indexed","time":"2026-11-29 10:00"} -->')
  assert.ok(meta)
  assert.equal(meta.seq, 7)
  assert.equal(meta.category, '设计')
})
