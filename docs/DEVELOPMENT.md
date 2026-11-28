\# dsh 记忆插件 · 开发文档



\*\*版本\*\*：v1.0

\*\*类型\*\*：dsh 插件（提示词注入型，纯文件持久化）

\*\*宿主\*\*：DeepSeek 桌面端（dsh）≥ 0.2.0

\*\*运行方式\*\*：插件加载时注入记忆协议 → AI 按协议读写工作区文件

\*\*持久化\*\*：本地文件（README 索引 + memory 明细库）



\---



\## 1. 项目目标



为 dsh 提供跨会话、可清空上下文而不失忆的本地记忆能力：



\- 每轮对话自动写一条 ≤100 字摘要到 `README.md`，附指向明细文档的相对地址

\- 明细文档按「时间 / 对话原文 / 代码变更 / 决策记录 / 待办」五区块记录

\- 记忆文件放在哪个分类目录由 AI 当场判断，无需人工预设

\- 上下文可随时清空，靠「读 README + 按需读明细」冷启动恢复

\- 归档记录默认不检索，仅用户要求修 BUG / 追溯历史时才查



\---



\## 2. 目录结构



\### 2.1 插件包（仓库）



```

dsh-memory-plugin/

├── package.json          # 插件元数据 + dsh.bundle 声明

├── cordis.patch.yml      # Bundle Patch 声明

├── lib/

│   └── index.js          # 主入口：导出 name + apply，注入协议

├── protocol/

│   └── memory-protocol.md # 记忆协议全文（被 index.js 读取注入）

├── templates/

│   ├── README.md         # 工作区索引模板

│   └── \_TEMPLATE.md      # 明细五区块模板

├── README.md             # 面向用户的安装/使用说明

└── LICENSE

```



\### 2.2 用户工作区（插件运行时生成）



```

<工作区根>/

├── AGENTS.md            # 可选：若插件走文件注入模式，则写入此文件

├── README.md            # 主索引（分层，≤40KB）

└── memory/              # 记忆根（硬边界）

&#x20;   ├── \_TEMPLATE.md

&#x20;   ├── <分类>/           # AI 自定，≤3 层，名称 ≤16 字符，无空格

&#x20;   │   └── YYYY-MM-DD\_HHmm\_<slug>.md

&#x20;   └── archive/

&#x20;       └── README-YYYYQn.md

```



\---



\## 3. 插件文件说明



\### 3.1 `package.json`



```json

{

&#x20; "name": "dsh-memory-plugin",

&#x20; "version": "0.1.0",

&#x20; "description": "文件式记忆插件：README 索引 + 分类明细 + 冷启动恢复 + L1/L2 检索",

&#x20; "type": "module",

&#x20; "main": "lib/index.js",

&#x20; "license": "MIT",

&#x20; "files": \["lib/index.js", "protocol/", "templates/", "cordis.patch.yml", "README.md"],

&#x20; "dsh": {

&#x20;   "name": "dsh 记忆插件",

&#x20;   "category": "memory",

&#x20;   "bundle": {

&#x20;     "patch": "./cordis.patch.yml"

&#x20;   }

&#x20; },

&#x20; "engines": {

&#x20;   "dsh": ">=0.2.0 <0.3.0"

&#x20; }

}

```



\- `dsh.bundle.patch` 是 dsh 识别插件的核心凭据

\- `engines.dsh` 声明兼容版本，安装时校验



\### 3.2 `cordis.patch.yml`



```yaml

\- insert:

&#x20;   - id: memory-plugin

&#x20;     name: dsh-memory-plugin

```



\### 3.3 `lib/index.js`



