# dsh-memory-plugin · 开发交接文档

**版本**：v0.2.0  
**仓库**：`https://github.com/ALGBQ/dsh-recall.git`（已本地克隆至 `G:\dsh-recall`，分支 `main`，与 `origin/main` 已同步）  
**交接日期**：2026-12-05  
**当前状态**：代码完整，13 项单测通过（Windows 沙箱下 `npm test` 会因 `EPERM` 无法运行，需在允许文件写入的环境中执行），`memory_write` / `memory_rebuild` 工具已在 DSH desktop profile 中注册，但尚未完成端到端闭环验证（需在 DSH Web GUI 中实测）。

---

## 一、仓库与分支

| 项目 | 内容 |
|------|------|
| 远程仓库 | `https://github.com/ALGBQ/dsh-recall.git` |
| 本地工作目录 | `G:\dsh-recall` |
| 分支 | `main`，与 `origin/main` 已同步 |
| 当前提交 | `55282ff` fix: 归档指针区间解析往返丢失（undefined）+ 回归测试 |
| 未提交更改 | 无（所有已跟踪文件干净） |
| 未跟踪目录 | `.memsearch/`、`memory/`（运行时生成，不应提交） |

---

## 二、插件概述

**名称**：`dsh-memory-plugin`（记忆插件 v2）  
**类型**：dsh 工具 + 事件型插件，纯文件持久化，无外部依赖，不上云  
**宿主**：DeepSeek 桌面端（dsh）≥ 0.2.0（`engines.dsh: >=0.2.0 <0.3.0`）  
**安装方式**：
```bash
dsh plugin --profile desktop add github:ALGBQ/dsh-recall
# 或 GUI：设置 → 插件 → 添加插件 → 粘贴仓库地址
```

**核心能力**：
- 跨会话、可清空上下文而不失忆的本地记忆
- 每轮对话 AI 只产出 ≤100 字摘要调用 `memory_write`，其余由代码完成
- 对话原文从会话事件流自动捕获，模型零复述成本
- 轮次结束后代码落盘：明细 → 校验 → 索引 → 计数，失败回滚，不阻塞对话
- 索引超 40KB 自动归档最旧一半，原位留指针
- `memory_rebuild` 一键重建损坏/丢失的索引

---

## 三、目录结构

### 3.1 插件包（仓库）

```
dsh-recall/
├── package.json            # 插件元数据 + dsh.bundle 声明
├── cordis.patch.yml        # Bundle Patch 声明（cordis 插件入口）
├── lib/
│   ├── index.js            # 主入口：协议注入 + 工具注册 + 事件钩子 + 写入队列
│   └── store.js            # 确定性记忆引擎（无宿主依赖，可独立测试）
├── protocol/
│   └── memory-protocol.md  # 记忆协议 v2（注入 systemPrompt，仅保留模型职责）
├── templates/
│   ├── README.md           # 人类可读参考模板
│   └── _TEMPLATE.md        # 明细文件模板（运行时由 store.js 内置常量落盘）
├── tests/
│   └── store.test.js       # node --test，13 项（覆盖写入/回滚/归档/重建/解析）
├── README.md               # 面向用户的安装与使用文档
├── LICENSE
├── docs/
│   └── DEVELOPMENT.md      # 开发文档（本文档的前身，可合并）
└── .memsearch/             # memsearch 插件运行数据（运行时生成，不提交）
```

### 3.2 用户工作区（插件运行时生成）

```
<工作区根>/                  # 取 session.header.cwd，兜底 process.cwd()
└── memory/                  # 记忆根（硬边界，红线5：路径不出 memory/）
    ├── README.md            # 记忆索引（≤40KB 字节，代码自动维护，禁手改）
    ├── _TEMPLATE.md
    ├── <分类>/               # AI 自定，≤3 层，≤16 字符/段，无空格
    │   └── YYYY-MM-DD_HHmm_<slug>.md
    └── archive/
        └── README-YYYYQn.md
```

> v0.2 变更：索引从工作区根 `README.md` 移入 `memory/README.md`，避免覆盖项目自身 README，并符合红线5。

---

## 四、核心文件说明

### 4.1 `lib/index.js`（插件入口，280 行）

职责：读协议 → 注入 systemPrompt → 注册工具 → 挂事件钩子 → 管理写入队列。

| 功能 | 实现位置 | 说明 |
|------|----------|------|
| `export const inject = ['systemPrompt']` | Line 25 | **必须**，否则激活报 `cannot get property "systemPrompt" without inject` |
| 协议注入 | Line 197-214 | `ctx.inject(['systemPrompt'], scope => sp.section({name, order: getSectionOrder('HARNESS_IDENTITY')-1000, text, interpolate:false})` |
| 工具注册 | Line 217-223 | `ctx.inject(['tools'], scope => registerMemoryTools(scope))`，tools 缺失只告警 |
| 轮次落盘钩子 | Line 226-236 | `ctx.on('session/event', …)` → `event.type === 'turn/end'` → drain 写入队列 |
| 会话销毁冲刷 | Line 239-243 | `ctx.on('session/disposed', …)` → 冲刷未落盘排队写入 |
| 冷启动提醒 | Line 246-257 | `ctx.on('agent/pre-step', …, {prepend:true})`，第 1 步注入提醒，无索引则零开销 |
| 写入队列 | Line 128-175 | 工具调用只校验+排队（<1ms），`turn/end` 落盘；8s 兜底定时器；promise 链串行化 |

