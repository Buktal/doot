# Doot

Doot 在工作区内组织由 Agent 执行的对话。

## 术语

- **Provider** 指一种 Agent 运行时，如 Claude Code、Codex、OpenCode 或 Pi。

- **Provider 实例** 指某个 Provider 的连接方式、运行配置和账号上下文。同一 Provider 可以有多个实例。

- **线程** 指 Doot 管理的持久对话。线程在执行时绑定一个 Provider 实例的原生会话，切换实例后可保留历史绑定。

- **原生会话** 指 Provider 管理的对话及其历史。Doot 通过所属实例与原生标识定位会话。

- **轮次** 指线程内从一次提交或 Provider 发起的继续执行到产生终态的过程。

- **交互请求** 指原生会话发起的待用户处理事项，包括工具审批、选择题和文本输入。

- **Doot 安装目录** 指一次安装中存放 Doot 程序和随包资源的目录。

- **Doot 用户数据目录** 指某个系统用户的 Doot 持久数据所在的目录，包括线程历史和应用设置。

- **Doot 启动就绪** 指首屏已完成渲染并确认可以与桌面宿主通信。

- **Doot 错误编号** 指一次故障的诊断标识。同一次故障在界面、宿主和本地日志中共用该编号。

- **契约（contracts）** 指 Rust 与前端共享的 TS 类型层：ts-rs 从 `provider-api` 与 Runtime 生成，经 `@doot/contracts` 包（`core/bindings`，目录名为 ts-rs 默认输出目录）消费，事实来源在 Rust。
