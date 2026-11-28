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

// cordis 宿主（dsh）要求：访问受保护服务（如 ctx.systemPrompt）前必须声明 inject，
// 否则插件激活失败："cannot get property "systemPrompt" without inject"
export const inject = ['systemPrompt']

const __dirname = dirname(fileURLToPath(import.meta.url))

export async function apply(ctx) {
  ctx.logger?.info?.('[dsh-memory-plugin] loading')

  // 读取协议全文，注入系统提示词
  const protocolPath = join(__dirname, '..', 'protocol', 'memory-protocol.md')
  const protocol = await readFile(protocolPath, 'utf8')

  try {
    if (typeof ctx.systemPrompt === 'function') {
      ctx.systemPrompt(protocol)
    } else if (typeof ctx.prompt === 'function') {
      ctx.prompt(protocol)
    } else {
      ctx.logger?.warn?.('[dsh-memory-plugin] 未找到 systemPrompt 注入接口，请检查 dsh 版本')
    }
  } catch (err) {
    // 兜底：若宿主把 prompt 也做成受保护服务，访问会抛错；降级告警，不阻塞加载
    ctx.logger?.warn?.(`[dsh-memory-plugin] 协议注入失败：${err?.message ?? err}`)
  }

  ctx.logger?.info?.('[dsh-memory-plugin] loaded')
}

// 兼容以 apply 函数为插件主体的加载方式
apply.inject = ['systemPrompt']
