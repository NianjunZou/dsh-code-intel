# `@pianner/dsh-code-intel`（代码智能）

面向 DeepSeek Harness 的**免 RAG、Java 优先**双层代码语义引擎，专为多会话并发切换多个仓库 / Git worktree 的场景设计。

## 核心能力

- **开不开 OpenIDEA 全天候可用**：OpenIDEA 运行且信任当前 worktree 时零内存复用其活索引；OpenIDEA 未开或进入新 worktree 时自动切换至本地 L1 符号图 + 受控 headless LSP 池（`jdtls` / `gopls` / `tsgo` / `clangd`）。
- **毫秒级实时感知外部改盘**：每次查询前通过 Git 状态与文件时间戳做增量同步，确保并发子智能体改盘或切换分支后立刻拿到最新行号与签名。
- **Java 多模块一等公民支持**：识别 Maven `pom.xml` 模块边界、FQN 与 `import` 消歧、`extends`/`implements` 多跳继承树、生产/测试调用隔离、`ast-grep` 结构匹配、MyBatis XML 关联以及 `jdtls` 持久化 `-data` 缓存 + Lombok 自动注入。
- **默认自动启用 + 低内存自动降级**：内置默认激活 `code_intel` 的模型引导与 `javaLspMode: "auto"`，在可用内存充足时自动启用 OpenIDEA / 受控单实例 `jdtls`；当可用内存低于阈值（默认 `2048 MB` / `15%`）时自动跳过重型 JVM 并秒级退回 L1 符号图 + `ast-grep`，闲置 10 分钟自动回收，支持设置页一键查看与释放。
