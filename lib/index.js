// lib/index.js
// dsh 记忆插件主入口
// 红线（不可违背）：
// 1 纯本地，不上云
// 2 README 分层 ≤40KB，超限归档并原位留指针
// 3 原子写入：明细→校验→索引→计数，失败回滚
// 4 写入不阻塞，<500ms，轮次结束后执行
// 5 路径不出 memory/，禁 ../，分类名无空格

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

export const name = 'dsh-memory-plugin'

const __dirname = dirname(fileURLToPath(import.meta.url))

export async function apply(ctx) {
  ctx.logger?.info?.('[dsh-memory-plugin] loading')

  // 读取协议全文，注入系统提示词
  const protocolPath = join(__dirname, '..', 'protocol', 'memory-protocol.md')
  const protocol = await readFile(protocolPath, 'utf8')

  if (typeof ctx.systemPrompt === 'function') {
    ctx.systemPrompt(protocol)
  } else if (typeof ctx.prompt === 'function') {
    ctx.prompt(protocol)
  } else {
    ctx.logger?.warn?.('[dsh-memory-plugin] 未找到 systemPrompt 注入接口，请检查 dsh 版本')
  }

  ctx.logger?.info?.('[dsh-memory-plugin] loaded')
}