```javascript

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



const \_\_dirname = dirname(fileURLToPath(import.meta.url))



export async function apply(ctx) {

&#x20; ctx.logger?.info?.('\[dsh-memory-plugin] loading')



&#x20; // 读取协议全文，注入系统提示词

&#x20; const protocolPath = join(\_\_dirname, '..', 'protocol', 'memory-protocol.md')

&#x20; const protocol = await readFile(protocolPath, 'utf8')



&#x20; try {
&#x20;   if (typeof ctx.systemPrompt === 'function') {
&#x20;     ctx.systemPrompt(protocol)
&#x20;   } else if (typeof ctx.prompt === 'function') {
&#x20;     ctx.prompt(protocol)
&#x20;   } else {
&#x20;     ctx.logger?.warn?.('\[dsh-memory-plugin] 未找到 systemPrompt 注入接口，请检查 dsh 版本')
&#x20;   }
&#x20; } catch (err) {
&#x20;   // 兜底：若宿主把 prompt 也做成受保护服务，访问会抛错；降级告警，不阻塞加载
&#x20;   ctx.logger?.warn?.(\`[dsh-memory-plugin] 协议注入失败：${err?.message ?? err}\`)
&#x20; }



&#x20; ctx.logger?.info?.('\[dsh-memory-plugin] loaded')

}



// 兼容以 apply 函数为插件主体的加载方式

apply.inject = ['systemPrompt']

```



> 说明：不同 dsh 版本的注入接口名可能略有差异（`ctx.systemPrompt` / `ctx.prompt`），入口做了兼容；若宿主 API 变更，只需改此文件。协议内容与代码分离，便于单独维护。**inject 声明是必需的**：dsh 基于 cordis，访问 `ctx.systemPrompt` 前必须声明 `export const inject = ['systemPrompt']`，否则插件激活报 `cannot get property "systemPrompt" without inject`（v0.1.1 修复）。



\### 3.4 `protocol/memory-protocol.md`



即第 4 节的协议全文，运行时被读取注入。单独成文件便于版本管理与非开发者修改。



\### 3.5 `templates/`



存放 `README.md` 与 `\_TEMPLATE.md` 的初始模板（内容见第 5、6 节），供插件首次加载时复制到工作区（可选行为，也可由协议引导 AI 自行创建）。



\---



\## 4. 记忆协议全文



````markdown

\# 记忆协议 v1



<!-- 红线（不可违背）

1 纯本地，不上云

2 README 分层 ≤40KB，超限归档并原位留指针

3 原子写入：明细→校验→索引→计数，失败回滚

4 写入不阻塞，<500ms，轮次结束后执行

5 路径不出 memory/，禁 ../，分类名无空格

\-->



\## 0 总则

不依赖上下文延续。上下文可清空。禁止臆造历史，需要历史就回读文件。



\## 1 冷启动（会话开始 / 上下文为空 / 用户提及历史）

1\. 读 README.md（≤40KB）

2\. ls memory/ 获取分类树（只看目录）

3\. 分支：

&#x20;  - 提及历史（继续/上次/之前/修BUG/追溯）→ 按 §5 检索开明细

&#x20;  - 新话题 → 仅凭概览，不开明细

&#x20;  - 直接提问 → 正常答，需要历史再检索

4\. 冷启动只读不写

5\. 恢复指引计数与实际不符时，以实际条目数为准静默修正



\## 2 写入判定

默认每轮结束写一条。仅当无实质内容（纯问候/单字确认/重复上轮）可跳过，不告警。用户说"记住/记录/存档"时强制写。



\## 3 分类自主（三步自检）

1\. ls memory/，主题与已有分类吻合 → 复用，不新建

2\. 无吻合 → 自命名：简短名词短语，≤16 字符，≤3 层，无空格无特殊字符

3\. 无法归类 → 兜底分类（如 杂项）或 memory/ 根

4\. 分类名必须与 README「分类」字段及地址目录一致



\## 4 原子写入（顺序不可颠倒）

1\. 创建 memory/<分类>/YYYY-MM-DD\_HHmm\_<slug>.md（五区块），回读校验五标题齐全

&#x20;  同分钟冲突：slug 加 -2/-3

2\. 校验通过 → README 活跃区追加条目

&#x20;  序号=现有最大+1（4 位零填充）；摘要≤100 字符（按字符计），超长压缩重写禁截断

3\. 更新恢复指引三个数字

4\. 任一步失败 → 删除本次新建明细；撤回已写索引；标 broken 并告警；不阻塞对话

5\. README 是否超 40KB：优先取字节数；不可用则按 ≈800 行估算并在日志注明



\## 5 检索分级

\### L1（默认，只查活跃区）

