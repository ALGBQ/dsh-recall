# dsh 记忆插件 · 开发文档

**版本**：v2.0
**类型**：dsh 插件（工具 + 事件型，纯文件持久化）
**宿主**：DeepSeek 桌面端（dsh）≥ 0.2.0
**运行方式**：注入协议 + 注册 `memory_write`/`memory_rebuild` 工具 + `session/event` 轮次落盘
**持久化**：本地文件（`memory/README.md` 索引 + `memory/<分类>/` 明细库）

---

## 1. 项目目标

为 dsh 提供跨会话、可清空上下文而不失忆的本地记忆能力：

- 每轮对话 AI 只产出 ≤100 字摘要调用 `memory_write`，其余全部由代码完成
- 对话原文由插件从会话事件流捕获（v1 需模型重述全文，v2 零复述成本）
- 上下文可随时清空，靠「读索引 + 按需读明细」冷启动恢复
- 归档记录默认不检索，仅用户要求修 BUG / 追溯历史时才查

v0.1 是纯提示词注入型（AI 手写文件）；v0.2 把写入、序号、计数、归档全部代码化，
漏记率与原子性不再依赖模型自觉（消除 v1 的 R1/R3/R5 高风险项）。

---

## 2. 目录结构

### 2.1 插件包（仓库）

```
dsh-recall/
├── package.json            # 插件元数据 + dsh.bundle 声明
├── cordis.patch.yml        # Bundle Patch 声明
├── lib/
│   ├── index.js            # 主入口：协议注入 + 工具注册 + 事件钩子 + 写入队列
│   └── store.js            # 确定性记忆引擎：脚手架/原子写入/索引/归档/重建（无宿主依赖）
├── protocol/
│   └── memory-protocol.md  # 记忆协议 v2（注入系统提示词，仅保留模型职责）
├── templates/              # 人类可读参考模板（运行时由 store.js 内置常量落盘）
│   ├── README.md
│   └── _TEMPLATE.md
├── tests/
│   └── store.test.js       # node --test，13 项
├── README.md               # 面向用户
└── LICENSE
```

### 2.2 用户工作区（插件运行时生成）

```
<工作区根>/                  # 取 session.header.cwd，兜底 process.cwd()
└── memory/                  # 记忆根（硬边界，红线5）
    ├── README.md            # 记忆索引（≤40KB 字节，代码维护，禁手改）
    ├── _TEMPLATE.md
    ├── <分类>/               # AI 自定，≤3 层，≤16 字符/段，无空格
    │   └── YYYY-MM-DD_HHmm_<slug>.md
    └── archive/
        └── README-YYYYQn.md
```

> v0.2 变更：索引从工作区根 `README.md` 移入 `memory/README.md`。
> 原因：① v1 索引在根目录与红线5「路径不出 memory/」自相矛盾；② dsh 会读项目
> README 作项目概览，混入记忆条目会污染上下文。

---

## 3. 插件文件说明

### 3.1 `package.json`

`dsh.bundle.patch` 指向 `cordis.patch.yml`（dsh 识别插件的核心凭据）；
`engines.dsh` 声明兼容版本；`scripts.test` 为引擎测试。

### 3.2 `cordis.patch.yml`

```yaml
- insert:
    - id: memory-plugin
      name: dsh-memory-plugin
```

### 3.3 `lib/index.js`（入口）

职责：读协议 → 注入 systemPrompt → 注册工具 → 挂事件钩子 → 管理写入队列。

- `export const inject = ['systemPrompt']`：**必须**，否则激活报
  `cannot get property "systemPrompt" without inject`（cordis 受保护服务机制）
- `ctx.inject(['systemPrompt'], scope => …)`：`sp.section({name, order: getSectionOrder('HARNESS_IDENTITY')-1000, text, interpolate:false})`
- `ctx.inject(['tools'], scope => …)`：单独注入，tools 缺失只告警不拖垮协议注入
- `ctx.on('session/event', …)`：`event.type === 'turn/end'` → drain 写入队列
- `ctx.on('session/disposed', …)`：会话销毁前冲刷队列
- `ctx.on('agent/pre-step', …, {prepend:true})`：每会话第 1 步注入冷启动提醒
  （`memory/README.md` 不存在则跳过，零开销）
- 写入队列：工具调用只校验+排队（<1ms），`turn/end` 落盘（红线4）；
  8s 兜底定时器应对 turn/end 事件缺失；promise 链串行化防并发交叉

### 3.4 `lib/store.js`（引擎，无宿主依赖，可独立测试）

| 函数 | 职责 |
|------|------|
| `ensureWorkspace` | 脚手架：memory/、archive/、模板、索引骨架（幂等） |
| `normalizeArgs` | 校验+规整：分类（红线5）、slug、摘要 ≤100 字、标签 ≤5 |
| `writeEntry` | 原子写入：明细→回读校验五标题→索引追加→计数→40KB 归档，失败回滚 |
| `renderTranscript` | 从 session 事件流提取 [User]/[Assistant]/[Tool call] 原文 |
| `enforceArchive` | 字节数 >40KB → 最旧一半入 `archive/README-YYYYQn.md` + 指针块 |
| `rebuild` | 扫描明细 meta 注释重建索引；归档指针从归档文件反推 |
| `parseIndex`/`serializeIndex` | 索引解析/序列化，`---` 分隔线视为结构噪音，外来行原样保留（R6） |