注册工具：
- `memory_write(category, slug, summary, tags?, code_changes?, decisions?, todos?)`：≤100 字摘要，分类 ≤16 字符/段 ≤3 层，slug 小写英文短标识 ≤30 字符
- `memory_rebuild()`：扫描 memory/ 全部明细，重建 memory/README.md 索引

### 4.2 `lib/store.js`（记忆引擎，792 行，无宿主依赖）

| 函数 | 职责 |
|------|------|
| `ensureWorkspace(root)` | 脚手架：memory/、archive/、模板、索引骨架（幂等） |
| `normalizeArgs(args)` | 校验+规整：分类、slug、摘要 ≤100 字、标签 ≤5 |
| `validateCategory/slug/summary` | 独立校验函数，抛 `MemoryInputError` |
| `writeEntry(root, rawInput, turnInfo, hooks)` | 原子写入：明细→回读校验五标题→索引追加→计数→40KB 归档，失败回滚 |
| `renderTranscript(session, turn)` | 从 session 事件流提取 [User]/[Assistant]/[Tool call] 原文 |
| `enforceArchive(struct, root)` | 字节数 >40KB → 最旧一半入 archive/README-YYYYQn.md + 指针块 |
| `rebuild(root)` | 扫描明细 meta 注释重建索引；归档指针从归档文件反推 |
| `parseIndex`/`serializeIndex` | 索引解析/序列化，外来行原样保留（R6） |

明细文件头部机器元数据：
```html
<!-- dsh-memory:{"v":2,"seq":7,"cat":"设计","slug":"x","summary":"…","tags":[],"status":"indexed","time":"YYYY-MM-DD HH:mm","sid":"会话id","turn":3} -->
```

### 4.3 `protocol/memory-protocol.md`（协议 v2，34 行）

v2 协议只保留模型职责：冷启动、写入判定、L1/L2 检索、维护流程。原子写入/序号/计数/归档规则已移入代码，协议体积约为 v1 的 1/3。

**红线（代码强制，无需记忆）**：
1. 纯本地不上云
2. README 分层 ≤40KB，超限归档并原位留指针
3. 原子写入：明细→校验→索引→计数，失败回滚
4. 写入不阻塞，<500ms，轮次结束后执行
5. 路径不出 memory/，禁 ../，分类名无空格

---

## 五、dsh / cordis 宿主 API 契约

| API | 形状 | 用途 |
|-----|------|------|
| `export const inject` | `string[]` | 声明依赖的受保护服务 |
| `ctx.inject(names, cb)` | cb 收到已解锁 scope | systemPrompt / tools 访问 |
| `ctx.systemPrompt.section` | `{name, order, text, interpolate}` | 协议注入 |
| `ctx.tools.register` | `{name, description, parameters(JSONSchema), execute(args, exec)}` | 工具注册 |
| `exec.agent.session` | `{id, header:{cwd}, snapshotEvents()}` | 工具执行上下文 → 会话与工作区 |
| `ctx.on('session/event')` | `(session, event)` | 轮次事件流；`event.type` ∈ turn/start, turn/end, user/message, assistant/message, tool/call |
| `ctx.on('agent/pre-step')` | `async ({agent, step, signal}, next)` | 步前注入，返回 `{kind, messages}` |
| `ctx.on('session/disposed')` | `(session)` | 会话销毁 |

未知事件名注册无害；`session.snapshotEvents()` 失败回退 `session.events`。

---

## 六、数据契约与校验规则

| 字段 | 规则 | 违规处理 |
|------|------|----------|
| 序号 | 4 位零填充，全局递增 | 取 max+1，代码生成 |
| 时间戳 | `YYYY-MM-DD HH:mm`，本地时区 | 代码生成 |
| slug | `^[a-z0-9][a-z0-9-]{0,29}$` | 工具层拒绝 |
| 分类 | ≤16 字符/段，≤3 层，无空格与 `\/:*?"<>|` | 工具层拒绝 |
| 摘要 | ≤100 字符 | 超长拒绝并提示压缩重写，禁截断 |
| 地址 | `memory/<分类>/<文件>` | 由已校验字段拼装，不可逃逸 |
| 标签 | ≤5 个，去 `#` 去空白 | 工具层规整 |
| 状态 | `indexed/archived/broken/incomplete` | meta 注释记录 |

---

## 七、状态机

```
draft → indexed → archived
   ↓           ↑
incomplete     broken
```

- `draft → indexed`：writeEntry 四步成功
- `indexed → archived`：40KB 归档成功并留指针
- `indexed → incomplete`：明细五区块缺项（手写文件），rebuild 标记
- `broken → indexed`：rebuild 修复（索引删了→重建；明细删了→标 broken）
- `indexed → indexed`：挪分类后 rebuild 刷新地址

