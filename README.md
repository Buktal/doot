<p align="center">
  <img src="./apps/desktop/src-tauri/icons/128x128@2x.png" width="80" height="80" alt="Pamu logo" />
</p>

<h1 align="center">Pamu</h1>

<p align="center">A fast, local-first desktop workbench for coding agents.</p>

<p align="center">
  <a href="https://github.com/Buktal/pamu/releases/latest"><strong>Download</strong></a> ·
  <a href="./docs/user/install.md">Install Guide</a> ·
  <a href="https://github.com/Buktal/pamu/discussions/categories/ideas">Discussions</a> ·
  <a href="https://github.com/Buktal/pamu/issues/new?template=bug_report.yml">Report a Bug</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

> **Early Preview** — Pamu is actively evolving toward 1.0. Preview packages are signed with Tauri v2 Ed25519 updater keys for verified in-app updates, while commercial OS code-signing certificates are not yet enabled. See the [Install & Troubleshooting Guide](./docs/user/install.md) for checksums and first-launch steps.

Pamu drives the coding agents already installed on your machine through one calm, native desktop interface built with Tauri and Rust.

It works out of the box with **Claude Code**, **Codex**, **Google Antigravity**, **OpenCode 2.x**, **Pi**, and any local **[ACP](https://agentclientprotocol.com/) (Agent Client Protocol)** command.

## What you get

- **Bring your own subscriptions.** Pamu does not resell tokens or proxy your prompts. It runs the agent CLIs you already authenticate with locally.
- **Five built-in Providers + any ACP agent.** Auto-detect local CLIs, install or upgrade built-in Providers inside the app, and manage multiple isolated Provider instances (separate accounts, endpoints, and secret stores).
- **Local-first data ownership.** Workspaces, threads, turns, and settings stay on your machine (`agent.sqlite3`, versioned `settings.json`, restricted `secrets/`). No cloud account or telemetry backend required.
- **Files, Git, and terminal built in.** Browse workspace file trees with path-boundary protection, inspect diffs, switch branches, stage and commit locally, and run workspace-scoped integrated PTY terminals.
- **Safe exit & recovery.** Explicitly confirm in-flight turns and pending approvals before quitting or updating, reclaim managed child process trees cleanly, and reconcile interrupted turns on restart.
- **Offline redacted diagnostics.** Preview and export a bounded (≤ 10 MiB) redacted **Diagnostic Bundle** (`.zip`) with a strict whitelist — never including credentials, thread databases, or workspace source code.
- **Verified auto-updates.** Check, download, verify (Ed25519), and apply updates inside the app from GitHub Releases.
- **Open source.** Licensed under the [MIT License](./LICENSE).

## Install

Download the latest Early Preview installer for your platform from [GitHub Releases](https://github.com/Buktal/pamu/releases/latest):

| Platform                      | Artifact                           | Auto-Update                                        |
| ----------------------------- | ---------------------------------- | -------------------------------------------------- |
| Windows x64                   | NSIS `*-setup.exe`                 | In-app verified update                             |
| macOS (Apple Silicon / Intel) | `*_aarch64.dmg` / `*_x64.dmg`      | In-app verified update                             |
| Ubuntu x64                    | `*_amd64.AppImage` / `*_amd64.deb` | In-app for `.AppImage`; manual download for `.deb` |

### Connect an agent

You need at least one installed and authenticated agent CLI (or install one directly from Pamu's onboarding / **Settings → Providers**):

- **Claude Code**: Install Claude Code (requires Node.js 24+ for the bundled SDK bridge) and sign in with `claude auth login`.
- **Codex**: Install Codex CLI and run `codex login`.
- **Google Antigravity**: Install the managed runtime and sign in with isolated OAuth inside **Settings → Providers**.
- **OpenCode 2.x**: Use a local OpenCode 2.x CLI or connect to an existing OpenCode server URL.
- **Pi**: Install Pi and authenticate before starting a thread.
- **Generic ACP**: Add any local ACP-compatible command in **Settings → Providers** and negotiate capabilities on handshake.

Read the [Install, Provider Setup & Troubleshooting Guide](./docs/user/install.md) for `SHA256SUMS` verification, Windows SmartScreen / macOS Gatekeeper first-launch instructions, and update details.

## Feedback & Community

- **Bug reports**: Open the [Bug Report form](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml) (or click **Help → Report a Bug** / **Report Issue** on any error card inside Pamu). Including the **Pamu Error ID** and attaching a redacted **Diagnostic Bundle** (`.zip`) lets us locate issues quickly.
- **Feature ideas**: Share suggestions and workflow requests in [GitHub Discussions (Ideas)](https://github.com/Buktal/pamu/discussions/categories/ideas).

## Development

Requires **Rust** (stable), **Bun**, and **Node.js 24+** (for the Claude SDK bridge).

```sh
# Install dependencies and start the desktop app in dev mode
bun install
bun run tauri dev
```

`bun run tauri dev` builds the Claude bridge first (`bun run build:claude`), then starts the Vite frontend dev server and the Tauri Rust host.

### Testing & Verification

```sh
# 1. Build the Claude bridge (required by protocol replay and Tauri build.rs)
bun run build:claude

# 2. Run Rust workspace tests (including local protocol replays)
cargo test --locked --workspace

# 3. Verify Rust -> TypeScript contract freshness
bun run build:contracts

# 4. Run frontend & release script tests, design checks, lint, and production build
bun test
bun run check:design
bun run lint
bun run build
```

- Live Claude CLI end-to-end tests are ignored by default: `cargo test -p pamu-adapter-claude -- --ignored`.
- Local desktop packaging runs via `bun install --frozen-lockfile && bun run tauri build`; see the [Release, Code Signing & Rollback Runbook](./docs/operations/release-and-signing.md) for maintainer workflows.

## Documentation

- [Install, Provider Setup & Troubleshooting Guide](./docs/user/install.md)
- [Release, Code Signing & Rollback Runbook](./docs/operations/release-and-signing.md)
- [Technical Documentation Index](./docs/README.md)

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Acknowledgments

Parts of Pamu's design and engineering practices are inspired by:

[T3Code](https://github.com/pingdotgg/t3code) · [ZCode](https://github.com/zai-org/ZCode) · [LoopForge](https://github.com/Tencent/LoopForge) · [Kettu](https://github.com/kettuAI/kettu)
