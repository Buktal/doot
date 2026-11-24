# Doot Design System

Agent-facing visual and interaction specification for `apps/desktop/ui/`. **ZCode** (`D:\GitHub\ZCode`, screenshots in `.references/`) is the primary visual, layout, and interaction benchmark for all Doot desktop UI; underlying runtime semantics, protocols, and recovery behavior reference **T3 Code**.

Numeric theme values live solely in [App.css](apps/desktop/ui/App.css). Frontend libraries live in [frontend-stack-selections.md](docs/research/frontend-stack-selections.md); UI state and IPC boundaries live in [ui-layer.md](docs/architecture/ui-layer.md).

## Non-Negotiable Guardrails

Every rule below is enforced by `bun run check:design` and `bun run lint`:

1. **Semantic tokens only.** Style all surfaces, text, borders, and states with variables from [App.css](apps/desktop/ui/App.css). Keep hex/oklch literals, raw Tailwind palette classes (`bg-blue-500`), and ad-hoc opacity suffixes (`text-white/60`) out of hand-written components.
2. **`text-ui-*` typography only.** Size all interface text with `text-ui-xl`, `text-ui-lg`, `text-ui-reading`, `text-ui-base`, `text-ui-control`, `text-ui-sm`, or `text-ui-xs`. Code, Diff, and terminal content areas use their own numeric CSS variables; surrounding chrome uses `text-ui-*`.
3. **Single class-merge exit.** Join conditional classes with `cn()` from `apps/desktop/ui/lib/utils.ts` and define variants with CVA.
4. **CLI-owned primitives.** Keep `apps/desktop/ui/components/ui/` managed solely by `shadcn` (`base-nova`). Customize via semantic tokens, variants, or wrappers in `apps/desktop/ui/components/`.

## Visual Language & Surface Hierarchy (ZCode Baseline)

Doot adopts ZCode's calm, eye-friendly neutral dark/light palette—avoiding harsh pitch-black `#000` (eye strain) and muddy blue-purple grays:

- **Framed floating-canvas architecture.** The outer window shell and full-height left sidebar sit on `--sidebar` (warm matte `#202020` in dark, soft `#f0f0f0` in light). The primary right-hand workspace floats inside the shell with slight outer padding (`p-1.5`) as a clean all-corners-rounded (`rounded-xl`) `--background` sheet (`#161616` in dark, `#f8f8f8` in light) with a hairline `--border-subtle`.
- **Surface roles inside the canvas.**
  - **Canvas (`--background`)**: primary reading, home, thread, and settings stage (`#161616` dark / `#f8f8f8` light).
  - **Container / Thread Composer (`--panel`)**: thread single-shell composer, grouped settings cards, and docked section containers (`#202020` dark / `#ffffff` light).
  - **Elevated Card / Input (`--card`, `--input`)**: home composer inner input box, nested option rows, secondary cards (`#2b2b2b` dark / `#ffffff` light).
  - **Floating Overlay (`--popover`)**: dropdown menus, composer popovers (permissions, model picker, context/quota, file changes, plan checklist, active subagents), dialogs, tooltips (`#2b2b2b` dark / `#ffffff` light).
  - **Interactive Surfaces (`--surface`, `--surface-hover`, `--selected`)**: subtle translucent neutral pills for buttons, starter chips, and active sidebar rows.
- **High-contrast monochrome primary actions.** Primary action buttons (Send, Stop, primary CTAs) use solid `#ffffff` with dark text in dark mode and `#000000` with white text in light mode. Reserve chromatic colors for focus rings (`--ring`), real runtime states, permissions, and diffs.
- **Hairline borders.** Use subtle neutral hairlines (`--border`, `--border-subtle`, `--border-hover`) rather than heavy bright outlines.

## Shell, Top Strip, Sidebar & Settings Layout

Follow the exact ZCode spatial model verified in `.references/zcode-*.png`:

