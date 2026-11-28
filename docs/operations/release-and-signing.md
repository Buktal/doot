# 发布、代码签名与坏版本撤回手册

本文档说明 Doot 桌面端的 Ed25519 更新密钥配置、三平台代码签名与公证门禁、GitHub Releases `latest.json` 发布流程以及坏版本撤回步骤。架构决策见 [ADR 0009](../adr/0009-diagnostic-bundle-signing-and-updater.md)。

## 1. 生成 Tauri v2 Ed25519 更新签名密钥对

Doot 使用 Tauri v2 官方 `tauri-plugin-updater` 强制验签。公钥随代码提交至 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) 的 `plugins.updater.pubkey`，私钥仅存放于受保护的离线密钥库与 GitHub Secrets，禁止提交至仓库。

1. 在离线或受控维护机生成 Ed25519 密钥对：

   ```bash
   bun run tauri signer generate -- -w ~/.tauri/doot-updater.key
   ```
2. 记录生成的口令与私钥文件内容（`~/.tauri/doot-updater.key`），写入 GitHub Repository Secrets：
   - `TAURI_SIGNING_PRIVATE_KEY`：私钥文件全文
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：私钥口令（若生成时未设密码可留空，正式发布建议设置强口令）
3. 将公钥文件 `~/.tauri/doot-updater.key.pub` 内容写入 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) 的 `plugins.updater.pubkey`。
4. 轮换密钥时，必须先随过渡版本确认新旧密钥交接策略或发布人工重装公告；直接替换公钥会导致旧版客户端校验新版 `.sig` 时 fail-closed 拒绝安装。

## 2. GitHub Secrets 与显式签名开关清单

发布工作流 [.github/workflows/release.yml](../../.github/workflows/release.yml) 在构建前运行 [.github/scripts/check-release-signing.mjs](../../.github/scripts/check-release-signing.mjs)，按以下门禁执行 fail-closed 预检：

### 2.1 强制项（所有正式发布）

| 名称                                 | 类型     | 说明                                                                                                  |
| ------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------- |
| `TAURI_SIGNING_PRIVATE_KEY`          | Secret   | Tauri Ed25519 私钥，缺失即在 `preflight` 阶段中止发布                                                 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret   | Ed25519 私钥口令（可选，视密钥是否加密而定）                                                          |
| `plugins.updater.pubkey`             | 仓库配置 | [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) 中的合法 base64 minisign Ed25519 公钥 |

### 2.2 显式 OS 代码签名开关（Repository Variables）

两个开关仅接受未设置、空字符串、`"0"`（关闭，允许产出含 Ed25519 更新签名的早期预览包）或 `"1"`（开启，强制 OS 级代码签名并验证）；传入 `"true"`、`"yes"` 等模糊值会直接 fail-closed 报错。

| 开关变量                   | 开启时所需凭据（任一完整方案）                                                                                                                                                                                                                                                                                                                                       | 构建后校验                                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DOOT_ENABLE_WINDOWS_SIGN` | 方案 A（PFX）：`WINDOWS_CERTIFICATE`（base64 `.pfx`）+ `WINDOWS_CERTIFICATE_PASSWORD`<br>方案 B（本机证书指纹）：`WINDOWS_CERT_THUMBPRINT`<br>方案 C（Azure Trusted Signing）：`AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET`、`AZURE_TRUSTED_SIGNING_ENDPOINT`、`AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`、`AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` | `Get-AuthenticodeSignature` 验证 `doot.exe` 与 `*-setup.exe` 状态均为 `Valid`                                                                                                              |
| `DOOT_ENABLE_MAC_SIGN`     | 签名证书（必填）：`APPLE_CERTIFICATE`（base64 `.p12`）、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`<br>公证凭据（二选一）：<br>· App Store Connect API：`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`<br>· Apple ID：`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`                                                                              | 运行 [.github/scripts/doctor-macos-release.sh](../../.github/scripts/doctor-macos-release.sh) 验证 `codesign --verify --deep --strict`、`spctl -a -vv -t exec` 与 `xcrun stapler validate` |

### 2.3 平台分发产物与更新映射

| 平台        | 首装产物              | 应用内更新产物与签名                         | `latest.json` 平台键 |
| ----------- | --------------------- | -------------------------------------------- | -------------------- |
| Windows x64 | `*-setup.exe`（NSIS） | `*-setup.exe` + `*-setup.exe.sig`            | `windows-x86_64`     |
| macOS arm64 | `*_aarch64.dmg`       | `Doot_<version>_aarch64.app.tar.gz` + `.sig` | `darwin-aarch64`     |
| macOS x64   | `*_x64.dmg`           | `Doot_<version>_x64.app.tar.gz` + `.sig`     | `darwin-x86_64`      |
| Ubuntu x64  | `*_amd64.deb`         | `*_amd64.AppImage` + `*_amd64.AppImage.sig`  | `linux-x86_64`       |