明细文件头部带机器元数据（`memory_rebuild` 重建索引的依据）：

```html
<!-- dsh-memory:{"v":2,"seq":7,"cat":"设计","slug":"x","summary":"…","tags":[],"status":"indexed","time":"YYYY-MM-DD HH:mm","sid":"会话id","turn":3} -->
```

### 3.5 `protocol/memory-protocol.md`

v2 协议只保留模型职责：冷启动、写入判定、L1/L2 检索、维护流程。
原子写入/序号/计数/归档规则已移入代码，协议体积约为 v1 的 1/3。

---

## 4. 记忆协议 v2 全文

见 [`../protocol/memory-protocol.md`](../protocol/memory-protocol.md)（单一事实源，不再在文档内复制）。

---

## 5. dsh / cordis 宿主 API 契约（实测，v0.2 确认）

以下接口均从同 profile 的 `@zilliz/memsearch-dsh` 0.1.10 与 `dsh-ops` 0.5.5 实测代码确认：

| API | 形状 | 用途 |
|-----|------|------|
| `export const inject` | `string[]`（服务名） | 声明依赖的受保护服务 |
| `ctx.inject(names, cb)` | cb 收到已解锁 scope | systemPrompt / tools 访问 |
| `ctx.systemPrompt.section` | `{name, order, text, interpolate}` | 协议注入，order 用 `getSectionOrder('HARNESS_IDENTITY')-1000` |
| `ctx.tools.register` | `{name, description, parameters(JSONSchema), execute(args, exec)}` | 工具注册；返回值 JSON 序列化给模型 |
| `exec.agent.session` | `{id, header:{cwd}, snapshotEvents()}` | 工具执行上下文 → 会话与工作区 |
| `ctx.on('session/event')` | `(session, event)`，`event.type` ∈ `turn/start` \| `turn/end` \| `user/message` \| `assistant/message` \| `tool/call` | 轮次事件流；`turn/end` 的 `event.data.turn` 为轮号 |
| `ctx.on('agent/pre-step')` | `async ({agent, step, signal}, next)`，返回 `{kind, messages}` 可追加消息，选项 `{prepend:true}` | 步前注入 |
| `ctx.on('session/disposed')` | `(session)` | 会话销毁 |
| session 事件提取原文 | `user/message`: `data.source.kind==='user'` + `data.content[].text`；`assistant/message`: `data.message.content[].text`；`tool/call`: `data.name` | 对话原文捕获（参照 memsearch `renderTurn`） |

未知事件名注册无害（永不触发）；`session.snapshotEvents()` 失败回退 `session.events`。

---

## 6. 数据契约与校验规则

| 字段 | 规则 | 违规处理 |
|------|------|----------|
| 序号 | 4 位零填充，全局递增（跨归档不复用） | 取 max+1，代码生成 |
| 时间戳 | `YYYY-MM-DD HH:mm`，本地时区 | 代码生成，格式恒定 |
| slug | `^[a-z0-9][a-z0-9-]{0,29}$` | 工具层拒绝，模型修正重试 |
| 分类 | ≤16 字符/段，≤3 层，无空格与 `\/:*?"<>|` | 工具层拒绝 |
| 摘要 | ≤100 字符（按字符计） | 超长拒绝并提示压缩重写，禁截断（E1） |
| 地址 | `memory/<分类>/<文件>`，相对工作区根 | 由已校验字段拼装，不可逃逸 |
| 标签 | ≤5 个，去 `#` 去空白 | 工具层规整 |
| 状态 | `indexed/archived/broken/incomplete` | meta 注释记录，rebuild 依赖 |

---

## 7. 状态机

`draft / indexed / archived / broken / incomplete`

- `draft → indexed`：writeEntry 四步成功
- `indexed → archived`：40KB 归档成功并留指针
- `indexed → incomplete`：明细五区块缺项（手写文件），rebuild 标记，下轮补写
- `broken → indexed`：rebuild 修复（索引删了→重建；明细删了→标 broken 提示）
- `indexed → indexed`（重组）：挪分类后 rebuild 刷新地址

与 v1 差异：状态由代码判定（meta 注释 + 文件存在性），不再依赖 AI 自查。

---

## 8. 边界与异常场景