读活跃区（近 30 完整 + 早期单行）→ 按 分类/slug/摘要/标签 匹配

\- 命中 1\~3 → 按地址开明细

\- 命中 0 → 如实说"无相关记录"，不臆造

\- 命中 >3 → 列候选（序号+分类+摘要）让用户选



\### L2（仅下列条件，AI 不得主动）

条件：用户明确要求修 BUG/追溯/"查很久以前"/"查归档"/点名归档地址；或 L1 无解且用户要求往前找

规则：开 memory/archive/README-\*.md → 按需读 1\~2 条 → 用完即弃，不带入后续上下文；无关如实告知



\## 6 归档（README ≥40KB）

1\. 最旧 50% 活跃条目复制到 memory/archive/README-YYYYQn.md，校验条目数与地址存在

2\. 从活跃区移除

3\. 原位置写指针块（时间范围+归档地址+条目数+archived）

4\. 更新恢复指引计数

失败 → 保留原状重试；指针在但归档丢失 → 标 broken，按明细反查重建

只移动索引，不移动 memory/<分类>/ 下明细文件



\## 7 状态机

draft / indexed / archived / broken / incomplete

\- draft→indexed：四步成功

\- indexed→archived：归档成功并留指针

\- indexed→incomplete：五区块缺项，下轮补写

\- incomplete→indexed：补写完成

\- broken→indexed：孤儿修复

\- broken→删除：用户确认

\- indexed→indexed（重组）：复制校验→改地址→删旧，失败保留原状

\- 指针丢失：按序号扫明细反查重建



\## 8 清空

C1（默认）：只清上下文，文件保留，靠 §1 恢复

C2（需二次确认）：列清单→确认→可先归档再删→重建空 README



\## 9 明细模板

memory/\_TEMPLATE.md，五标题原文：## 1. 时间 / ## 2. 对话原文 / ## 3. 代码变更 / ## 4. 决策记录 / ## 5. 待办

````



\---



\## 5. README 索引模板



```markdown

\# 记忆索引



> \*\*恢复指引\*\*：最近 \[0000]｜活跃 0 条 · 已归档 0 条｜分类：—｜常用标签：—



\---



\## 归档区（只留指针，AI 默认不读）



\*（暂无归档）\*



\---



\## 活跃区 · 近期（近 30 条，完整七字段）



\*（暂无）\*



\---



\## 活跃区 · 早期（近 30 条之外，单行压缩）



\*（暂无）\*

```



条目七字段（近期完整格式）：



```markdown

\## \[0001] 2026-11-28 14:30 — <slug>

\- \*\*分类\*\*：设计

\- \*\*摘要\*\*：≤100 字摘要

\- \*\*地址\*\*：\[memory/设计/2026-11-28\_1430\_<slug>.md](memory/设计/2026-11-28\_1430\_<slug>.md)

\- \*\*标签\*\*：#标签1 #标签2

\- \*\*状态\*\*：indexed

```



早期单行压缩格式（≈40 token/条）：



```markdown

\- \[0012] 2026-10-01 16:40 · 前端 · 一句话摘要 · \[明细](memory/前端/2026-10-01\_1640\_xxx.md) · indexed

```



归档指针块格式：



```markdown

\### \[0001\~0285] 2026-01-01 \~ 2026-09-30

\- \*\*地址\*\*：\[memory/archive/README-2026Q4.md](memory/archive/README-2026Q4.md)

\- \*\*条目数\*\*：285 ｜ \*\*状态\*\*：archived

```



\---



\## 6. 明细文档模板



```markdown

\# 对话记录 · YYYY-MM-DD HH:mm — <slug>



\## 1. 时间

\- 开始：YYYY-MM-DD HH:mm

\- 结束：YYYY-MM-DD HH:mm



\## 2. 对话原文

> 完整保留用户消息与 AI 回复，不删减



\## 3. 代码变更

\- `<文件路径>`：变更摘要（无变更写"无"）



\## 4. 决策记录

| 决策 | 备选 | 理由 |

|------|------|------|



\## 5. 待办

\- \[ ] ...

```



五区块标题必须原文出现，缺任一区块标记 `incomplete`，下轮补写。



