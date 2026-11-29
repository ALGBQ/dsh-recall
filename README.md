# dsh 记忆插件

文件式本地记忆插件：给 dsh 桌面端（≥0.2.0）提供跨会话、可清空上下文而不失忆的记忆能力。

- **类型**：工具 + 事件型，纯文件持久化，无外部依赖、不上云
- **原理**：插件注入精简协议 + 注册 `memory_write` / `memory_rebuild` 工具；AI 每轮只产出一句摘要调工具，明细/索引/归档全部由代码完成
- **开发文档**：[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)

## 它做什么

- AI 每轮结束调一次 `memory_write`（≤100 字摘要 + 可选标签/决策/待办），**对话原文由插件从会话事件流自动捕获**，模型零复述成本
- 轮次结束（`session/event` 的 `turn/end`）后代码落盘：明细→校验→索引→计数，失败回滚，不阻塞对话
- 明细按「时间 / 对话原文 / 代码变更 / 决策记录 / 待办」五区块存于 `memory/<分类>/`，分类由 AI 当场判断
- 索引 `memory/README.md` 由代码维护：序号、恢复指引计数、近期 30 条完整块 + 早期单行压缩
- **索引超 40KB（按字节判定）自动归档最旧一半**到 `memory/archive/`，原位留指针
- 每会话第 1 步注入一行冷启动提醒（无记忆的工作区零开销）
- 索引损坏 / 清空 / 挪分类后，`memory_rebuild` 扫描明细一键重建

## v0.1 → v0.2 变化

- 写入从「AI 手写文件」升级为「工具 + 代码落盘」：漏记、原子性、40KB 判定不再依赖 AI 自觉（原 R1/R3/R5 风险消除）
- 记忆索引从工作区根 `README.md` 移入 `memory/README.md`：不再覆盖项目自身的 README（旧版索引放根目录与红线5「路径不出 memory/」自相矛盾）
- 协议瘦身为 v2（机械规则移入代码），系统提示词开销约减半
- 老用户迁移：旧根目录 `README.md` 索引不会自动搬入；明细文件仍在，把旧索引条目手工挪到 `memory/README.md` 或直接 `memory_rebuild` 重建（重建以明细为准，旧摘要会标 incomplete）

## 安装

要求 dsh ≥ 0.2.0（`engines.dsh: >=0.2.0 <0.3.0`，安装时校验）。

```bash
# GitHub
dsh plugin --profile desktop add github:ALGBQ/dsh-recall
# 或
dsh plugin --profile desktop add https://github.com/ALGBQ/dsh-recall.git

# AtomGit 同理
dsh plugin --profile desktop add atomgit:<user>/dsh-memory-plugin
```

GUI 安装：`设置 → 插件 → 添加插件 → 粘贴仓库地址`。

插件安装后位于 `~/.dsh/profiles/desktop/`（Windows：`%USERPROFILE%\.dsh\profiles\desktop`）。

无需 `npm publish`，仓库即插件包。

## 首次使用自检

1. 安装插件，重启 dsh，日志出现 `[dsh-memory-plugin] tools registered` 与 `loaded`
2. 进行一次有实质内容的对话 → 轮次结束后检查工作区 `memory/<分类>/xxx.md` 与 `memory/README.md` 条目（模型回复里工具返回「已排队」即代表本轮会写入）
3. 检查明细五区块齐全、对话原文已自动捕获
4. 清空上下文 → 说"继续上次的" → 验证 AI 读 `memory/README.md` 并 L1 命中
5. 连续 10 轮对话统计漏记率——v2 写入由协议+工具双保险，若仍漏记请反馈

## 工作区结构

插件运行后会在你的工作区生成：

```
<工作区根>/
└── memory/              # 记忆根（硬边界，红线5）
    ├── README.md        # 记忆索引（≤40KB，代码自动维护，禁手改）
    ├── _TEMPLATE.md
    ├── <分类>/           # AI 自定，≤3 层，名称 ≤16 字符，无空格
    │   └── YYYY-MM-DD_HHmm_<slug>.md
    └── archive/
        └── README-YYYYQn.md
```

## 常用指令（对 AI 说）

| 你说 | AI 做 |
|------|------|
| "继续上次 / 上次聊到哪了" | 冷启动读 memory/README.md，L1 检索恢复 |
| "记住…… / 记录一下 / 存档" | 强制调用 memory_write 记录本轮 |
| "查很久以前 / 追溯这个 BUG" | 解锁 L2 归档检索（平时 AI 不得主动读归档） |
| "清空上下文" | 只清上下文，文件保留，靠冷启动恢复 |
| "清空记忆库" | 列清单 → 二次确认 → 删文件 → memory_rebuild 重建 |
| "把 X 挪到 Y 分类" | 移动明细文件 → memory_rebuild 刷新索引 |

## 隐私与边界

- **纯本地**：所有记忆只存工作区磁盘，不上云
- **路径安全**：写入路径限制在 `memory/` 内，分类名在工具层校验（拒 `../`、空格、非法字符）
- 已知风险与限制见[开发文档](docs/DEVELOPMENT.md)

## 开发

```bash
npm test   # node --test tests/store.test.js（13 项，覆盖写入/回滚/归档/重建）
```

## License

MIT