| 编号 | 场景 | 预期行为（v2 实现位置） |
|------|------|--------------------------|
| E1 | 摘要超 100 字 | 工具拒绝，提示压缩重写（store.validateSummary） |
| E2 | 同分钟两次写入 | slug 加 `-2`…`-100`，超限放弃并告警 |
| E3 | 明细被手动删除 | 检索 404 → rebuild 时缺失→标 broken 提示 |
| E4 | 序号断档 | max+1，不报错 |
| E5 | 磁盘只读 | writeEntry 抛错→队列告警，不阻塞对话 |
| E6 | 路径含 `../` | validateCategory 拒绝（红线5，测试覆盖） |
| E7 | 无实质内容 | 协议约定不调用工具 |
| E8 | README 达 40KB | enforceArchive 字节数判定→自动归档（测试覆盖） |
| E9 | 用户要求改分类 | 挪文件→memory_rebuild |
| E10 | 分类名非法 | 工具层拒绝 |
| E11 | 分类超 3 层 | 工具层拒绝 |
| E12 | 近似重复分类 | 仍由 AI 判断（复用优先写进协议） |
| E13 | 清空上下文后"继续上次" | pre-step 提醒 + AI 读索引 + L1 |
| E14 | 索引被清/损坏 | memory_rebuild 从明细 meta 重建（测试覆盖） |
| E15 | 用户"清空记忆库" | 协议 §4：列清单→确认→删→rebuild |
| E16 | 首次使用无索引 | ensureWorkspace 落盘骨架，首写自动创建 |
| E17 | turn/end 事件缺失 | 8s 兜底定时器落盘（index.js） |
| E18 | 写入中途失败 | 回滚：撤索引、删明细、告警（测试覆盖） |

---

## 9. 五条红线 → 代码落点

| 红线 | v1 状态 | v2 落点 |
|------|---------|---------|
| 1 纯本地不上云 | 协议约束 | 无网络代码，结构保证 |
| 2 索引 ≤40KB | AI 自觉 | `store.enforceArchive`（字节判定，测试覆盖） |
| 3 原子写入 | AI 自觉 | `store.writeEntry`（明细→校验→索引→计数→回滚，测试覆盖） |
| 4 写入不阻塞 | AI 自觉（无法调度） | 工具排队 + `turn/end` 落盘 + 8s 兜底 |
| 5 路径不出 memory/ | 协议约束 | `store.validateCategory` + 地址拼装自校验字段（测试覆盖） |

---

## 10. 安装与发布

```bash
dsh plugin --profile desktop add github:ALGBQ/dsh-recall
# 或 AtomGit / https 仓库地址；GUI：设置 → 插件 → 添加插件
```

无需 `npm publish`，仓库即插件包。升级：重跑 add 命令或 GUI 更新后重启 dsh。

---

## 11. 首次使用自检

1. 日志出现 `[dsh-memory-plugin] tools registered` 与 `[dsh-memory-plugin] loaded`
2. 有实质内容对话一轮 → `memory/<分类>/xxx.md` 与 `memory/README.md` 条目生成
3. 明细五区块齐全、对话原文自动捕获
4. 清空上下文 → "继续上次的" → AI 读 `memory/README.md` 并 L1 命中
5. `npm test` 全绿（13 项）

---

## 12. 效果数据（v1 实测口径，v2 只降不升）

| 规模 | 上下文累积方案 | 本方案 | 节省 |
|------|----------------|--------|------|
| 50 轮·峰值上下文 | 5.0 万 token | 0.85 万 | 83% |
| 50 轮·累计 token | 127.5 万 | 30.7 万 | 76% |
| 200 轮·峰值上下文 | 20 万 | 1.45 万 | 93% |
| 200 轮·累计 token | 2010 万 | 202 万 | 90% |

v2 相对 v1 再省两块：① 每轮不再重述对话原文（v1 明细"对话原文"靠模型输出，
长回复时输出 token 翻倍，v2 为零）；② 协议从 ~2K token/轮 瘦身到 ~0.8K/轮。
短对话拐点仍在第 2 轮左右（协议+摘要成本固定）。

---

## 13. 已知风险与限制

| 编号 | 风险 | 等级 | 缓解 |
|------|------|------|------|
| R1 | AI 不调工具（漏记） | 低（原高） | 协议 + pre-step 提醒双保险；工具调用失败即时反馈模型 |
| R2 | 多会话并发写 | 低 | 单会话队列串行；跨会话极端并发仍可能序号冲突（重读 max+1 兜底） |
| R3 | 文件系统无事务 | 低（原高） | 代码管线 + 快照回滚 + 测试覆盖；最坏标 broken 不静默丢数据 |
| R4 | L2"用完即弃" | 中 | 仍靠提示词约束（协议 §3） |
| R5 | 40KB 判定 | 已消除 | 字节数由代码判定 |
| R6 | 用户手改索引 | 低 | `---` 分隔线视为噪音；外来行原样保留；rebuild 可随时重建 |
| R7 | 满载冷启动成本 | 中 | 40KB ≈ 数百条；如感知过大可在 store.REDLINE_MAX_INDEX_BYTES 降阈值 |
| R8 | dsh 宿主 API 变更 | 中 | 第 5 节契约表为对账基准；tools 缺失仅降级告警，协议注入不受影响 |
| R9 | transcript 捕获失败（事件流格式变更） | 中 | 明细写"（本轮对话原文未能捕获）"，其余区块不受影响 |

---

**文档结束。** 引擎改动先跑 `npm test`；宿主接口对账见第 5 节。
