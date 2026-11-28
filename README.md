# dsh 记忆插件

文件式本地记忆插件：给 dsh 桌面端（≥0.2.0）提供跨会话、可清空上下文而不失忆的记忆能力。

- **类型**：提示词注入型，纯文件持久化，无外部依赖、不上云
- **原理**：插件加载时把「记忆协议」注入系统提示词，AI 按协议读写工作区文件
- **开发文档**：[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)

## 它做什么

- 每轮对话自动写一条 ≤100 字摘要到工作区 `README.md` 索引，附指向明细文档的相对地址
- 明细按「时间 / 对话原文 / 代码变更 / 决策记录 / 待办」五区块记录在 `memory/<分类>/` 下，分类由 AI 当场判断，无需人工预设
- 上下文可随时清空，靠「读 README + 按需读明细」冷启动恢复
- 索引超过 40KB 自动归档最旧一半，原位留指针；归档记录默认不检索，仅修 BUG / 追溯历史时才查

## 安装

要求 dsh ≥ 0.2.0（`engines.dsh: >=0.2.0 <0.3.0`，安装时校验）。

```bash
# GitHub
dsh plugin --profile desktop add github:<user>/dsh-memory-plugin

# AtomGit
dsh plugin --profile desktop add atomgit:<user>/dsh-memory-plugin
# 或
dsh plugin --profile desktop add https://atomgit.com/<user>/dsh-memory-plugin.git
```

GUI 安装：`设置 → 插件 → 添加插件 → 粘贴仓库地址`。

插件安装后位于 `~/.dsh/profiles/desktop/`（Windows：`%USERPROFILE%\.dsh\profiles\desktop`）。

无需 `npm publish`，仓库即插件包。

## 首次使用自检

1. 安装插件，重启 dsh，日志出现 `[dsh-memory-plugin] loaded`
2. 进行一次有实质内容的对话 → 检查工作区是否生成 `memory/<分类>/xxx.md` 与 README 条目
3. 检查明细五区块齐全
4. 清空上下文 → 说"继续上次的" → 验证冷启动读 README 并 L1 命中
5. 连续 10 轮对话，统计漏记率；漏记率 >10% 需评估升级为工具型插件（提供带锁的原子写入工具）

## 工作区结构

插件运行后会在你的工作区生成：

```
<工作区根>/
├── README.md            # 主索引（分层，≤40KB）
└── memory/              # 记忆根（硬边界）
    ├── _TEMPLATE.md
    ├── <分类>/           # AI 自定，≤3 层，名称 ≤16 字符，无空格
    │   └── YYYY-MM-DD_HHmm_<slug>.md
    └── archive/
        └── README-YYYYQn.md
```

## 常用指令（对 AI 说）

| 你说 | AI 做 |
|------|------|
| "继续上次 / 上次聊到哪了" | 冷启动读 README，L1 检索恢复 |
| "记住…… / 记录一下 / 存档" | 强制写入本轮记忆 |
| "查很久以前 / 追溯这个 BUG" | 解锁 L2 归档检索（平时 AI 不得主动读归档） |
| "清空上下文" | 只清上下文，文件保留，靠冷启动恢复 |
| "清空记忆库" | 列清单 → 二次确认 → 可先归档再删 → 重建空 README |
| "把 X 挪到 Y 分类" | 重组分类，原子移动并更新地址 |

## 隐私与边界

- **纯本地**：所有记忆只存工作区磁盘，不上云
- **路径安全**：写入路径限制在 `memory/` 内，拒绝 `../`，分类名无空格
- 已知风险与限制见[开发文档第 15 节](docs/DEVELOPMENT.md)

## License

MIT
