# 离线脱敏诊断包、三平台签名门禁与 Tauri v2 自动更新

状态：已接受，作为第 16 步「轻量诊断包、签名与自动更新」的架构决策依据，衔接 [ADR 0003](0003-local-data-ownership.md) 与第 01、02、09 步既有底座。

第 16 步在开放早期预览前补齐用户排障与版本升级闭环，需同时满足三项约束：诊断数据纯离线且零凭据/源码/敏感路径泄露、更新包下载与安装经密码学验签并受安全退出屏障保护、平台代码签名在 CI 中可审计且不阻断未配置外部证书阶段的预览构建。

因此确立三项跨层架构决策（底层更新状态机与发布源以 T3Code 为首要基准，诊断白名单、显式签名开关与更新弹窗交互以 ZCode 为首要基准）：

- **严格白名单、10 MiB 有界且预览后离线导出的 `诊断包`**：诊断包由宿主在本地纯离线生成标准 `.zip` 归档（绝不联网上传，遵守 ADR 0003），仅收录 `manifest.json`（总体积、是否截断、纳入与省略事件范围、脱敏规则说明）、`environment.json`、`settings.redacted.json`、`providers.redacted.json` 与脱敏后的本地 JSONL 轮转日志 `logs/`，硬排除 `secrets/`、`agent.sqlite3`、工作区源码与终端滚动历史。脱敏管线复用 `redact_secrets_with_values` 清理已知凭据与常见 Token/Header/URL 密钥（沿用 ZCode 显式 allowlist 策略：仅保留 `max_tokens` / `budget_tokens`，严禁放行 `access_tokens` 等凭据键），并将用户主目录归一为 `~`、已登记工作区绝对路径归一为 `<workspace-N>`。日志与清单总计严格不超过 **10 MiB**：超限时优先保留全部 `ERROR`/`WARN` 摘要与最近事件，并在 `manifest.json` 与前端预览弹窗明确标出截取范围；用户预览确认后再经原生保存框导出。
- **基于 Tauri v2 `tauri-plugin-updater` 的强验签更新与安全退出屏障**：更新底座采用 Tauri v2 官方 `tauri-plugin-updater`（强制 Ed25519 验签，公钥写入 `tauri.conf.json`，私钥仅存 GitHub Secrets `TAURI_SIGNING_PRIVATE_KEY`），默认消费 GitHub Releases 静态 `latest.json`（T3Code 方案），同时支持 `PAMU_UPDATE_ENDPOINT` 环境变量覆写（ZCode 方案，仅允许 HTTPS 或本机回环地址，用于本地与 CI 验证真升级、网络中断与验签失败回退）。宿主维护显式状态机 `disabled | idle | checking | up-to-date | available | downloading | downloaded | preparing | installing | error`：启动延迟 15 秒执行一次静默检查（`settings.json` v4 补可选向后兼容字段 `autoCheckUpdates`，默认 `true`，可在「设置 → 关于」关闭），关于页提供版本说明与手动检查更新；发现新版本后在顶栏露出克制入口并弹出 ZCode 风格更新弹窗展示更新日志与下载进度（绝不静默后台下载或强迫重启）。点击「重启并安装更新」必须先通过第 09 步安全退出屏障（确认在途轮次/待审批并回收 Agent 与 PTY 进程树）再交接安装；任意网络中断或验签失败均保持现有安装完好并保留 `Pamu 错误编号` 与重试入口。
- **三平台分级分发与显式 fail-closed 签名门禁**：Ubuntu 沿用 T3Code 与 ZCode 共识——保留 `.deb` 作包管理器首装分发，同时新增 `.AppImage` 承载 Tauri v2 应用内自动更新（从 `.deb` 运行时优雅降级为关于页引导下载新版 `.deb`）。发布流水线强制执行 Tauri Ed25519 更新签名并生成多平台 `latest.json`；Windows Authenticode 签名与 macOS Developer ID 签名/公证/`stapler` 校验全部接齐，并由显式环境变量开关 `PAMU_ENABLE_WINDOWS_SIGN=1` 与 `PAMU_ENABLE_MAC_SIGN=1` 门控——开关打开时缺任一证书 Secret 立即 fail-closed 中止构建，未开启前不阻断无外部证书的常规 CI 与早期预览构建。

## 权衡与后果

- 选用 GitHub Releases 静态 `latest.json` + Tauri v2 官方 Ed25519 验签，零外部更新服务器运维成本，且三平台在无商业代码签名证书的早期预览期即可获得防篡改加密升级保障；代价是需在 `tauri.conf.json` 固定发布公钥，私钥轮换须提前随过渡版本双签或提示手动重装。
- 诊断包硬排除 `agent.sqlite3` 与源码内容并采用 10 MiB 严格白名单，换取默认零隐私泄露风险与可预期包体；若需排查单条线程内容，仍由用户主动使用第 11 步线程导出功能自行脱敏提供。
- OS 级代码签名采用显式开关 fail-closed 而非硬编码阻断所有构建，保证社区贡献者与无证书环境可独立验证打包链路，同时确保正式开启签名发布时绝不会静默产出未签名或未公证安装包。