\---



\## 7. 数据契约与校验规则



| 字段 | 规则 | 违规处理 |

|------|------|----------|

| 序号 | 4 位零填充，全局递增不可复用 | 冲突顺延 |

| 时间戳 | `YYYY-MM-DD HH:mm`，本地时区 | 格式错误拒绝写入并告警 |

| slug | `\[a-z0-9-]`，≤30 字符，与文件名一致 | 冲突加 `-2/-3` |

| 分类 | AI 自定，≤16 字符，≤3 层，无空格 | 非法则拒绝并重命名 |

| 摘要 | ≤100 字符（按字符计） | 超长压缩重写，禁截断 |

| 地址 | 相对工作区根，以 `memory/` 开头，文件须存在 | 明细写成功后才写索引 |

| 标签 | `#词`，≤5 个 | 超限丢弃多余 |

| 状态 | `indexed/archived/broken/incomplete` | 非法值视为 broken |



\---



\## 8. 状态机



| 状态 | 含义 | 允许操作 |

|------|------|----------|

| draft | 对话进行中，未写记忆 | 继续对话 / 触发写入 |

| indexed | 索引与明细一致且完整 | 检索、查看、归档、重组 |

| archived | 已归档，索引在 archive | 只读（L2） |

| broken | 索引/明细不一致 | 修复重建、删除 |

| incomplete | 明细五区块缺项 | 补写、降级 broken |



合法转移：



\- `draft → indexed`：四步原子写入成功

\- `indexed → archived`：归档四步成功并留指针

\- `indexed → incomplete`：五区块校验缺项

\- `incomplete → indexed`：补写完成

\- `broken → indexed`：孤儿修复成功

\- `broken → \[删除]`：用户确认废弃

\- `indexed → indexed`（重组）：分类调整，原子移动

\- 归档指针丢失：按序号扫描明细反查重建



\---



\## 9. 检索规则



```

L1（默认）：

&#x20; Step 1  读 README 活跃区

&#x20; Step 2  按 分类/slug/摘要/标签 匹配

&#x20; Step 3  命中 1\~3 → 按地址开明细

&#x20; Step 4  命中 0 → 如实告知无记录，不臆造

&#x20; Step 5  命中 >3 → 列候选让用户选



L2（仅用户要求修 BUG / 追溯 / 点名归档时）：

&#x20; Step 1  打开 memory/archive/README-\*.md

&#x20; Step 2  匹配后按需读 1\~2 条明细

&#x20; Step 3  用完即弃，不把归档内容带入后续上下文

&#x20; 红线：AI 不得在普通对话中主动读取归档

```



\---



\## 10. 边界与异常场景



| 编号 | 场景 | 预期行为 |

|------|------|----------|

| E1 | 摘要超 100 字 | 压缩重写，不截断 |

| E2 | 同分钟两次写入 | slug 加 `-2` |

| E3 | 明细被手动删除 | 检索 404 → 标 broken → 提示重建 |

| E4 | README 序号断档 | 取 max+1，不报错 |

| E5 | 磁盘只读 | 回滚，告警，不阻塞对话 |

| E6 | 路径含 `../` | 拒绝写入 |

| E7 | 无实质内容（打招呼） | 跳过写入，不告警 |

| E8 | README 达 40KB | 触发归档 |

| E9 | 用户要求改分类 | 执行重组，更新地址 |

| E10 | 分类名非法（空格等） | 拒绝，改用合法名 |

| E11 | 分类层级超 3 层 | 扁平化 |

| E12 | 近似重复分类 | 检索时发现则合并 |

| E13 | 清空上下文后"继续上次" | 冷启动 + L1 命中恢复 |

| E14 | README 清空但明细仍在 | ls 发现孤儿 → 标 broken → 重建 |

| E15 | 用户"清空记忆库" | 列清单 → 二次确认 → 归档后删 → 重建 |

| E16 | 首次使用无 README | 创建模板，正常对话 |



异常回滚要点：



\- 明细成功、索引失败：删除本次明细，索引未写无需撤回，标 broken 告警

\- 归档中途崩溃：以归档文件条目为准对齐活跃区，按序号幂等去重重写指针

