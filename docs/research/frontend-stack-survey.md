# AI 编码客户端前端依赖调研

调研对象为三个桌面 AI 编码客户端的渲染层依赖：ZCode（闭源，`@zcode/desktop` 3.18.2，本地 `D:\Software\ZCode\resources\app.asar`）、T3 Code（开源，基线 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`）、Kettu（开源，基线 `63a7d8d14d4cdc86e07f10452ae67e813a2512aa`，本地克隆 `D:\GitHub\Kettu`）。三家均为 Electron + React 19，样式全部落在 Tailwind CSS v4；Pamu（Tauri + React）可直接平移的是渲染层选型，主进程依赖（node-pty、ssh2 等）需换 Rust 等价物，不在本文范围。

## 取证方式与局限

| 对象    | 取证                                                                                 | 局限                                                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZCode   | asar 内 `node_modules` 全量包清单与各包 `package.json` 版本，主 `package.json` 声明  | asar 是打包后运行时依赖：构建工具与 devDependencies 不可见；被 bundle 进渲染产物且主进程不加载的包被剪枝（react/react-dom 即如此，版本只能取主 `package.json` 的 `^19.2.4`） |
| T3 Code | GitHub 上各包 `package.json` + 根 `pnpm-workspace.yaml` 的 `catalog:` 段解析真实版本 | pnpm monorepo，前端组件分散在 `apps/web`（真正 UI）、`apps/mobile`、`packages/client-runtime`、`packages/shared`；源码依赖（`workspace:*`）内部互相引用，只能看直接声明      |
| Kettu   | 本地克隆 `package.json`、`components.json`、`patches/`、`src/` 结构                  | electron-vite 打包型单包项目：前端组件几乎全在 devDependencies（构建期 bundle），运行时 `dependencies` 仅 5 个；依赖列表即完整事实                                           |

## ZCode

渲染层是 shadcn 风格的 Radix 体系：单体包 `radix-ui` 1.4.3 与约 57 个 `@radix-ui/react-*` 独立包并存，配 floating-ui、cmdk、cva/clsx/tailwind-merge/tw-animate-css。Markdown 用 streamdown 全家（含 CJK 扩展），另叠一层 CJK 排版扩展；富文本编辑器全押 Lexical。图表引入了四套栈并存（recharts、chart.js、echarts、d3 全家）加图可视化（xyflow、cytoscape、roughjs）。主进程侧含 MCP 2.0 四包、ACP SDK、node-pty、playwright-core、ssh2、OTel。来源：`D:\Software\ZCode\resources\app.asar`。

| 维度       | 依赖（版本取自 asar 内 package.json）                                                                                                                                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 框架       | react / react-dom `^19.2.4`（主 package.json 声明，asar 内已剪枝）                                                                                                                                                                                         |
| UI 基元    | radix-ui 1.4.3 + @radix-ui/react-\*（57 包，如 react-dialog 1.1.15）、@floating-ui/react 0.27.19、cmdk 1.1.1、react-resizable-panels 4.10.0                                                                                                                |
| 样式       | class-variance-authority 0.7.1、clsx 2.1.1、classcat 5.0.5、tailwind-merge 3.5.0、tw-animate-css 1.4.0、tailwind-scrollbar-hide                                                                                                                            |
| 图标       | lucide-react 1.17.0、@iconify/utils 3.1.0（仅构建期工具，无运行时 @iconify/react）                                                                                                                                                                         |
| 动效       | framer-motion 12.38.0 与 motion 12.38.0 并存、embla-carousel-react 8.6.0、lottie-web 5.13.0、@rive-app/react-webgl2 4.28.0                                                                                                                                 |
| 状态       | zustand 5.0.12、@reduxjs/toolkit 2.12.0 + react-redux 9.3.0（与 zustand 并存两套）、immer 10.2.0、reselect 5.1.1、swr 2.5.1、@xstate/fsm 1.6.5、@preact/signals-core 1.14.1                                                                                |
| 虚拟化/DnD | @tanstack/react-virtual 3.13.23；@dnd-kit 新旧两代并存：core 6.3.1 + sortable 10.0.0 + utilities 3.2.2 与 @dnd-kit/react 0.4.0 + dom 0.4.0                                                                                                                 |
| Markdown   | streamdown 2.5.0 + @streamdown/cjk 1.0.3 / code 1.1.1 / math 1.0.2 / mermaid、remark-cjk-friendly 2.0.1 + micromark-extension-cjk-friendly 2.0.1（中文排版）、use-stick-to-bottom 1.1.3、remend 1.3.0、dompurify 3.3.3、rehype-harden 1.1.8、marked 16.4.2 |
| 代码/数学  | shiki 3.23.0、highlight.js 11.11.1、katex 0.16.45、mermaid 11.14.0                                                                                                                                                                                         |
| 终端输出   | ansi-to-react 6.2.6 + anser 2.3.5                                                                                                                                                                                                                          |
| 终端       | @xterm/xterm 5.5.0 + addon-fit 0.10.0 + addon-clipboard 0.2.0                                                                                                                                                                                              |
| 编辑器     | lexical 0.42.0 全家（rich-text、markdown、table、code-core 等 23 个子包）                                                                                                                                                                                  |
| diff       | @pierre/diffs 1.1.22 + @pierre/theme 0.0.28                                                                                                                                                                                                                |
| 图表       | recharts 3.8.0、chart.js 4.5.1 + react-chartjs-2 5.3.1、echarts 6.1.0 + zrender 6.1.0、d3 7.9.0 全家（含 sankey）、@xyflow/react 12.10.2、cytoscape 3.33.2（+cose-bilkent/fcose）、dagre-d3-es 7.0.14、roughjs 4.6.6、@upsetjs/venn.js 2.0.0               |
| 文档预览   | pdfjs-dist 5.4.296 + react-pdf 10.4.1、docx-preview 0.4.0 + @extend-ai/react-docx 0.8.1、@extend-ai/react-xlsx 0.16.0、@aiden0z/pptx-renderer 1.2.4、@dukelib/sheets-wasm 0.1.21、jszip 3.10.1、qrcode 1.5.4、media-chrome 4.19.0（媒体播放）              |
| i18n       | 无 i18next/react-intl；dayjs 1.11.20（含 locale）、pinyin-pro 3.29.4                                                                                                                                                                                       |
| 其他       | rrweb 2.0.0（会话录制）、graphql 16.13.2、zod 4.6.5、ai 6.0.159 + @ai-sdk/gateway 3.0.96、tokenlens 1.3.1、@agentclientprotocol/sdk 0.21.1、@modelcontextprotocol/{client,core,server,ext-apps} 2.0.0 + sdk 1.29.0、@stripe、@arms/rum-\*（监控）          |

## T3 Code

pnpm monorepo，UI 与壳分离：`apps/web` 是唯一真正的 React UI（桌面与浏览器共用），`apps/desktop` 是 Electron 壳，`apps/mobile` 是 Expo/RN 客户端，`packages/client-runtime` 是 web/mobile 共享的客户端运行时，`packages/shared` 承载跨端契约。构建工具为 vite-plus 1.4.0（`vite` 即 `npm:@voidzero-dev/vite-plus-core@1.4.0`）。catalog 中有明确注释：服务端与 web 渲染共用同一 markdown parser 版本，防止计数与显示不一致。 [web 包][t3-web] · [desktop 包][t3-desktop] · [mobile 包][t3-mobile] · [client-runtime][t3-runtime] · [shared][t3-shared] · [catalog][t3-catalog]

| 维度      | 依赖（`catalog:` 已按 pnpm-workspace.yaml 解析）                                                                                                                                                                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 框架      | react / react-dom 19.3.0、react 类型 ~19.3.0                                                                                                                                                                                                                                                                                   |
| UI 基元   | @base-ui/react ^1.9.0（非 Radix）、@daypicker/react ^10.0.1、culori ^4.0.2（颜色科学）、@fontsource-variable/inter ^5.3.0                                                                                                                                                                                                      |
| 样式      | tailwindcss 4.3.3 + @tailwindcss/vite 4.3.3、class-variance-authority ^0.7.1、tailwind-merge ^3.4.0                                                                                                                                                                                                                            |
| 图标      | lucide-react ^0.564.0；mobile 另用 @tabler/icons-react-native ^3.44.0                                                                                                                                                                                                                                                          |
| 动效      | 无 motion/framer-motion；仅 canvas-confetti 1.9.4                                                                                                                                                                                                                                                                              |
| 路由      | @tanstack/react-router ^1.160.2（+ @tanstack/router-plugin）                                                                                                                                                                                                                                                                   |
| 状态      | zustand ^5.0.11、@effect/atom-react 4.1.2（Effect Atom，与 effect 4.1.3 绑定）、@legendapp/list 3.7.2（LegendList 虚拟列表）、@tanstack/react-pacer ^0.19.4                                                                                                                                                                    |
| DnD       | @dnd-kit/core ^6.3.1 + modifiers ^9.0.0 + sortable ^10.0.0 + utilities ^3.2.2（旧 API，未用新 @dnd-kit/react）                                                                                                                                                                                                                 |
| Markdown  | react-markdown ^10.1.0 + remark-gfm 4.0.1 + remark-math 6.0.0 + remark-breaks 4.0.0 + rehype-raw 7.0.0 + rehype-sanitize 6.0.0 + katex ^0.18.2 + hast-util-to-jsx-runtime ^2.3.6、dompurify ^3.4.17；shared 层自写 micromark/mdast directive 扩展（micromark-extension-directive 4.0.0、mdast-util-directive 3.1.0）           |
| 代码/数学 | web 包未直接引入 shiki/highlight.js；mobile 用 @pierre/highlights 0.5.0；vscodeThemeImport.ts 导入 VS Code 主题                                                                                                                                                                                                                |
| 终端      | 无 xterm：自研——Ghostty 的 libghostty-vt（C ABI）经 Zig 0.15.2 编译为 WASM，`core.ts` 产出渲染快照、`renderer.ts` Canvas 2D 批量绘制、`surface.ts` 处理输入/IME/选区/滚动，vendor symbols-only Nerd Font；README 明确"intentionally not an xterm compatibility layer" [终端 README][t3-ghostty] · [构建脚本][t3-ghostty-build] |
| 编辑器    | TipTap 3 ^3.31.3 全家（core/pm/react/starter-kit + blockquote/bold/code/code-block/heading/horizontal-rule/italic/list/strike/task-item/task-list），用于 composer 输入框                                                                                                                                                      |
| diff      | @pierre/diffs 1.7.0-beta.4、@pierre/trees 1.0.0-beta.6                                                                                                                                                                                                                                                                         |
| 图表      | 无图表库                                                                                                                                                                                                                                                                                                                       |
| 文档预览  | @betteroffice/docx 0.5.1 / pptx 0.5.1 / xlsx 0.5.1 + fonts 0.4.0 + fonts-cjk 0.4.0、pdfjs-dist 6.4.299、sql.js 1.15.0、jszip 3.10.1、tiff 7.1.3、heic-to ^1.5.2                                                                                                                                                                |
| i18n      | gt-react 11.4.18 + gt 2.27.0（General Translate，AI 翻译工作流）；mobile 用 gt-react-native 11.4.18 + @formatjs/intl-\* polyfill                                                                                                                                                                                               |
| 桌面壳    | apps/desktop：electron 44.10.1、electron-builder 26.16.1、electron-updater 6.8.9、electron-store ^8.2.0、@clerk/electron 0.1.10 + passkeys + electron-webauthn 1.3.1、@napi-rs/keyring、dbus-next 0.10.2、ffi-rs 1.3.2、playwright-core 1.64.1、tldts 7.4.2、react-grab ^0.1.32、@crowecawcaw/xa11y 0.15.4                     |
| 移动端    | apps/mobile：expo 58.0.23 + react-native 0.88.1、react-navigation 7.x、reanimated 4.7.1、nitro-modules 0.37.2、uniwind 1.13.2（RN 的 Tailwind）、react-native-pdf-jsi 6.1.0、react-native-enriched-markdown（本地 tgz 定制）、自研 native 模块 t3-terminal / t3-review-diff / t3-highlights / t3-source-text                   |
| 其他      | client-runtime：three 0.180.0（设备 3D 预览）、unbash ^5.0.0；apps/marketing 为 Astro ^7.3.5                                                                                                                                                                                                                                   |

## Kettu

单包 pnpm 项目（workspace 仅 `src/shared` 即 `@kettu/shared`），electron-vite 6 + vite 8.3.4（rolldown）构建。运行时 `dependencies` 只有 @electron-toolkit/utils、agent-device 0.21.36、decompress 4.2.1、electron-updater 6.8.9、node-pty 1.1.0；前端组件全在 devDependencies。`src/` 按进程切分：agent-host、daemon、device-host、main、preload、remote-host、renderer、shared、terminal-host。渲染器多形态：桌面 index + overlay + tray + computer-overlay 四个 HTML 入口，另有浏览器版（`vite.web.config.mts`，经加密通道连 host，hosted 模式走 relay + 账号）与 artifact 查看器（`vite.viewers.config.mts`，document/slides 两个入口按 artifact origin 服务）。 [package.json][k-pkg] · [components.json][k-components] · [shared 包][k-shared] · [viewers 构建][k-viewers] · [web 构建][k-webcfg]

| 维度      | 依赖（devDependencies，版本为本地克隆 HEAD）                                                                                                                                                                                                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 框架      | react / react-dom ^19.3.1                                                                                                                                                                                                                                                                                                          |
| UI 基元   | @base-ui/react ^1.9.0 + shadcn 新形态工作流：shadcn CLI ^4.22.1 + @shadcn/react ^0.3.1（运行时组件包，含 message-scroller）；components.json 声明 style `base-nova`、iconLibrary `hugeicons`、私有 registry `@affectui`（affectui.com，Bearer token 鉴权）；`components/ui` 下 40 个生成组件，`components/affect` 为 registry 组件 |
| 样式      | tailwindcss ^4.3.3 + @tailwindcss/vite ^4.3.3、class-variance-authority ^0.7.1、cn ^0.5.0（含 cn/vite 插件）、tw-animate-css ^1.4.0                                                                                                                                                                                                |
| 图标      | @hugeicons/react 1.1.10 + @hugeicons/core-free-icons 1.2.1（非 lucide）、material-icon-theme 5.39.0（文件类型图标）；字体 @fontsource-variable/{inter, jetbrains-mono, manrope, source-serif-4}                                                                                                                                    |
| 动效      | motion ^14.4.0（无 framer-motion）                                                                                                                                                                                                                                                                                                 |
| 状态      | zustand ^5.0.15，`src/renderer/src/stores` 下 50 个 store 文件；无 redux/swr/xstate                                                                                                                                                                                                                                                |
| Markdown  | streamdown 2.7.1 + @streamdown/cjk 1.0.4 / code 2.0.0 / mermaid 1.0.3 + remark-breaks 4.0.0 + remark-emoji ^5.0.2 + remark-math 6.0.0 + katex 0.16.47                                                                                                                                                                              |
| 代码/数学 | shiki 4.5.0                                                                                                                                                                                                                                                                                                                        |
| 终端      | @xterm/xterm 6.0.0 + addon-fit 0.11.0 + addon-web-links 0.12.0 + addon-webgl 0.19.0（WebGL 渲染）；主进程 node-pty 1.1.0                                                                                                                                                                                                           |
| 编辑器    | CodeMirror 6：codemirror 6.0.2 + commands 6.11.1 + language 6.13.1 + language-data 6.5.2 + search 6.7.2 + state 6.7.6 + view 6.43.15、@lezer/highlight 1.2.5 + @lezer/markdown 1.8.1                                                                                                                                               |
| diff      | @pierre/diffs 1.6.0 + @pierre/theming 1.0.1（打了补丁，见下）                                                                                                                                                                                                                                                                      |
| 图形      | @xyflow/react ^12.12.1 + perfect-freehand ^1.2.3（手绘笔迹，@kettu/shared 也依赖）；无图表库                                                                                                                                                                                                                                       |
| 文档      | docx 9.15.2（读取）+ pptxgenjs 4.0.1（生成/导出）+ jszip 3.10.2，落在 viewers/document 与 viewers/slides 两个独立构建；uqr 0.1.3（二维码，设备配对）                                                                                                                                                                               |
| i18n      | i18next 26.5.4 + react-i18next 17.1.0，agent-host / main / renderer 三个进程各有 i18n 入口，语言文件在 `src/shared/locales/<lang>/`                                                                                                                                                                                                |
| 其他      | react-day-picker ^9.14.0、react-resizable-panels ^4.14.7、@agentclientprotocol/sdk 2.7.0、@modelcontextprotocol/sdk 1.32.1、@noble/{ciphers,curves,hashes} 2.4.0、@expo/serve-sim 0.13.3（optional，iOS 模拟器预览）                                                                                                               |

Kettu 对上游打 5 个补丁，其中 3 个是前端行为修正，体现"组件当依赖、行为靠补丁"的取舍。 [补丁目录][k-patches]

| 补丁                     | 内容                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| @pierre/theming 1.0.1    | 修复 @pierre/diffs 1.6.0 传入的 fallbackLoader/normalizeTheme 被已发布版本忽略导致 bundled theme 无法解析；镜像 diffs 内置 resolver |
| @shadcn/react 0.3.1      | message-scroller 增加 scrolledUp ref：用户向上自由滚动时不再自动吸附回底部                                                          |
| streamdown 2.7.1         | 将打包产物中流式级联动画的每词步进下限 `MIN_STAGGER_STEP_MS` 从 4 改为 0，压平逐词动画                                              |
| @electron/notarize 2.5.0 | macOS 公证 staple 重试传参修复                                                                                                      |
| @expo/serve-sim 0.13.3   | iOS 模拟器服务修复                                                                                                                  |

## 横向对比

| 维度         | ZCode 3.18.2                                 | T3 Code（6ef2c05）                                     | Kettu（63a7d8d）                                                  |
| ------------ | -------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------- |
| 框架         | React 19.2                                   | React 19.3                                             | React 19.3                                                        |
| 组件基元     | Radix（单体 + 57 独立包）                    | Base UI                                                | Base UI                                                           |
| 组件工作流   | shadcn 风格手工组件                          | cva + tailwind-merge，无 shadcn 配置                   | shadcn CLI + @shadcn/react 运行时 + 私有 registry（工程化最完整） |
| 图标         | lucide + iconify 构建期收集                  | lucide（mobile 用 tabler）                             | hugeicons + material-icon-theme                                   |
| 动效         | framer-motion/motion + embla + lottie + rive | 无动效库（仅 confetti）                                | motion                                                            |
| 状态         | zustand + Redux Toolkit 并存、swr、xstate    | zustand + Effect Atom                                  | zustand 单轨                                                      |
| 虚拟列表     | @tanstack/react-virtual                      | @legendapp/list                                        | 未引入（streamdown/message-scroller 内部处理）                    |
| DnD          | @dnd-kit 新旧两代并存                        | @dnd-kit 旧 API                                        | @dnd-kit/react 新 API                                             |
| Markdown     | streamdown + cjk 扩展 + remark-cjk-friendly  | react-markdown 自组管线 + shared 层自写 micromark 扩展 | streamdown + cjk 扩展（打补丁调动画）                             |
| 代码高亮     | shiki + highlight.js                         | 无独立库（pierre 系组件承载）                          | shiki                                                             |
| 终端         | xterm 5 + fit/clipboard                      | 自研：libghostty-vt WASM + Canvas 2D                   | xterm 6 + webgl/web-links                                         |
| 输入框编辑器 | Lexical                                      | TipTap 3                                               | 未引富文本框架（CodeMirror 承担代码编辑）                         |
| diff         | @pierre/diffs                                | @pierre/diffs + trees                                  | @pierre/diffs + theming（补丁）                                   |
| 图表         | 四套并存 + 图可视化全家桶                    | 无                                                     | 无（xyflow + perfect-freehand 做图形）                            |
| 文档预览     | pdf/docx/xlsx/pptx 五件套（多供应商）        | betteroffice 三件套 + pdfjs + sql.js                   | docx 读取 + pptxgenjs 导出（独立 viewers 构建）                   |
| i18n         | 无框架                                       | gt（AI 翻译）                                          | i18next + react-i18next                                           |

公约数只有四项：React 19、Tailwind v4、zustand 5、@pierre/diffs。其余维度三家分歧显著，且差异与产品形态相关：ZCode 是全功能套件（图表、动效、文档预览全量引入，同一维度多库并存）；T3 是多端产品（web/mobile/marketing 分包，UI 层刻意克制，终端性能不满足于 xterm 而自研）；Kettu 是单平台工作台（依赖面最小，组件靠 shadcn 生成 + 补丁定制，唯一完整落地 i18n）。

## 对 Pamu 的选型参考

- **组件基元与工作流。** 三家都是"无头基元 + Tailwind v4 + cva/tailwind-merge"，基元在 Radix 与 Base UI 间对半。Pamu 走 shadcn 工作流时，Kettu 是唯一完整样板：`base-nova` 样式 + `@shadcn/react` 运行时（message-scroller 是现成的聊天流滚动组件，其"向上滚动不吸附"修正说明这类组件仍需产品级调校）+ 私有 registry 的分发方式。基元选 Base UI 与该工作流对齐；选 Radix 则获得更成熟的多组件生态，但偏离 shadcn 当前默认方向。
- **Markdown 渲染。** streamdown + @streamdown/cjk 已被 ZCode 与 Kettu 双验证（流式优先、CJK 友好），是 Pamu 中文优先场景的直接结论；ZCode 在其上再叠 micromark-extension-cjk-friendly 处理中文排版细节，Kettu 用补丁关闭逐词级联动画——两者都说明流式动画与中文断行需要按产品调校，选 streamdown 的成本包含这部分。T3 的反例：自组 react-markdown 管线后，为服务端与渲染一致性强行锁 parser 版本，维护面更大。
- **状态管理。** zustand 5 是唯一公约数，Pamu 单轨 zustand 即可；ZCode 的 zustand + Redux Toolkit 并存是演进包袱的实证，T3 的 Effect Atom 强绑定 Effect 全栈，均不适合 Pamu 借鉴。
- **diff 与终端。** @pierre/diffs 三家全用，是事实标准，Pamu 直接采用。终端起步用 @xterm/xterm + addon-webgl（Kettu 的当代组合；ZCode 尚在 xterm 5）；T3 自研 ghostty WASM 证明 xterm 存在性能/字体渲染天花板，但其成本（维护 Zig 工具链与 C ABI 绑定）远超 Pamu 当前阶段，仅作为长期天花板参照。
- **按需引入维度。** 图表、动效、文档预览、富文本输入框四项三家无共识：T3 无动效库与图表库仍成型，ZCode 同维度四套图表并存是反面教材。Pamu 不预引入；出现需求时再按单一库选型（图表若出现，按"一个成熟库"原则选一家）。输入框编辑器按用途分化：聊天 composer 选 TipTap 3（T3）或 Lexical（ZCode），代码/diff 内联编辑选 CodeMirror 6（Kettu，也是三家中唯一的代码编辑器用途）。
- **i18n。** 中文单语言起步可不引框架（ZCode 无 i18n 框架）；计划出海再在 i18next（Kettu，成熟生态）与 gt（T3，AI 翻译工作流）间选择，二者的切换成本主要在文案管理流程，不在渲染层。

[t3-web]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/package.json
[t3-desktop]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/package.json
[t3-mobile]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/mobile/package.json
[t3-runtime]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/client-runtime/package.json
[t3-shared]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/shared/package.json
[t3-catalog]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/pnpm-workspace.yaml
[t3-ghostty]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/terminal/ghostty/README.md
[t3-ghostty-build]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/scripts/build-libghostty-wasm.sh
[k-pkg]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/package.json
[k-components]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/components.json
[k-shared]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/shared/package.json
[k-viewers]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/vite.viewers.config.mts
[k-webcfg]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/vite.web.config.mts
[k-patches]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/patches
