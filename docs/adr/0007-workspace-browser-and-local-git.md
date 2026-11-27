# 工作区文件边界、本机 Git CLI 协同与统一 CodeView 渲染

状态：已接受，作为第 14 步「文件浏览、Diff 与 Git 本地操作」的架构决策依据，衔接 [ADR 0001](0001-use-user-agent-cli.md)、[ADR 0003](0003-local-data-ownership.md) 与 [ADR 0006](0006-composer-attachments-permissions-and-write-lease.md)。

第 14 步为单机工作台引入文件树、只读预览、Git 变更查看与本地分支/暂存/提交闭环，同时须在安全边界、大目录/大 Diff 性能、外部切分支一致性及并发写保护四个维度保持长期可维护性。

因此确立三项跨层架构决策（视觉布局与交互形态以 ZCode 为首要基准，底层进程、状态刷新与渲染机制择优采纳 T3Code 与 ZCode 的成熟实践）：

- **单一 `工作区路径边界` 与 8 MiB 只读预览硬上界**：所有本地文件访问（`@` 工作区引用、文件树目录懒加载、路径搜索与只读预览，并延续至第 18 步文件编辑）统一收口至 Rust 侧单一路径校验模块，强制 `realpath` 归属当前物理工作区并拦截绝对路径、路径穿越、越界/成环符号链接与 `.git` 元数据（含 Windows NTFS 尾点/尾空格、ADS 与 `GIT~1` 短名）。单文件与单文件 Diff 预览统一执行 8 MiB 硬上界，采用流式限量读取与容忍截断尾字节的 UTF-8 / NUL 二进制判定；超过 8 MiB 时截取安全前段纯文本（首 256 KiB）并提示经系统默认应用打开，不引入 PDF/Office 重型预览依赖。
- **本机 `git` CLI 子进程执行、按文件暂存与写租约互斥**：不引入 `libgit2`/`gix` 等原生仓库库，全部 Git 读写统一经子进程调用本机 `git` CLI，自动继承用户 `.gitconfig`、钩子与仓库格式（含 linked worktree），并强制清理继承的 `GIT_DIR`/`GIT_WORK_TREE` 等环境变量，追加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与防用户配置干扰的 `git diff` 护栏参数（`diff.suppressBlankEmpty=false`、`--no-ext-diff`、`--no-textconv`、`--src-prefix=a/`、`--dst-prefix=b/`）。本步与 ZCode/T3Code 保持一致，仅提供按文件暂存/取消暂存（不做按区块暂存），混合暂存与未暂存改动下 `stagedOnly` 子集提交通过临时 `GIT_INDEX_FILE` 精确提交而不污染工作区或其余暂存项。Git 只读随时放行；本地 Git 写操作按物理仓库串行防 `index.lock` 冲突，且与 ADR 0006 的 `写租约` 互斥——活跃 Agent 写入轮次期间拦截本地 Git 写操作并给出清晰提示。外部变更同步由 Rust 侧 `notify` 精准监听 `git_dir` / `common_dir` 元目录（300ms 防抖，忽略 `objects/`、`logs/`、`*.lock`），叠加窗口获焦、轮次终态与手动刷新；文件树则按展开目录懒加载并仅监听已展开目录。
- **统一 `@pierre/diffs` `<CodeView>` 与 `highlights` WASM 词法引擎**：代码只读预览与文件 Diff 统一复用已安装的 `@pierre/diffs` `<CodeView>`（`type: "file"` / `type: "diff"`），启用 T3Code 验证的 `preferredHighlighter: "highlights"` 与共享 `WorkerPoolManager`（2–6 线程，空闲 30 秒自动回收，`tokenizeMaxLineLength: 1_000`）；超过高行数阈值的单文件或 Diff 通过 `tokenizeMaxLength: 0` 关闭语法高亮而保留同一虚拟化视图，无需维护额外的轻量手写 Diff 渲染器。

## 权衡与后果

- 相比引入 `libgit2` 嵌入式库，调用本机 `git` CLI 依赖用户已安装 `git`（无 `git` 时优雅降级为纯文件浏览与明确提示），但零 C-FFI 跨平台构建风险，且与用户终端内的 `git` 行为、hooks、autocrlf 及 worktree 语义保持完全一致。
- 放弃按区块（Hunk）暂存并聚焦按文件暂存后，本地提交语义、后端命令面与前端 Diff 视图都显著简化，与 ZCode/T3Code 保持一致，并在路线图第 14 步同步更新为权威范围。
- 采用 `<CodeView>` + `highlights` 统一承接代码预览与 Diff 后，避免了 ZCode 旧 `MultiFileDiff` 整文件同步比对与 Shiki JS 正则 OOM 的历史包袱，也为后续行级批注与第 18 步文件编辑保留平滑演进路径。
