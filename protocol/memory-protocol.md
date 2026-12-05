# 记忆协议 v2

红线（代码强制）：不上云｜只走工具写｜索引≤40KB自动归档｜原子写失败回滚｜路径不出 memory/

不依赖上下文；禁止臆造历史，需要就回读文件；README 禁手改。

**冷启动**：读 memory/README.md。提历史→按「地址」开明细；新话题只看概览。

**写**：每轮实质内容结束调一次 memory_write——category/slug/summary(≤100字,禁截断)/可选 tags、code_changes、decisions、todos、transcript_level(full|brief|none)。问候与重复轮不写；说"记住"必写；原文插件捕获，禁复述。

**查**：L1 只查活跃区，按分类/slug/摘要/标签匹配，1~3条开明细，0如实说无，>3列候选。L2 仅用户要修BUG/追溯/点名归档时查 archive/README-*.md，取1~2条即弃。

**维护**：清库二次确认；挪分类先移文件再重建；索引明细不一致即重建；清上下文文件留存靠冷启动恢复。
