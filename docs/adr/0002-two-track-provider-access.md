# 内置精装 Provider 与通用 ACP 接入

状态：已修订（原决策为 4 家原生适配器 + 17 家静态 ACP 目录声明；参考 T3Code 架构改为 5 家精装内置 + 1 个通用 ACP 多实例入口）。

Doot 的 Provider 接入体系分为两类，所有运行时路由均以 **Provider 实例**（而非 Provider 类型）为单位，支持单 Provider 多账号/多连接实例并存：

- **内置精装轨道（5 家）**：
  - **原生协议（4 家）**：Claude Code（SDK 桥接）、Codex（`app-server` stdio）、OpenCode（仅支持 2.x 原生 HTTP/SSE，移除 1.x 双代分支）、Pi（`pi --mode rpc` 与内嵌扩展）。
  - **专属 ACP Flavor（1 家）**：Google Antigravity（`agy`）复用共享 ACP 通信底座，外包独立 Flavor 处理零重复解包探活、全平台路径发现、每实例独立 profile 目录隔离与凭据清洗、4 种认证方式与应用内登录/登出流、模型目录与权限模式映射。
- **通用 ACP 轨道（1 个入口，取代 17 家硬编码静态名单）**：
  - 不再在代码内维护固定厂商声明表，而是提供单一通用 ACP Provider（无默认实例），用户按需创建任意多个实例。
  - 每个实例支持两种来源：**本地自定义命令**（`local`，第 13 步落地，指定可执行文件与参数数组）和 **官方 ACP Registry**（`registry`，第 23 步落地，从官方清单动态发现并按分发方式受管安装）。
  - 通用 ACP 能力采用保守基线并在会话握手（`initialize`）时动态协商，禁止用写死常量虚报能力；不主动为未验证的长尾 agent 编写特判分支，保持协议边界清晰。

各 Provider 均对外声明真实可执行的能力矩阵，界面与编排层只消费能力声明而不硬编码 Provider 名称判断。 [T3Code Provider 架构参考](../research/capabilities/t3code/provider-adapters.md)
