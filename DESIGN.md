# Doot Design System

Agent-facing visual and interaction specification for `apps/desktop/ui/`. **ZCode** (`D:\GitHub\ZCode`, screenshots in `.references/`) is the primary visual and layout benchmark for all Doot desktop UI.

Numeric theme values live solely in [App.css](apps/desktop/ui/App.css). Frontend libraries live in [frontend-stack-selections.md](docs/research/frontend-stack-selections.md); UI state and IPC boundaries live in [ui-layer.md](docs/architecture/ui-layer.md).

## Non-Negotiable Guardrails

Every rule below is enforced by `bun run check:design` and `bun run lint`:

1. **Semantic tokens only.** Style all surfaces, text, borders, and states with variables from [App.css](apps/desktop/ui/App.css). Keep hex/oklch literals, raw Tailwind palette classes (`bg-blue-500`), and ad-hoc opacity suffixes (`text-white/60`) out of hand-written components.
2. **`text-ui-*` typography only.** Size all interface text with `text-ui-xl`, `text-ui-lg`, `text-ui-reading`, `text-ui-base`, `text-ui-control`, `text-ui-sm`, or `text-ui-xs`. Code, Diff, and terminal content areas use their own numeric CSS variables; surrounding chrome uses `text-ui-*`.
3. **Single class-merge exit.** Join conditional classes with `cn()` from `apps/desktop/ui/lib/utils.ts` and define variants with CVA.
4. **CLI-owned primitives.** Keep `apps/desktop/ui/components/ui/` managed solely by `shadcn` (`base-nova`). Customize via semantic tokens, variants, or wrappers in `apps/desktop/ui/components/`.

## Visual Language & Surface Hierarchy (ZCode Baseline)

Doot adopts ZCode's calm, eye-friendly neutral dark/light palette—avoiding harsh pitch-black `#000` (eye strain) and muddy blue-purple grays:

- **Framed floating-canvas architecture.** The outer window shell and full-height left sidebar sit on `--sidebar` (warm matte `#202020` in dark, soft `#f0f0f0` in light). The primary right-hand workspace floats inside the shell with slight outer padding (`p-1.5`) as a clean all-corners-rounded (`rounded-xl`) `--background` sheet (`#161616` in dark, `#f8f8f8` in light) with a hairline `--border`.
- **Surface roles inside the canvas.**
  - **Canvas (`--background`)**: primary reading, home, and settings stage (`#161616` dark / `#f8f8f8` light).
  - **Container / Header (`--panel`)**: composer outer tray and grouped section containers (`#202020` dark / `#ffffff` light).
  - **Elevated Card / Input (`--card`, `--input`)**: active prompt textarea box, setting cards, inner rows (`#2b2b2b` dark / `#ffffff` light).
  - **Floating Overlay (`--popover`)**: menus, dialogs, tooltips (`#2b2b2b` dark / `#ffffff` light).
  - **Interactive Surfaces (`--surface`, `--surface-hover`, `--selected`)**: subtle translucent neutral pills for buttons, starter chips, and active sidebar rows.
- **High-contrast monochrome primary actions.** Primary action buttons (Send, primary CTAs) use solid `#ffffff` with dark text in dark mode and `#000000` with white text in light mode. Reserve chromatic colors for focus rings (`--ring`), real runtime states, permissions, and diffs.
- **Hairline borders.** Use subtle neutral hairlines (`--border`, `--border-subtle`, `--border-hover`) rather than heavy bright outlines.

## Shell, Sidebar & Settings Layout

Follow the exact ZCode spatial model verified in `.references/zcode-home-dark.png` and `.references/zcode-settings-dark.png`:

