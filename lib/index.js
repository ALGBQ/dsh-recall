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

// dsh 基于 cordis：systemPrompt 是受保护服务，插件须声明 inject 才能访问，
// 否则激活报 "cannot get property "systemPrompt" without inject"
export const inject = ['systemPrompt']

const __dirname = dirname(fileURLToPath(import.meta.url))

const SECTION_NAME = 'dsh-memory-plugin:protocol'

export async function apply(ctx) {
  ctx.logger?.info?.('[dsh-memory-plugin] loading')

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
      scope.logger?.info?.('[dsh-memory-plugin] loaded')
    } catch (err) {
      scope.logger?.warn?.(`[dsh-memory-plugin] 协议注入失败：${err?.message ?? err}`)
    }
  })
}

// 兼容以 apply 函数为插件主体的加载方式
apply.inject = ['systemPrompt']