\- 指针在、归档文件丢失：扫描 `memory/\*\*/\*.md` 反查重建，缺失部分标注"部分重建"，不伪造



\---



\## 11. 五条红线



1\. \*\*纯本地\*\*：所有记忆只存工作区磁盘，不上云

2\. \*\*索引轻量\*\*：README 分层，≤40KB；超限归档并在原位留指针

3\. \*\*写入原子\*\*：明细→校验→索引→计数，任一步失败回滚，禁止孤儿

4\. \*\*写入不阻塞\*\*：轮次结束后执行，<500ms，不延迟本轮回复

5\. \*\*路径安全\*\*：路径不出 `memory/`，禁 `../`，分类名无空格



红线以注释形式硬编码在 `lib/index.js` 与协议文件头部。



\---



\## 12. 安装与发布



\*\*发布\*\*：在 GitHub / AtomGit 建独立仓库，推入上述文件，无需 `npm publish`。



\*\*安装\*\*：



```bash

\# GitHub

dsh plugin --profile desktop add github:<user>/dsh-memory-plugin



\# AtomGit

dsh plugin --profile desktop add atomgit:<user>/dsh-memory-plugin

\# 或

dsh plugin --profile desktop add https://atomgit.com/<user>/dsh-memory-plugin.git

```



GUI：`设置 → 插件 → 添加插件 → 粘贴仓库地址`。



插件安装后位于 `\~/.dsh/profiles/desktop/`（Windows：`%USERPROFILE%\\.dsh\\profiles\\desktop`）。



\---



\## 13. 首次使用自检



1\. 安装插件，重启 dsh，日志出现 `\[dsh-memory-plugin] loaded`

2\. 进行一次有实质内容的对话 → 检查工作区是否生成 `memory/<分类>/xxx.md` 与 README 条目

3\. 检查明细五区块齐全

4\. 清空上下文 → 说"继续上次的" → 验证冷启动读 README 并 L1 命中

5\. 连续 10 轮对话，统计漏记率；漏记率 >10% 需评估升级为工具型插件（提供带锁的原子写入工具）



\---



\## 14. 效果数据



| 规模 | 上下文累积方案 | 本方案 | 节省 |

|------|----------------|--------|------|

| 50 轮·峰值上下文 | 5.0 万 token | 0.85 万 token | 83% |

| 50 轮·累计 token | 127.5 万 | 30.7 万 | 76% |

| 200 轮·峰值上下文 | 20 万 | 1.45 万 | 93% |

| 200 轮·累计 token | 2010 万 | 202 万 | 90% |



短对话拐点在第 2 轮（1 轮 +6%，2 轮 -23%，10 轮 -65%）。分层 README 使 40KB 阈值容量从约 160 条提升至约 570 条，同规模冷启动成本降约 60%。归档记录日常成本仅一个指针块（≈40 token），远古内容在用户要求修 BUG/追溯前零消耗。



\---



\## 15. 已知风险与限制



| 编号 | 风险 | 等级 | 缓解 |

|------|------|------|------|

| R1 | 依赖 AI 自觉执行协议 | 高 | 协议置顶、编号命令式；观测漏记率，超 10% 升级工具型插件 |

| R2 | 多会话并发写入无锁 | 中 | 假设单人单机；写入前重读最大序号，冲突顺延 |

| R3 | 文件系统无事务 | 高 | 复制→校验→移除→指针→计数 + 幂等去重 + 失败保留原状；最坏标 broken 不静默丢数据 |

| R4 | L2"用完即弃"靠提示词约束 | 中 | L2 回答后显式声明不保留 |

| R5 | README 40KB 判定依赖文件工具 | 中 | 优先字节数，不可用则行数估算并注明 |

| R6 | 用户手工编辑 README | 中 | 按 `## \[` 前缀容错解析，无法解析的块原样保留告警 |

| R7 | 570 条满载冷启动 ≈2.7 万 token | 中 | 接近 400 条时评估将阈值降至 24KB |



\---



\*\*文档结束。\*\* 交接对象按第 2\~6 节落地文件、第 12 节发布即可复现；第 15 节为后续演进依据。