---

## 八、边界与异常场景

| 编号 | 场景 | 预期行为 |
|------|------|----------|
| E1 | 摘要超 100 字 | 工具拒绝，提示压缩重写 |
| E2 | 同分钟两次写入 | slug 加 `-2`…`-100`，超限放弃 |
| E3 | 明细被手动删除 | 检索 404 → rebuild 时标 broken |
| E4 | 序号断档 | max+1，不报错 |
| E5 | 磁盘只读 | writeEntry 抛错→队列告警，不阻塞对话 |
| E6 | 路径含 `../` | validateCategory 拒绝 |
| E7 | 无实质内容 | 协议约定不调用工具 |
| E8 | README 达 40KB | enforceArchive 自动归档 |
| E9 | 用户要求改分类 | 挪文件→memory_rebuild |
| E10/11 | 分类名非法/超 3 层 | 工具层拒绝 |
| E13 | 清空上下文后"继续上次" | pre-step 提醒 + AI 读索引 + L1 |
| E14 | 索引被清/损坏 | memory_rebuild 从明细 meta 重建 |
| E15 | 用户"清空记忆库" | 列清单→确认→删→rebuild |
| E16 | 首次使用无索引 | ensureWorkspace 落盘骨架，首写自动创建 |
| E17 | turn/end 事件缺失 | 8s 兜底定时器落盘 |
| E18 | 写入中途失败 | 回滚：撤索引、删明细、告警 |

---

## 九、如何测试（在 DSH Web GUI 中）

1. 确认 profile = `desktop`
2. 打开工作区 `G:\dsh-recall`
3. 新建对话，第 1 步应显示 `[dsh-memory] 记忆索引已就绪...` 提醒
4. 对话：`你：帮我写个快速排序` → `AI：[生成代码]` → `你：记住这个实现`
5. AI 应调用 `memory_write`，回复"已排队：..."
6. 轮次结束后检查 `G:\dsh-recall\memory\` 是否出现明细文件和 `memory/README.md` 新条目 `[0001]`
7. 新对话说"继续上次的"，AI 应读取 `memory/README.md` 并 L1 检索恢复上下文

### 单测

```bash
cd G:\dsh-recall
node --test tests/store.test.js   # 13 项
```

> 注意：Windows DSH 沙箱下 `node --test` 可能因 `EPERM` 无法创建临时目录，需在允许文件写入的环境中运行。

---

## 十、待办与优化建议

### 立即待办
- [ ] 在 DSH Web GUI 中完成端到端闭环验证（memory_write 落盘、memory_rebuild 重建、冷启动恢复）
- [ ] 检查 DSH 控制台日志中是否有 `[dsh-memory-plugin] ...` 相关消息
- [ ] 若 `memory_write` 显示 "unknown tool"，确认 profile 为 desktop 且插件已启用

### 优化建议（节省 token）

| 优先级 | 改动 | 预估节省 | 风险 |
|--------|------|----------|------|
| P0 | **新增 `transcriptLevel`（full/brief/none）控制对话原文保留程度**。TRANSCRIPT_MAX_CHARS 从 200K 降至 20K，`full` 模式保留 ≤20K，`brief` 保留前 2K 并标注，`none` 完全不记录原文。每条明细平均可省 10K-150K 字符。 | 每条明细省 10K-150K 字符；每会话节省显著 token | 需更新冷启动提醒与协议文档，用户需知晓 Level 选择影响 |
| P1 | 压缩注入协议 `memory-protocol.md` 至 ≤300 字 | 每会话省 ~1.6K token | 用户需看 docs 了解详细协议 |
| P2 | 冷启动提醒精简（lib/index.js COLD_START_HINT） | 每会话省 ~60 字 | 无 |
| P3 | 索引紧凑模式（近期条目只保留 5 字段） | 每条省 ~60 字 | 检索信息略减 |
| P4 | 归档阈值降至 20KB | 活跃区更小，L1 检索更快 | 归档更频繁 |

**最推荐先做 P0**，收益最大且改动局限——在 `memory_write` 时通过 `transcript_level` 参数控制对话原文保留级别。

---

## 十一、已知问题

1. `npm test` 在 DSH Windows 沙箱下会因 `EPERM` 失败（无法创建临时目录），需在普通 Node 环境运行。
2. `memory_write` 仅在 DSH host 的 `tools` 服务下可用，无法在纯 Node 脚本中直接调用。
3. 当前 `memory/README.md` 已手工创建为索引骨架，首次真实写入后会被 `ensureWorkspace` 覆盖为标准骨架。
4. `tests/store.test.js` 的 `writeEntry` 测试未提供 `transcript` 参数，实际落盘时对话原文捕获依赖 `session.snapshotEvents()`，未在单测中全覆盖。

---

## 十二、联系与协作

- 仓库：`https://github.com/ALGBQ/dsh-recall.git`
- 本地路径：`G:\dsh-recall`
- 主要维护文件：`lib/index.js`、`lib/store.js`、`protocol/memory-protocol.md`