- **No full-width top bar.** The left sidebar runs full height from top to bottom. Window dragging (`data-tauri-drag-region`) spans the top strip of both the sidebar header and the right-hand canvas.
- **Integrated top-right window chrome.** On Windows/Linux (`decorations: false`), place compact utility triggers (Help `?`, sidebar toggle) and window controls (`−`, `□`, `×`) cleanly inside the top-right corner of the main rounded canvas (`h-11`). On macOS (`TitleBarStyle::Overlay` + `hiddenTitle`), reserve left top inset in the sidebar for traffic lights and mount a minimal native app menu.
- **Dual-mode left sidebar (`w-64`, collapsible via `Mod+B`).**
  - **Workspace mode**: compact brand mark + top flat action rows (`新建对话` with `Ctrl+N` hint), hairline divider, `线程列表` header with an inline expandable search icon (not a permanently boxed search input), workspace/thread tree, and a clean bottom strip with quick theme toggle and `⚙` Settings icon.
  - **Settings mode**: clicking Settings transitions the _left sidebar itself_ into the Settings navigation rail (`← 返回工作区` pill, recessed `搜索设置` input, and grouped category items with a soft active pill), while the right-hand canvas renders the selected section with a bold `text-ui-xl` heading, subtitle, and bordered card container.
- **Home workbench canvas.** Center a calm time-of-day greeting over a barely-there subtle brand watermark, followed by ZCode's signature double-layered composer (`--panel` outer header with workspace/branch/worktree slots + recessed `--card` prompt input with left `+`/permission controls and right Provider/circular monochrome Send button), and a single horizontal row of compact starter pills (`h-8`) underneath. Never place roadmap step numbers or developer checklists on the home screen.

## Typography & Fonts

Ship local Fontsource variable fonts (`Inter Variable` for UI sans, `JetBrains Mono Variable` for code/paths/shortcuts/versions with `tabular-nums`); fall back cleanly to PingFang SC / Microsoft YaHei for Chinese. Scale UI text solely via `--ui-font-size` (default `14px`):

| Token             | Offset | Role                                                    |
| ----------------- | ------ | ------------------------------------------------------- |
| `text-ui-xl`      | +8px   | Home greeting, settings page H1, dialog title           |
| `text-ui-lg`      | +2px   | Card/section headings, Markdown H2                      |
| `text-ui-reading` | +1px   | Conversation messages, composer textarea, Markdown body |
| `text-ui-base`    | +0px   | Setting item labels, workspace titles, standard body    |
| `text-ui-control` | −1px   | Sidebar rows, buttons, inputs, menu items, pills        |
| `text-ui-sm`      | −2px   | Descriptions, metadata, tooltips, badges, inline code   |
| `text-ui-xs`      | −3px   | Sidebar group eyebrows, shortcut hints, timestamps      |

## Semantic States, Components & Accessibility

- **Semantic states**: green (`--success`), amber (`--warning`), red (`--destructive`), and blue (`--info` / `--ring`) express real runtime, permission, or diff status with >= 4.5:1 contrast.
- **Base UI patterns**: use `render` on triggers (never `asChild`), array values on `ToggleGroup`, and `items` on `Select`. Use `rounded-2xl` on dialog shells and `rounded-xl` → `rounded-lg` → `rounded-md` → `rounded-sm` inward.
- **Keyboard & CJK IME**: register all global shortcuts in `apps/desktop/ui/lib/shortcuts.ts` and yield whenever `event.isComposing || event.keyCode === 229`. Hover changes only surface/border/color—never geometry.
- **Localization & Motion**: support Chinese and English via `i18next` with ~1.3× text-expansion headroom; keep transitions 120–200ms on `opacity`/`transform` and honor `prefers-reduced-motion: reduce`.

## Verification Gate

1. `bun run check:design` passes with zero violations.
2. `bun run lint` and `bun run build` pass cleanly.
3. Visual check in Dark and Light themes against `.references/zcode-home-{dark,light}.png` and `.references/zcode-settings-{dark,light}.png`, at default (`1120×740`) and narrow (`800×560`) sizes, with keyboard navigation and CJK IME verified.