Ubuntu `.deb` 用于包管理器首装，`.AppImage` 用于应用内自动更新；由 `.deb` 安装启动时客户端会自动降级为在「设置 → 关于」展示版本说明与官方下载链接。

## 3. 本地预检与验证

在打发布标签前，可先在本地核验配置与脚本：

1. 验证版本号对齐、公钥格式与签名开关门禁：

   ```bash
   node .github/scripts/check-release-signing.mjs --mode release --expected-version 0.1.0
   ```
2. macOS 维护机验收已签名与公证的 `.app` / `.dmg`：

   ```bash
   DOOT_ENABLE_MAC_SIGN=1 bash .github/scripts/doctor-macos-release.sh /path/to/Doot.app /path/to/Doot_0.1.0_aarch64.dmg
   ```
3. 使用本地回环 HTTP 源测试客户端更新检查、下载、验签与安全退出交接（仅放行 `https://` 或回环 `http://127.0.0.1` / `localhost`）：

   ```bash
   DOOT_UPDATE_ENDPOINT=http://127.0.0.1:8080/latest.json doot
   ```

## 4. 正式发布步骤

1. 同步更新四处版本号为同一 SemVer（不含前导 `v`）：
   - [package.json](../../package.json)
   - [apps/desktop/package.json](../../apps/desktop/package.json)
   - [apps/desktop/src-tauri/tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json)
   - [apps/desktop/src-tauri/Cargo.toml](../../apps/desktop/src-tauri/Cargo.toml)
2. 确认 CI 全绿（`bun run lint`、`bun run check:design`、`bun test`、`cargo test --locked --workspace`）与 [desktop-packages.yml](../../.github/workflows/desktop-packages.yml) 四平台打包烟雾通过。
3. 触发 [.github/workflows/release.yml](../../.github/workflows/release.yml)：
   - 推荐先通过 GitHub Actions `workflow_dispatch` 传入 `tag: vX.Y.Z` 与 `draft: true` 产出草稿 Release 核验；
   - 或直接推送标签触发正式发布：

     ```bash
     git tag -a vX.Y.Z -m "Release vX.Y.Z"
     git push origin vX.Y.Z
     ```

4. 流水线依次完成三阶段：
   - `preflight`：校验 tag 格式、四处版本号一致性、`TAURI_SIGNING_PRIVATE_KEY`、`pubkey` 以及显式 OS 签名开关。
   - `build`：四平台并行编译、条件 OS 签名/公证验证、Tauri Ed25519 签名与每平台 `SHA256SUMS` 归档。
   - `publish`：校对各平台 `SHA256SUMS`，通过 [.github/scripts/build-update-manifest.mjs](../../.github/scripts/build-update-manifest.mjs) 生成覆盖四平台的 `latest.json` 与汇总 `SHA256SUMS`，并发布至 GitHub Releases。
5. 发布后抽检：

   ```bash
   curl -fsSL https://github.com/Buktal/Doot/releases/latest/download/latest.json
   ```

   核对 `version`、`pub_date` 与四组 `platforms.*.url`、`platforms.*.signature` 均有效且链接可下载。

## 5. 坏版本撤回与应急回滚

发现已发布版本存在严重回归、崩溃或安装故障时，按以下顺序立即止损：

1. **立即切断自动更新分发**：
   - 将问题 GitHub Release 转为 **Draft**（或删除该 Release；若外部尚未广泛传播且无依赖，同步删除坏 tag）：

     ```bash
     gh release edit vX.Y.Z --draft
     ```
   - GitHub 的 `/releases/latest/download/latest.json` 会立刻回指上一个处于 Published 状态的健康 Release（非 Draft、非 Prerelease）。
2. **立即验证回退生效**：

   ```bash
   curl -fsSL https://github.com/Buktal/Doot/releases/latest/download/latest.json
   ```

   确认返回的 `version` 已恢复为上一个健康版本，所有旧版客户端将不再收到坏版本推送。
3. **修复并前滚升级（禁止覆盖同版本号）**：
   - 严禁在同一版本号 `vX.Y.Z` 上静默替换二进制资产，避免已升级用户的版本比较跳过修复包或造成校验和不一致。
   - 修复问题后递增补丁号发布 `vX.Y.(Z+1)`，使受影响与未受影响客户端都能通过正常验签路径平滑升级。
4. **若怀疑私钥泄露**：
   - 立即撤销/删除泄露的 GitHub Secret 并吊销受影响的商业代码签名证书；
   - 按第 1 节重新生成 Ed25519 密钥对并更新 `tauri.conf.json` 公钥，通过发布公告引导用户从官方 GitHub Releases 重新验证 `SHA256SUMS` 并手动安装新版。
