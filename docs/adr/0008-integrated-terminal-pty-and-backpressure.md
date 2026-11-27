# Rust 托管终端会话、背压重同步与 xterm.js 纯视图边界

状态：已接受，作为第 15 步「内置终端」的架构决策依据，衔接 [ADR 0003](0003-local-data-ownership.md)、[ADR 0006](0006-composer-attachments-permissions-and-write-lease.md) 与 [ADR 0007](0007-workspace-browser-and-local-git.md)。

第 15 步为工作区引入显式交互式 PTY 终端，需同时满足跨工作区切回保活、高频输出不阻塞对话流、明确容量与并发上界、退出码可见以及关闭终端与退出应用时零孤儿进程。

因此确立三项跨层架构决策（底层会话模型与流控以 T3Code 为首要基准，视觉布局、抽屉形态与令牌以 ZCode 为首要基准）：

- **Rust 侧独占 `终端会话` 生命周期与进程树回收**：在与 Tauri 解耦的 `core/src/terminal/` 中基于 Rust `portable-pty` 管理全部 PTY 会话（状态机为 `starting | running | exited(exitCode, exitSignal) | error`），前端仅作为视图按需 `attach` / `detach`，不再把 PTY 归属绑定在 React 组件挂载期（避开 ZCode `stashDiv` DOM 搬移与双路径漂移包袱）。会话按 `工作区` 归属并经 `工作区路径边界` 校验启动 `cwd` 有效，不受 Agent `写租约` 阻塞。强制实施显式并发上限（单工作区最多 4 个终端标签、全局最多 8 个活跃 PTY，超限拒收并提示，绝不自动终止旧终端）；全部 PTY 子进程纳入 OS 校验的进程树回收（Windows `KILL_ON_JOB_CLOSE` Job Object / Unix 独立进程组），并在桌面安全退出链路与 15 秒总预算看门狗中全量清理。
- **10,000 行 / 4 MiB 安全滚动缓冲与慢消费溢出重同步**：Rust 侧为每条 `终端会话` 维护纯内存环形滚动历史（不落 SQLite 或磁盘，重启后按需显式新建，遵守 ADR 0003），上限为 10,000 行或 4 MiB UTF-8 先到即淘汰最旧输出，裁剪时对齐 UTF-8 码点边界并跳过被切开的 CSI/OSC 控制序列。独立读线程按微批（约 4–8 ms）合并 ConPTY / PTY 输出；单订阅者输出队列设 256 KiB 未决上限，慢消费触发溢出时清空积压并通知前端进入重连态拉取最新有界快照重同步，确保终端洪泛输出绝不拖慢 Agent 对话流或打爆 WebView 内存。前端重放快照期间静默屏蔽 `onData` 回写，避免历史中的设备查询序列向活跃提示符写入乱码。
- **底部可拖拽抽屉与 `@xterm/xterm` 纯视图（不预埋输入法补丁）**：终端以主工作区底部可拖拽抽屉呈现（`Mod+J` 与顶栏开关，复用 `shadcn Resizable`，与右侧「文件 / 变更」面板正交并排），标签沿用稳定编号，收起抽屉保活、关标签终止 PTY、进程退出后保留输出并展示退出码与「重启 / 关闭」。渲染层按既定前端选型采用 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links`（不引入 T3Code 的自研 `libghostty-vt` WASM 渲染层），全套背景/前景/光标/选区与 ANSI 16 色收口至 `apps/desktop/ui/App.css` 语义令牌；拖拽调高做节流去重与串行 resize IPC，且**不预埋** ZCode 面向旧版 xterm 的 Windows `textarea` 输入法兜底补丁或 PowerShell 重绘字符替换，仅遵守 `DESIGN.md` 既有 `isComposing || keyCode === 229` 快捷键让位，后续按实机验收结论决定是否按需修补。

## 权衡与后果

- 选用 Rust `portable-pty` 替代 `node-pty` 避免了跨平台 Node 原生插件打包与 ABI 维护成本，并使 `core/tests/` 可直接针对真实 PTY 验收上界、退出码与进程回收；代价是 Windows ConPTY 与 Unix PTY 的退出码/中断细节须在 Rust 封装层统一吸收与实测。
- 默认终端 Shell 采用「`DOOT_TERMINAL_SHELL` 环境变量 > `settings.json` 可选 `terminalShell`（v4 向后兼容字段）> 平台自动探测」三级解析，兼顾开箱即用与用户自选 Shell（如 Git Bash / `pwsh` / `zsh`），且不触发破坏性配置迁移。
- 终端输出仅驻留宿主运行期内存而不跨重启持久化，简化了存储与隐私边界；本步退出应用时直接限时回收终端进程树，将活跃终端纳入退出确认弹窗延至第 26 步「完整退出、数据灾备恢复与卸载」统一接入。