- **Single unified top strip (`h-11`) — never stack a second header.** The left sidebar runs full height from top to bottom. Inside the right-hand rounded canvas, a single `h-11` top strip spans the entire top edge (`data-tauri-drag-region` fills the middle gap):
  - **Home / Settings mode**: clean left side (showing Brand mark + sidebar toggle + quick New Task `+` only when the sidebar is collapsed), right side utility triggers (Help `?`, sidebar toggle) and Windows/Linux window controls (`−`, `□`, `×`).
  - **Thread mode**: left side displays the active thread title (`text-ui-control font-medium`) and optional stream-sync indicator directly in the single `h-11` strip—never add a second stacked header bar underneath. Right side hosts the compact workspace/branch pill, thread Search (`Mod+F`), Help, sidebar toggle, and window controls (matching `zcode-thread-changes-popover-dark.png`).
  - **macOS (`TitleBarStyle::Overlay` + `hiddenTitle`)**: reserve left top inset in the sidebar (or top strip when collapsed) for traffic lights and mount a minimal native app menu (`Quit`, `Close Window`, `Edit`, `View`).
- **Dual-mode left sidebar (`w-64`, collapsible via `Mod+B`).**
  - **Workspace mode**: compact brand mark + flat primary action rows (`新建任务` with `Ctrl+N` hint), hairline divider, `任务列表` / `线程列表` header with inline folder/search icons (expandable search input, not permanently boxed), workspace/thread tree with right-aligned relative timestamps, and a compact bottom strip with quick theme toggle and `⚙` Settings icon.
  - **Settings mode**: clicking Settings transitions the _left sidebar itself_ into the Settings navigation rail (`← 返回工作区` pill, recessed `搜索设置` input, and grouped category items with a soft `bg-selected` active pill).
- **Home workbench canvas.** Center a calm time-of-day greeting over a barely-there subtle brand watermark, followed by ZCode's **double-layered home composer** (`--composer-tray` outer bar with workspace/branch selector + recessed `--card` prompt input with left `+`/permission controls and right Provider/circular monochrome Send button), and a single horizontal row of compact starter pills (`h-8`) underneath. Never place roadmap step numbers or developer checklists on the home screen.

## Thread Canvas, Composer & Overlays

Match ZCode's thread screenshots (`zcode-thread-*.png` and `zcode-composer-*.png`):

- **Conversation timeline.**
  - **User messages**: right-aligned soft neutral bubble (`max-w-2xl rounded-2xl bg-message-user px-4 py-2.5 text-ui-reading text-message-user-foreground`) without heavy borders.
  - **Assistant messages**: quiet, readable prose flowing directly on `--background` without repetitive provider headings on completed turns. Display subtle muted working/thinking status lines during active turns, clean bordered cards for tables/code blocks (M2), and calm semantic banners only for interrupted or failed states.
- **Single-shell thread composer.** Unlike the Home screen's workspace-selecting double tray, an active thread uses a clean single-shell `rounded-2xl border border-border bg-panel shadow-composer-soft` container (matching `#202020` in dark and `#ffffff` in light) with textarea above and a compact bottom control row: left permission indicator (plus `+` attachment trigger starting in M2 Step 12), right provider/model control and a **circular monochrome Send / Stop button** (`size-7 rounded-full bg-primary text-primary-foreground`, switching to `<Square>` while streaming and `<Spinner>` while stopping). Never stack an extra status strip inside the composer while a turn is running; keep active status inline in the timeline.
- **Docked cards & status pills above the composer.** Dock approval cards, multi-question cards, restart recovery banners (`rounded-2xl`), and compact status pills (file changes, plan progress, active subagents in M2+) centered to `max-w-3xl` directly above the thread composer.
- **Popovers & split panes.** Floating composer/status popovers use `rounded-xl border border-border bg-popover text-popover-foreground` with compact item rows (`rounded-lg`). Future M2/M3 side panes (subagents, diffs, file previews) sit beside the thread canvas as sibling `rounded-xl border border-border-subtle bg-background` sheets inside the `--sidebar` frame.
- **Settings sections.** Render a bold `text-ui-xl` page title, optional section headings, and grouped `rounded-xl border border-border-subtle bg-panel` containers with `divide-y divide-border-subtle` rows and clean dropdown selectors (`DropdownMenu` / `Select`) or toggle switches rather than oversized segmented toolbars.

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
3. Visual check in Dark and Light themes against `.references/zcode-*.png`, at default (`1120×740`) and narrow (`800×560`) sizes, with keyboard navigation and CJK IME verified.
