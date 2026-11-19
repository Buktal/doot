# Doot 前端依赖最终选型

以 Kettu `63a7d8d` 的开源功能和实际操作为基线，参考 T3 Code 与 ZCode 的生产用法。基础 UI 采用 **shadcn/ui + Base UI（Nova）**，搭配 Tailwind v4、Zustand、Motion 与 i18next。聊天采用 **Lexical、Streamdown、Message Scroller**，文件树、分屏、差异和终端分别采用 **React Aria Tree、Ark UI Splitter、Pierre Diffs 和 xterm.js**。Doot 保存线程、审批、草稿和窗格的数据契约，各库负责通用交互。

## 已用基础与参考版本

Doot 桌面端已有 React 19、TypeScript、Vite、Tauri 2 API、opener、Bun 和 Biome。锁文件中的 React 与 React DOM 均为 19.3.1，Vite 为 8.3.8。`ui/agent` 订阅快照和增量、投影线程状态并回复交互请求。文件、PTY、设备等能力还需要各自的宿主接口。 [桌面依赖][d-deps] · [锁文件][d-lock] · [订阅与命令][d-client] · [现有交互卡][d-card]

| 参考样本 | 可核验的使用方式 |
| --- | --- |
| Kettu `63a7d8d` | `base-nova`、CSS 变量、Hugeicons 和公共 shadcn 组件构成基础。线程使用 Message Scroller，提示编辑器和文件编辑器各自创建 CodeMirror 视图。专用工作台和聊天组件中有采用 affectUI 的部分。 [组件配置][k-components] · [线程][k-thread] · [提示编辑器][k-input] · [文件编辑器][k-editor] · [许可例外][k-license] |
| T3 Code `6ef2c05` | 对话框用 Base UI，输入框用 Tiptap，时间线用 Legend List，回复用 react-markdown，文件编辑入口还使用 Pierre 的 `EditProvider`。终端维护 libghostty-vt WASM、Canvas 绘制和自己的浏览器输入层。 [对话框][t-dialog] · [输入][t-input] · [时间线][t-time] · [Markdown][t-md] · [文件编辑][t-file] · [终端][t-term] |
| ZCode `fec9759` | 本地 `zai-org/ZCode` 包含 CLI、client SDK、桌面壳和 `packages/ui`。共享 UI 明确配置 shadcn `radix-mira`，用 Lexical 的 `PlainTextPlugin` 做输入，v4 时间线直接调用 TanStack Virtual，消息和终端分别调用 Streamdown、xterm.js。另读本机 `D:\Software\ZCode\resources\app.asar`，根包为 `@zcode/desktop` 3.18.2。打包清单可佐证分发版本，表中对具体页面的归因采用源码调用点。 [仓库说明][z-readme] · [组件配置][z-components] · [输入][z-input] · [时间线][z-time] · [消息][z-md] · [终端][z-term] |

### 三个渲染层的分类对照

| 类型 | Kettu | T3 Code | ZCode |
| --- | --- | --- | --- |
| UI / 图标 | shadcn Base / Hugeicons | Base UI / Lucide | shadcn Radix / Lucide |
| 编辑 / 回复 | CodeMirror 6 / Streamdown | Tiptap / react-markdown | Lexical 纯文本插件 / Streamdown |
| 列表 / 拖放 | 线程分批装载、文件树自有窗口化 / 新 dnd kit | Legend List / 旧 dnd kit | v4 线程与文件树均用 TanStack Virtual / UI 清单包含两代 dnd kit |
| 状态 / 动效 | Zustand / Motion | Zustand、Effect Atom / CSS 和局部 confetti | Zustand、部分远程资源用 SWR / Motion |
| 文件差异 / 终端 | Pierre / xterm.js | Pierre / libghostty-vt WASM | Pierre / xterm.js |
| 日期展示 / 工具 | Intl / 计时器防抖 | Intl / TanStack Pacer | Intl / 锁文件有 Day.js、Lodash 的间接依赖 |
| 专项界面 | 工作流用 React Flow，用量页自定义图形 | Office 预览用 BetterOffice | 用量折线图用 Recharts，Office 有独立查看器 |

清单中的包无法定位到具体页面时，只记为依赖声明。输入框、时间线、文件编辑、时间格式及用量图的调用点列在各选型行。 [Kettu 清单][k-pack] · [T3 Web 清单][t-pack] · [ZCode UI 清单][z-pack] · [ZCode 趋势图][z-usage]

## 采用门槛与 GitHub 核验

2026-11-19（上海时间）查询官方 GitHub 仓库的 `stargazerCount`。直接选用的第三方库至少 **100★**。同一 monorepo 的包标注项目总星数，独立仓库分别核验。该门槛用于主动选用的直接依赖，间接依赖以实施时的锁文件记录。沿用对维护主体的偏好，个人仓库且 npm 仅列单一维护者的库只作对照。核验也区分仓库账号类型、实际维护实体和 npm 发布权限。门槛与采用规模、生态方向证据冲突时按显式豁免处理：豁免限用稳定 API、锁通过验收的版本并记录弃更时的 vendoring 兜底，本轮豁免 CodeMirror 6、CVA、lucide-react、ansi-to-react、react-resizable-panels，依据见对应行。 [GitHub 仓库 API][gh-repo] · [Base UI 发布记录][base-release] · [Lexical 发布记录][lex-release] · [Kettu 补丁][k-patches]

| 用途 | 官方仓库与本次星数 |
| --- | --- |
| 公共控件与样式 | [shadcn（含 Scroller、Questionnaire） 128,495★](https://github.com/shadcn-ui/ui) · [Base UI 11,456★](https://github.com/mui/base-ui) · [Radix（对照） 19,529★](https://github.com/radix-ui/primitives) · [React Aria 16,050★](https://github.com/adobe/react-spectrum) · [Tailwind 98,667★](https://github.com/tailwindlabs/tailwindcss) · [cn 1,762★](https://github.com/shadcn-ui/cn) · [Tailwind Variants 3,336★](https://github.com/heroui-inc/tailwind-variants) |
| 视觉资源与状态 | [Lucide 25,852★](https://github.com/lucide-icons/lucide) · [Hugeicons 1,236★](https://github.com/hugeicons/hugeicons) · [Material Icon Theme 3,040★](https://github.com/material-extensions/vscode-material-icon-theme) · [Fontsource 字体分发仓 523★](https://github.com/fontsource/font-files) · [Zustand 58,949★](https://github.com/pmndrs/zustand) · [Motion 35,344★](https://github.com/motiondivision/motion) |
| 编辑、渲染与终端 | [Lexical 24,034★](https://github.com/meta/lexical) · [Tiptap（对照） 39,075★](https://github.com/ueberdosis/tiptap) · [Streamdown 及插件 5,775★](https://github.com/vercel/streamdown) · [Shiki 13,938★](https://github.com/shikijs/shiki) · [Pierre Diffs 与 Trees（Doot 树备选） 6,580★](https://github.com/pierrecomputer/pierre) · [Ace 构建包 3,090★](https://github.com/ajaxorg/ace-builds) · [Ace 源码 27,135★](https://github.com/ajaxorg/ace) · [xterm.js 及官方插件 21,365★](https://github.com/xtermjs/xterm.js) |
| 布局、拖放、图形与配对 | [Ark UI 5,477★](https://github.com/chakra-ui/ark) · [Dockview（对照） 3,537★](https://github.com/dockview/dockview) · [FormKit Drag and Drop（对照） 1,952★](https://github.com/formkit/drag-and-drop) · [TanStack Virtual 7,199★](https://github.com/TanStack/virtual) · [React Flow 39,077★](https://github.com/xyflow/xyflow) · [Konva（对照） 15,001★](https://github.com/konvajs/konva) · [react-konva（对照） 6,448★](https://github.com/konvajs/react-konva) · [Recharts 27,722★](https://github.com/recharts/recharts) · [UnJS uqr 795★](https://github.com/unjs/uqr) |
| 时间、工具和多语言 | [date-fns 36,656★](https://github.com/date-fns/date-fns) · [date-fns/tz 267★](https://github.com/date-fns/tz) · [es-toolkit 11,397★](https://github.com/toss/es-toolkit) · [Lodash 61,311★](https://github.com/lodash/lodash) · [i18next 8,667★](https://github.com/i18next/i18next) · [react-i18next 10,069★](https://github.com/i18next/react-i18next) |
| 数据、表单与内容验证 | [TanStack Query 50,579★](https://github.com/TanStack/query) · [TanStack Router 15,324★](https://github.com/TanStack/router) · [React Hook Form 44,923★](https://github.com/react-hook-form/react-hook-form) · [Zod 44,348★](https://github.com/colinhacks/zod) · [Valibot 9,076★](https://github.com/open-circle/valibot) · [rehype-sanitize 223★](https://github.com/rehypejs/rehype-sanitize) · [KaTeX 20,526★](https://github.com/KaTeX/KaTeX) · [Mermaid 91,156★](https://github.com/mermaid-js/mermaid) · [remark-breaks 155★](https://github.com/remarkjs/remark-breaks) |
| 现有基础与开发验证 | [React 252,722★](https://github.com/react/react) · [Tauri 112,983★](https://github.com/tauri-apps/tauri) · [Vite 83,965★](https://github.com/vitejs/vite) · [Bun 96,746★](https://github.com/oven-sh/bun) · [Biome 26,132★](https://github.com/biomejs/biome) · [Playwright 100,523★](https://github.com/microsoft/playwright) · [WebdriverIO 9,885★](https://github.com/webdriverio/webdriverio) · [Tauri 官方插件 1,843★](https://github.com/tauri-apps/plugins-workspace) · [Expo 53,654★](https://github.com/expo/expo) · [React Native 126,956★](https://github.com/react/react-native) |

2026-11-19 复审另取 npm last-week 下载量交叉核验（zod 周 468,944,550 与月 1,820,826,242 比值正常，react 对照 268,618,905，口径一致）。CodeMirror 6 的原文加装饰模型最贴近 Kettu。原 GitHub 开发总仓为 7,804★，迁站前的独立核心仓 state 为 83★、commands 为 39★，两个包在 npm 列同一位维护者。last-week 里 state 下载 24,871,412 次，为 ace-builds（2,096,944 次）的 11.9 倍；Obsidian、Replit 长期生产使用，state/view/commands/language 核心 API 自 2022 年保持稳定。复审裁决：按维护主体单一的字面口径改选 Ace，会把依赖面移向采用规模小一个量级、mode 为脚本式加载的旧架构，与门槛要防范的演进风险方向相反。CodeMirror 6 记为显式豁免（限用核心稳定 API、锁通过验收版本、弃更时 vendoring 兜底），文件编辑首选随之改回 CodeMirror 6，Ace 降为对照；输入框仍优先验证 Lexical。 [CodeMirror 总仓][cm-dev] · [state 迁站][cm-move] · [commands 仓][cm-cmd] · [维护者][npm-cm] · [固定期间下载量][cm-week]

dnd kit（17,812★）和 DayPicker（6,868★）的对应 React 包各由一个 npm 账号维护，按口径只作对照。react-resizable-panels（5,485★）同为个人账号发布，但 Kettu（4.14.7，split-view 受控回写窗格树）与 ZCode（4.10.0）双家生产直用，又是 shadcn Resizable 的直接底座、本周下载 33,619,031 次——按豁免机制（采用规模与生态绑定压倒单项风险）改列分栏首选，Ark UI 降为对照。Dockview 有组织仓库，其 React 包也只列一个 npm 维护者。shadcn 模板涉及的 CVA（6,917★）和 tw-animate-css（822★）在样式行单列。 [dnd kit][npm-dnd] · [Resizable Panels][npm-panels] · [DayPicker][npm-daypicker] · [Dockview][npm-dock] · [Ark UI][npm-ark] · [CVA][cva-src] · [动画样式][tw-a]

长期维护按职责、实际接入成本和升级路径裁决。界面优先使用公开 API，编辑器、滚动和拖放各有一个状态持有方，应用保留仓库路径、落点、请求 ID 和线程锚点等产品数据。上游 Star 反映采用规模，发布主体、最近稳定版本、迁移说明及参考项目修补记录用于判断持续性。首选通过具体行为验收，备选在相应能力成为主要需求时再替换。

## 依赖接入顺序

| 接入时机 | 推荐组合 |
| --- | --- |
| 外壳与视觉基线 | React 19、TypeScript、Vite、Bun、Biome、Tauri 2 沿用现有工程。加入公开 `base-nova`、`@base-ui/react`、Tailwind v4 与 Vite 插件、`cn`、CVA 与 `tw-animate-css`、`lucide-react`、Fontsource 所用字族、Zustand、Motion、i18next 与 react-i18next。 |
| 聊天、文件与窗格 | Lexical、`@shadcn/react`、Streamdown 及所用扩展、React Aria Tree、shadcn Resizable（react-resizable-panels）、CodeMirror 6、Pierre Diffs、xterm.js 分别随对应功能接入。 |
| 专项和大规模用例 | React Flow、Recharts、日期组件、Tauri 官方插件随页面接入。TanStack Virtual、Query、Router、Zod、date-fns 和 es-toolkit 按各行的实际需求引入。 |

Nova 初始化清单默认带 CVA、Lucide 与 `tw-animate-css`，复审裁决为原样保留默认组合：registry 条目更新时保持零改写，消除逐组件替换变体调用与图标的长期差异。实现时只选实际使用的条目。Toast 复用 Base 版。命令面板采用 Base Autocomplete，避免 Command 条目另带 cmdk。日期范围直接用 Adobe 的 RangeCalendar，date-fns 只在需要日期区间运算时加入。生成后对照实际直接依赖。 [Nova 清单][registry-nova] · [Toast 清单][registry-toast] · [Command 清单][registry-command] · [Calendar 清单][registry-calendar]

## 界面基础

| 功能类型 | 最终首选 | 其他选择 | 首选依据与接入时机 | 其他选择为什么暂不首选 |
| --- | --- | --- | --- | --- |
| 按钮、菜单、弹层、选择器 | **shadcn/ui + `@base-ui/react`，Nova 样式（`base-nova`）** | shadcn + React Aria（`aria-nova`）<br>shadcn + Radix | **基础。**用公开 shadcn registry 的 `base-nova` 起步，组合、定位、焦点与无障碍行为交给 Base UI。Kettu 的菜单用 Portal、Positioner、Popup，T3 的 Dialog 也直接调用 Base UI。Doot 维护主题变量和交互命令，升级时只核对实际使用的生成组件。 [Kettu 配置][k-components] · [菜单实现][k-menu-base] · [T3 对话框][t-dialog] · [shadcn 的默认选择][base-default] | **React Aria** 也有官方 Nova，树和日期范围尤其合适。全局改用它，每个菜单与弹层都要重新核对状态选择器、组合 API 和焦点时序。这两项专项控件可单独采用。<br>**Radix** 有 ZCode 实例。其 `asChild`、`data-state` 等与 Kettu 的 Base 组件写法不同。已有大量 Radix 组件可复用时，这笔成本才有回报。 [shadcn 三套基元][aria] · [官方迁移对照][sh-primitives] · [ZCode 配置][z-components] |
| 主题、间距、密度与类名 | **Tailwind CSS v4 + `@tailwindcss/vite`、CSS 变量、`cn`、CVA、`tw-animate-css`**（复审由 Tailwind Variants 翻转） | CSS Modules + CSS 变量<br>vanilla-extract<br>Tailwind Variants lite | **基础。**主题值集中管理，类名冲突由 `cn` 处理。复审把 Nova 默认的 CVA 与 `tw-animate-css` 原样保留：CVA 本周 87,360,610 次下载，是 shadcn 全量 registry 组件的变体机制，保留默认即消除每次组件更新时的改写差异；其 npm 单维护者按豁免处理——零依赖、API 多年未变，弃更时 vendoring 兜底。Tailwind v4 的最低目标为 Safari 16.4、Chrome 111、Firefox 128，桌面发布以相应 WebView 能力验收。 [shadcn 安装][sh-install] · [类名合并][cn] · [CVA][cva-src] · [Nova 默认依赖][registry-nova] · [Tailwind 浏览器支持][tailwind-support] · [视觉参数][k-tokens] | **CSS Modules** 适合独立样式。但全局采用会让每次 shadcn 更新都要转换模板类名。<br>**vanilla-extract** 提供类型化主题，也引入另一套样式编译和声明。跨产品共享类型化主题时更有收益。<br>**Tailwind Variants lite** 由 HeroUI 组织维护，本周 7,244,030 次下载，能力覆盖 CVA；不采用的原因是替换默认后每个 registry 条目都要改写变体调用，形成随更新反复支付的长期差异。 [Tailwind Variants][variants] · [动效样式上游][tw-a] · [CSS Modules][css-modules] · [vanilla-extract 的 Vite 集成][vanilla-vite] |
| 界面图标与文件图标 | **界面用 `lucide-react`，文件树用 `material-icon-theme`**（复审由 Hugeicons 翻转） | Hugeicons（Kettu 用）<br>Tabler<br>VS Code Seti（文件） | **基础 / 文件树接入。**Lucide 25,852★、本周 140,185,445 次下载，是 shadcn 全部 registry 组件与文档示例的默认图标：生成组件零改写、升级 diff 最小。lucide-icons 组织维护、ISC 许可；npm 仅列一位发布者，按豁免处理（采用规模与生态绑定压倒单项风险）。文件树仍用 Material Icon Theme 匹配文件名、扩展名、目录和展开状态，Provider 标志分别核对图源授权。 [Lucide][lucide] · [T3/ZCode 用例][t-pack] · [文件图标映射][k-fileicon] · [Provider 图源][k-marks] | **Hugeicons** 是 Kettu components.json 的指定项，画风属产品层可选差异；但免费子集之外由品牌账号商业引流，shadcn 生态组件不携带其引用，采用即引入逐组件替换图标引用的持续成本。确需其画风时改 components.json 的 iconLibrary 一项。<br>**Tabler** 图标覆盖广，仍须逐项挑选同义图形并校准轮廓。<br>**Seti** 有现成文件关联，但文件图形和配色不同。 [Kettu 配置][k-components] · [Hugeicons 许可][huge] · [Tabler][tabler] · [Seti 图集][seti] |
| 字体与中文回退 | **Fontsource 本地可变字体 + 平台中文字体栈** | 按上游许可自行打包同款 WOFF2<br>只用系统字体 | **基础。**随包分发同款字体可跨平台复测换行与截断。核对 Inter 正文、JetBrains Mono 代码、Source Serif 4 和 Manrope 的实际落点，再配置中文回退。 [Kettu 字体角色][k-fonts] · [Fontsource][fontsource] | **自行打包同款 WOFF2** 能做到相同字形，代价是自行追踪来源版本、字重、子集和许可文件。若必须固定某个历史字体文件，可选它。<br>**仅用系统字体** 最省分发成本，但 Windows、macOS 的正文和等宽字形度量会不同，消息换行和侧栏截断也会变。 |
| 跨组件界面状态 | **`zustand`，控件临时状态用 React 本地状态** | React reducer + Context<br>Redux Toolkit | **基础。**窗格布局、焦点和草稿通过 Zustand 选择器按职责订阅。局部控件用 React 状态，编辑器持有使用中的选区和撤销。线程、轮次及交互请求由 Rust Runtime 提供，UI 从快照及增量投影。 [Kettu 视图状态][k-view] · [Zustand][zustand] · [Doot 投影][d-projection] | **reducer + Context** 适合局部流程。Context 值改变时订阅该 Context 的组件会更新，跨窗格高频状态就要拆分 Provider 或另加订阅层。<br>**Redux Toolkit** 的 action、中间件和 DevTools 在复杂客户端业务流中很有价值。Doot 的主要业务事件已有 Rust 流，视图开合和焦点用这些机制会多维护一套分发定义。 [React Context][react-context] · [Redux Toolkit][redux] |
| 动效 | **CSS 过渡 + `motion` 的 `motion/react`** | 原生 CSS + Web Animations API<br>React Spring | **基础。**悬停和颜色用 CSS，跨布局、退出和可打断的弹簧交给 Motion，跟随减少动效设置。Kettu 已用 Motion 14，抽样核验了 14.14.0 的 `motion/react` 指针手势。 [Kettu 清单][k-pack] · [Motion 布局动画][motion] · [减少动效][motion-reduce] · [Motion 更新记录][motion-changes] | **CSS + Web Animations API** 适合孤立元素。跨组件重排、卸载前的退出和中断后续播需要自行测量并协调生命周期。<br>**React Spring** 很适合精调弹簧和进入退出。工作台还要处理共享元素和重排，Motion 的 `layout` / `layoutId` 减少这部分测量代码。 [React Spring 过渡][spring] · [Motion 布局][motion] |
| 中英文与格式化 | **`i18next` + `react-i18next`，数字和日期用 `Intl`** | FormatJS（react-intl）<br>Lingui | **基础。**按功能装载中文和英文资源，支持运行时切换。参考组合为 Kettu 当前的 i18next 26 / react-i18next 17。升级主版本前分别回放复数、长文案、快捷键标注与分包加载。数字和日期交给 `Intl`。 [Kettu 资源装配][k-i18n] · [Kettu 清单][k-pack] · [react-i18next][i18n] | **FormatJS / react-intl** 很适合以 ICU 消息描述符、复数规则为核心的目录，当前文案没有依赖该格式。<br>**Lingui** 的提取、翻译、编译流程适合专门维护消息目录的团队。现有双语资源可直接加载，新增编译步骤节省的人工较少。 [FormatJS][formatjs] · [Lingui 工作流][lingui] |
| 站内 Toast 与操作反馈 | **shadcn Base Toast / `@base-ui/react/toast`**，进度用现有 Progress | Sonner<br>手写提示和队列 | **基础。**公开 Toast 复用已有 Base UI，覆盖动作、堆叠、自动消失和可访问播报。跨窗口系统通知由宿主承担。 [shadcn Toast][sh-toast] · [Toast registry][registry-toast] · [Base UI Toast API][base-toast] | **Sonner** 有易用 API，但会增加一套提示机制，其 shadcn 条目还引入 `next-themes`。<br>**手写队列** 可用于单个固定状态，但关闭、焦点恢复、读屏播报和并发堆叠要长期维护。 [Sonner registry][registry-sonner] · [Base UI Toast API][base-toast] |

## 线程与工作台

| 功能类型 | 最终首选 | 其他选择 | 首选依据与接入时机 | 其他选择为什么暂不首选 |
| --- | --- | --- | --- | --- |
| **消息输入框** | **Lexical 纯文本扩展**，`lexical`、`@lexical/react`、`@lexical/extension`、`@lexical/plain-text`、`@lexical/history` | Tiptap（T3 Code）<br>原生 `textarea` + 候选层<br>CodeMirror 6（Kettu，对照） | **随聊天接入。**编辑态用 `LexicalExtensionComposer`、`PlainTextExtension` 和 `HistoryExtension`。Kettu 发送 Markdown 原文，ZCode 展示了纯文本与文件引用节点的组合。Chromium 样例已用 Lexical 0.53.0 验证空行、前后空格、Markdown 标记、中文文本往返及整块引用删除后撤销。即时显隐排版和中文输入法选词回车在目标 WebView 验收。草稿协议保存原文及引用，编辑器节点数据留在编辑器边界。 [Kettu 输入与即时排版][k-inputmd] · [Kettu 组合态][k-prompt] · [ZCode 输入][z-input] · [序列化入口][z-serialize] · [Lexical 接入][lex-start] | **Tiptap** 活跃，开源核心与 Mention 足够。富文本序列化通常会规范化拼写，比如把 `__粗体__` 输出成 `**粗体**`，T3 为光标和源码另写映射。若转为文档编辑，优先级上升。<br>**textarea** 直接交付原文，行内不可分割标签和随光标显隐 Markdown 会需要额外展示层。<br>**CodeMirror 6** 的原文加装饰在技术上最贴近，豁免裁决后已用于文件编辑；输入框不选它，是因为文件引用节点、IME 选词与即时排版的组合态在 Lexical 节点模型里更直接，ZCode 有同场景生产实例。 [Tiptap 粗体源码][tiptap-bold] · [T3 源码与选区][t-source-map] · [Tiptap Markdown 状态][tiptap-md] · [Kettu 引用节点][k-chips] |
| **工具审批与问答** | **审批用本地 shadcn 卡片，多题用 `@shadcn/react/questionnaire`** | React Aria RadioGroup / CheckboxGroup 组装<br>React Hook Form | **随聊天接入。**审批卡沿应答契约使用同一组操作，多题用 `@shadcn/react/questionnaire` 管理逐题、单多选、自由输入和提交。它与滚动共享 shadcn 运行包。Doot 持有请求 ID、选项 ID、保护输入和最终提交状态，验收覆盖选项原样回传、重复请求和焦点返回。 [Doot 交互卡][d-card] · [Kettu 问题卡][k-question] · [审批卡][k-permission] · [Questionnaire][questionnaire] | **React Aria RadioGroup / CheckboxGroup** 能处理每一题的选择，题间导航、自由输入、汇总提交和焦点切换需要 Doot 编排。只有一题时直接用现有控件就够。<br>**React Hook Form** 能收集值和校验，多题键盘流程与界面仍要实现。问答结构演变成联动配置表单时再考虑。 [Questionnaire 的导航与提交][questionnaire] · [表单 API][rhf] |
| **回复 Markdown（只读）** | **`streamdown` + `@streamdown/cjk` + `remark-breaks`**，随实际内容加载代码、数学、Mermaid 插件 | `react-markdown` + remark/rehype（T3 Code）<br>`markdown-it` + 自有 React 展示层 | **随聊天接入。**Streamdown 负责流式分块和未闭合语法，CJK 处理中文标点与标记边界，`remark-breaks` 按 Kettu 保留软换行。代码用 `@streamdown/code`，公式用 `@streamdown/math`，CSS 与 KaTeX 解析器锁同一版本。图表用 `@streamdown/mermaid`。Tailwind 扫描 core 与接入的插件。复制、引用、项目文件、Provider 引用和附件链接统一走应用渲染入口。 [Kettu 渲染器][k-md] · [公式和换行][k-remark] · [Streamdown 安装与 CSS][stream-setup] · [数学插件][stream-math] · [remark-breaks][remark-breaks] | **react-markdown** 的 AST 插件很灵活，T3 也另写了增量渲染逻辑。固定文档或需完全控制语法树时很合适。<br>**markdown-it** 默认产出 HTML。要在回复里挂文件引用、复制按钮和交互工具卡，须额外做 token 到 React 的映射并处理流式边界。 [T3 增量渲染][t-md-incremental] · [markdown-it 输出][markdownit] |
| **代码高亮（只读）** | **Shiki 4**，经 `@streamdown/code` 和 Pierre 使用，独立高亮入口确需 API 时再声明直依赖 | highlight.js<br>Prism | **随代码块与 Diff 接入。**聊天与 Diff 用同一 TextMate 主题和亮暗配色。`@streamdown/code` 2.0.1 依赖 Shiki 4，Pierre 1.6.4 同时兼容 3 或 4，锁文件优先收敛到同一主版。编辑器继续用自己的语言模式，避免输入区重复着色。 [Shiki][shiki] · [Kettu 主题][k-code-theme] · [Streamdown Code 发布][npm-stream-code] · [Pierre 发布][npm-pierre] | **highlight.js** 的语言检测适合缺少语言标记的代码片段，但着色类与 TextMate 主题不同，需为聊天与 Diff 另做标记和配色映射。<br>**Prism** 适合静态代码与 CSS 主题，同样要维护另一套语法 token 和主题。若项目已用 Prism 统一文档，再评估共享价值。 [highlight.js][hljs] · [Prism][prism] |
| 工具输出 ANSI 转义 | **`ansi-to-react`**（ZCode 同款） | anser + 自包组件<br>`strip-ansi` 后纯文本 | **随聊天接入。**工具卡与执行回显保留 ANSI 颜色序列，输出为 React 元素，直接套用主题与文本选择。本周 682,707 次下载，npm 单一维护者按微库豁免（纯转换函数，vendoring 成本极低）。 [取证][z-ansi] · [npm 包][ansi-npm] | **anser** 本周 24,578,324 次下载（Jest 消息格式化驱动），输出 HTML 字符串，需自包组件并处理转义，作为实现对照。<br>**strip-ansi** 直接丢弃序列，仅适合纯文本日志位。 [anser][anser] |
| **消息跟随与历史滚动** | **`@tanstack/react-virtual` 卸载式虚拟化 + `@shadcn/react/message-scroller` 锚定**（2026-11-19 用户裁决：虚拟列表第一天启用，取 ZCode 形态；二审的 content-visibility 渐进方案降为回退） | content-visibility 渐进方案（二审方案，回退位）<br>Legend List（T3 Code）<br>use-stick-to-bottom（退化路径） | **随聊天接入，第一天即虚拟化。**用户裁决跟随 ZCode 生产形态：ZCode v4 时间线以 `useVirtualizer` 承载消息（生产 3.13.23，Doot 直取 3.14.26，同一 3.x 主线），并为前插卸载写了恢复抑制逻辑（ConversationTimeline.tsx），其交互体验经用户日常使用认可。MessageScroller 保留锚定职责（贴底跟随、前插保位、回底），shadcn 官方即提供两者组合示例。Doot 管分页装载、按线程持久化阅读锚点，**应用内线程搜索随聊天第一天交付**——未渲染内容浏览器 Ctrl+F 不可达，搜索为其兜底（上界显形）。组合样例随聊天立项验收。Kettu 对 message-scroller 0.3.1 的补丁在升级时对照。 [ZCode 时间线][z-time] · [Message Scroller][scroller] · [shadcn 虚拟化示例][scroller-virtual] · [TanStack 聊天场景][virtual-chat] | **content-visibility 渐进方案**（Kettu 生产形态：首屏窗口+按批补渲染+屏外跳过绘制，DOM 保留故浏览器查找与跨消息选择无损）作为 TanStack 路线交互受损时的回退，保留全部取证。<br>**Legend List** 提供尾部跟随和前插锚定的成品虚拟化，采用即引入另一套列表约定。<br>**use-stick-to-bottom**（ZCode 采用）是 `@shadcn/react` 运行包不稳定时的退化路径，只管跟随。 [Kettu 线程窗口化][k-thread] · [Kettu content-visibility][k-cv] · [Legend List][legend-list] · [use-stick-to-bottom][stick] · [T3 时间线][t-time] |
| 项目与变更文件树 | **React Aria Tree**，大树配同库 **Virtualizer**，两种树复用行渲染模式 | `@pierre/trees` 1.0.0（T3 Code 使用测试版）<br>TanStack Virtual 配自建文件树（ZCode） | **随文件树接入。**在 React 中组合行内动作、上下文菜单、图标、Git 状态和统一的跨区指针操作，直接复用 Aria 的层级、选择、方向键和焦点。Tree 已进入 react-aria-components 稳定包（1.22.1 subpath 导出；Sections 尚 alpha，Doot 不用），大树配 `@react-aria/virtualizer` 4.2.1。Tauri 持有路径事实和文件操作，前端投影同一份目录数据及变更。 [React Aria Tree][ra-tree] · [Virtualizer][ra-virtual] · [Kettu 文件树][k-tree] · [目录数据][k-files-store] | **Pierre Trees** 已过基本挂载和选择测试，内建虚拟化、搜索、重命名、Git 祖先状态，可明显缩短只读树。项目树还要从树跨区拖到终端和输入框，T3 从原生 DragStart 接它。1.0.0 的 Shadow DOM 和自有行模型需要桥接，内部还固定 Preact 测试版。合并为一套直接可组合的 React 行更可控。<br>**TanStack Virtual 自建树** 只节省视窗测量，层级角色、展开后焦点、多选与键盘行为仍由 Doot 实现。 [Pierre Trees API][pierre-trees] · [1.0.0 包][npm-pierre-trees] · [T3 文件树][t-pierre-tree] · [ZCode 文件树][z-tree] |
| 通用长列表与虚拟化 | **普通列表保持原生滚动，达到实际规模后用 `@tanstack/react-virtual`** | React Aria Virtualizer<br>Legend List | **按需。**TanStack Virtual 提供无 UI 布局和动态测量，适合任意设置、Marketplace 或日志行。语义树及消息时间线分别使用其控件承载。 [TanStack Virtual][virtual] · [ZCode 文件树][z-tree] | **React Aria Virtualizer** 适合已经采用其集合模型的树、列表和表格。任意工作台行可能需要先改成该模型。<br>**Legend List** 更适合 React Native 与 Web 共用组件以及末尾跟随。桌面任意布局只需要测量与可见范围。 [React Aria 虚拟化][ra-virtual] · [Legend List][legend-list] |
| 拖放和排序 | **Motion `onPan` 指针手势 + Doot 的落点／移动命令**，独立单列表按需用同库 Reorder | FormKit Drag and Drop<br>dnd kit<br>Atlassian Pragmatic Drag and Drop<br>SortableJS（`forceFallback`） | **随工作台接入。**用已有 Motion 管指针手势，Doot 保留跨窗格四边、线程与标签排序、文件拖到终端／输入框、取消和键盘移动规则。单列表与跨区共用行时使用同一手势。Motion 14.14.0 的样例通过鼠标出源控件命中目标、取消且不提交两个检查，浏览器没有触发 HTML5 DragStart。外部系统文件走 Tauri 原生事件。 [Motion 指针手势][motion-pan] · [Motion Reorder][motion-reorder] · [Kettu 工作台落点][k-drag-model] · [Kettu 标签][k-termtabs] · [Tauri Windows 拖放][tauri-drop] | **FormKit 0.7.0** 的 `nativeDrag: false` 发布实现跳过非移动平台的鼠标 `pointermove`，复测拖不到空目标列表。<br>**dnd kit** 的指针、键盘和碰撞 API 最贴近 Kettu，个人维护仓按本次口径只作对照；新代 `@dnd-kit/react` 0.5.x 本周已 3,166,927 次下载，生态在迁移中。回退触发条件：自研手势超出指针拖放与落点模型、需要键盘排序或多容器碰撞时改用它，并接受代际 API 变更成本。<br>**Pragmatic DnD** 依赖 HTML5 Drag and Drop，和 Windows Tauri 原生文件拖入争用。<br>**SortableJS** 有鼠标回退，主要面向可排序 DOM，同一次拖动的跨工作台落点和 React 状态仍要适配。 [FormKit v0.7.0 源码][formkit-mouse] · [dnd kit 传感器][dnd-sensors] · [T3 用例][t-drag] · [Pragmatic DnD][pragmatic] · [SortableJS][sortable] |
| 分栏与面板尺寸 | **`react-resizable-panels`，经 shadcn Resizable 条目使用**（2026-11-19 二审由 Ark UI 翻转，豁免见采用门槛一节） | Ark UI Splitter（原首选，降为对照）<br>Dockview Gridview / Splitview<br>Jupyter Lumino SplitPanel<br>CSS Grid + 自建分隔条 | **随分屏接入。**双家参考项目生产直用：Kettu 4.14.7 在 split-view 以 `ResizablePanelGroup` 的 `onLayoutChanged` 把比例受控回写窗格树，与 Doot 窗格持久化同构；ZCode 4.10.0 在用。shadcn Resizable registry 以它为底座，生成组件零改写；本周下载 33,619,031 次；受控尺寸、嵌套、最小值、键盘调节齐备。npm 单一维护者按豁免处理：限稳定 API、锁验收版本、弃更时 vendoring 兜底。 [Kettu 分屏][k-split] · [布局规则][k-layout] · [shadcn Resizable][sh-resize] · [面板包发布信息][npm-panels] | **Ark UI** 组织维护、splitter API 完整、5.40.0 样例已过键盘调节与受控回写，但为单一控件引入第二套基元库且样式自写；豁免口径变化或其能力不敷时回退。<br>**Dockview** 有网格和序列化，若开放用户自组织停靠、浮窗或标签组，价值更高。现有窗格树再映射到它的面板 API 会增加同步工作。空间键盘导航属企业版。<br>**Lumino** 的 SplitPanel 采用 Widget 生命周期，React 需要桥接挂载和销毁。<br>**自建 CSS Grid** 要另写指针捕获、最小尺寸和键盘调节。 [Ark Splitter][ark-split] · [Ark 发布][npm-ark] · [Dockview 类型][dock-types] · [功能分级][dock-license] · [Lumino][lumino] |
| 搜索面板与命令面板 | **shadcn Base Dialog + Base UI Autocomplete**，需保存选中值时用 Base UI Combobox | shadcn Command（cmdk）<br>shadcn Dialog + React Aria ComboBox / ListBox | **功能接入。**搜索、键盘高亮、分组和弹层焦点可复用基础 UI。排名由 Doot 根据路径、线程和命令类型算一次，用 `filter={null}` 把排好的结果交给允许自由输入的搜索框。 [Kettu 搜索入口][k-search] · [Base UI Autocomplete][base-auto] | **cmdk** 提供成熟的命令面板，ZCode 有实例。要保留 Doot 自有顺序须关闭其内部过滤，基础 UI 已覆盖输入及键盘行为，再加一个列表实现收益有限。<br>**React Aria ComboBox / ListBox** 也适用，但会为同一弹层引入另一套集合与焦点组合。已有统一 Aria 表单体系时较合适。 [cmdk][cmdk] · [ZCode 用法][z-command] · [React Aria ComboBox][ra-combo] |
| **项目文件编辑** | **CodeMirror 6**（`codemirror`、`@codemirror/{state,view,commands,language,search}`、`@lezer/highlight`，按需 `@codemirror/language-data`），Kettu 同款（复审由 Ace 翻转） | Ace（`ace-builds`，对照）<br>Monaco Editor<br>Pierre `EditProvider`（T3 Code） | **随文件编辑接入。**行号、选区、撤销、折叠、搜索由 state/view/commands/search 核心包复用，Kettu 生产调用点已核（自建薄封装）。ESM/TS 原生、Vite 直打，本周核心包 24,871,412 次下载为 ace-builds 的 11.9 倍，维护与豁免判定见采用门槛一节。Doot 负责文件编码、换行、脏状态、磁盘冲突和外部更新。组合输入、切签撤销、超大文件已过 Chromium 样例（见小样验证），交付前在 WebView2 实测真实输入法与渲染。 [Kettu 编辑器][k-editor] · [Kettu 文件页][k-file] · [CodeMirror 总仓][cm-dev] | **Ace** 由 ajaxorg 组织维护、久经生产，但 mode 为脚本式加载、架构早于 ESM 生态，采用规模低一个量级；作为豁免推翻后的对照保留。<br>**Monaco** 适合需要语言服务、补全和代码操作的 IDE，当前文件查看／编辑会增加 worker 和语言资源管理。其官方列明移动浏览器支持限制。<br>**Pierre EditProvider** 可与 Diff 共用视图，T3 已采用，但上游仍标为实验性，作为长期编辑入口须承担 API 变更。 [Ace 编辑 API][ace-api] · [Ace 发布][npm-ace] · [Monaco 官方说明][monaco-faq] · [T3 编辑入口][t-file] · [Pierre 编辑状态][pierre-edit] |
| **代码 Diff 与行级交互** | **`@pierre/diffs`**，大差异按需用 worker | Monaco DiffEditor<br>Git 补丁文本 + 自有只读行视图 | **功能接入。**三个项目都直接使用 Pierre。统一／并排、词级着色、行号、注释插槽可共享。Doot 仅接审批、行选区与跳转文件。升级复测大差异的主题切换及 worker。 [Kettu 工具卡][k-diff] · [文件页][k-filediff] · [T3][t-diff] · [ZCode][z-diff] · [Pierre][pierre] | **Monaco DiffEditor** 适合本就以 Monaco 为文件编辑器的 IDE。当前会同时带入第二个编辑器及其文本模型，还要嵌入审批和引用控件。<br>**自建补丁行视图** 足以显示纯文本，但上下文折叠、并排对齐、词级高亮及行注释会变成长期自研。 [Monaco][monaco] · [Pierre 展示能力][pierre] |
| 交互终端 | **`@xterm/xterm` + `@xterm/addon-fit`、`@xterm/addon-web-links`**，按能力启用 `@xterm/addon-webgl` | Coder 的 ghostty-web<br>libghostty-vt WASM + 自有 Canvas 终端（T3 Code） | **随终端接入。**xterm 负责字符、选区、绘制、链接和输入，Tauri/Rust 提供 PTY、字节流、限速回压、重连和人／Agent 交接。Kettu 与 ZCode 都采用 xterm，WebGL 加速可降级。 [Kettu 终端][k-term] · [ZCode 终端][z-term] · [xterm 插件][xterm] · [终端流控][xterm-flow] | **Coder ghostty-web** 提供 xterm 风格 API，也需交付 Ghostty 的 WASM 并逐项核对链接、尺寸适配和绘制回退。确有 VT 解析差异时值得试。<br>**libghostty-vt + 自绘 Canvas** 可精确控制渲染，T3 的实现还涵盖 IME、选区、复制与字体，这些都要由团队跟随 WebView 持续维护。 [Coder ghostty-web][ghostty-web] · [T3 浏览器输入与绘制][t-term] |

## 数据、时间与通用工具

三个项目都有直接使用 `Intl` 的界面代码。Kettu 的例程与会话格式器使用它，T3 的时间戳模块按语言与格式缓存实例，ZCode 在用量与会话分享页直接调用。ZCode 锁文件里的 ExcelJS 会带入 Day.js，其他依赖也会带入 Lodash。三个项目所检查的 Kettu 根渲染依赖、T3 `apps/web`、ZCode `packages/ui` 清单均未把 Day.js 或 Lodash 声明为直接依赖。 [Kettu 日期与数字][k-formats] · [T3 时间戳][t-formats] · [ZCode 用量日期][z-formats] · [ZCode 锁文件][z-lock] · [三者清单之一 Kettu][k-pack] · [T3][t-pack] · [ZCode][z-pack]

| 功能类型 | 最终首选 | 其他选择 | 首选依据与接入时机 | 其他选择为什么暂不首选 |
| --- | --- | --- | --- | --- |
| 通用集合、对象与函数 | **标准库 Array / Map / Set，出现多处复杂工具需求再用 `es-toolkit`** | Lodash 的 ESM 版 `lodash-es`<br>Remeda | **按需。**排序、投影和简单去重直接用标准库。出现多处按键去重、深比较或可取消防抖时，把所需函数统一从 es-toolkit 引入，类型定义随包维护。 [es-toolkit][estool] · [现有投影][d-projection] | **lodash-es** 成熟、函数覆盖广，保留已有 Lodash 行为时优先。Doot 目前没有这样的调用面，仅为个别操作引入库和相应 TS 声明收益小。<br>**Remeda** 擅长类型推导与 `pipe` 组合。当前只有零散函数需求，采用整套流水线写法会多出一套团队约定。 [Lodash][lodash] · [Remeda][remeda] |
| 时间、时区、金额与本地化数字 | **显示用 `Intl`，日期区间运算用 `date-fns`，显式跨时区再配 `@date-fns/tz`** | Luxon<br>Day.js + UTC / Timezone 插件 | **按需。**时间戳、相对时间、币种和百分比直接用 `Intl`。按日或周汇总时再用 date-fns。明确按 IANA 时区跨夏令时计算时才加 tz。例程的下次运行时间由宿主给出。 [ECMA-402][intl-spec] · [date-fns][date-fns] · [时区包][date-tz] | **Luxon** 把时区、区间和时长建模为对象。若业务围绕多时区排程运算，它很合适。当前页面主要展示宿主给出的时间，用它要额外转换对象。<br>**Day.js** 很适合已有链式日期 API 的项目。这里仅显示时间即可用 `Intl`，跨区计算要先在共享入口注册 UTC 和 Timezone 插件。date-fns 可把时区作为运算参数显式传给函数，较容易复测同一时刻在两地的结果。Day.js 的个人维护仓也影响本轮直接采用的优先级。 [Luxon][luxon] · [Day.js 时区依赖][dayjs-tz] · [Day.js 仓库][dayjs-repo] |
| 防抖、节流、批量刷新 | **视觉更新用 `requestAnimationFrame`，搜索与草稿防抖复用 es-toolkit 或一个可取消的计时器** | TanStack Pacer<br>Lodash debounce / throttle | **按需。**渲染合并到下一帧，草稿切换线程前要能立刻写回，搜索新请求可取消。线程事件依序投影，不能用节流丢掉中间事件。 [Kettu 搜索防抖][k-delay] · [T3 存储][t-delay] · [Doot 投影][d-projection] | **TanStack Pacer** 除防抖还管限速、异步排队和批处理，T3 确有使用。当 Doot 出现跨功能队列及背压时它更值。<br>**Lodash debounce / throttle** 有成熟的取消与立即执行接口，若项目已有 lodash-es 直接复用即可。目前仅为这两项新增第二套工具库会增加升级面。 [Pacer][pacer] · [Lodash][lodash] |
| 异步读取与请求缓存 | **线程走现有 Rust 订阅，Marketplace 等可重取列表用 `@tanstack/react-query`** | SWR<br>原生 fetch + AbortController | **按需。**Marketplace 等可重取资源需要跨页面共享、按键失效和修改后刷新时采用 Query。一次性操作直接调用，运行中的线程继续消费 Rust 的有序事件。 [Doot 客户端][d-client] · [Query 失效机制][query-invalidate] · [TanStack Query][query] | **SWR** 同样有缓存、重新验证和 mutation，ZCode 已使用。若页面只有读取与刷新，它更简洁。复现 Kettu 的安装、卸载后需要刷新相关列表，Query 的查询键与失效 API 更贴合。<br>**fetch + AbortController** 适合单请求。跨页面去重、共享缓存和失效要自行补齐。 [SWR 变更与重新验证][swr-mutate] · [ZCode 读取][z-cache] · [Kettu 安装动作][k-market-actions] |
| 搜索匹配与索引 | **命令和项目按 Kettu 的匹配顺序，从原文计算高亮范围。全文搜索由宿主提供命中** | FlexSearch<br>Orama | **基础匹配 / 索引按需。**命令面板统一算归一化、等级和命中字符范围。先锁定中文、路径、同名线程的优先顺序。线程全文和项目内容由宿主检索，前端呈现命中和跳转。 [Kettu 匹配][k-search-model] · [ZCode 排名][z-search-model] | **FlexSearch** 能加速大规模本地全文索引，但小量候选也要维护索引生命周期，默认排序仍须调成 Kettu 的顺序。<br>**Orama** 的结构化字段和全文搜索适合可离线查询的大目录。当前真源在宿主，引入后会多一份索引及跨端失效逻辑。 [FlexSearch][flex] · [Orama][orama] |
| 导航、返回与深链 | **桌面工作台用 Doot 视图历史，Web 配对／分享有独立 URL 时采用 `@tanstack/react-router`** | React Router<br>浏览器 History API | **桌面基础 / Web 按需。**窗格树管理活动线程及已打开的窗格。Web 配对、分享或线程有独立地址时，再用 TanStack Router 约束路径和搜索参数。桌面返回需恢复正确窗格与焦点。 [Kettu 历史][k-history] · [T3 路由][t-router] · [类型化搜索参数][router-search] | **React Router** 也成熟，有声明式、数据与框架模式。当前只有多个类型化 URL 才值得加路由，TanStack 有 T3 同场景样本。若 Web 成为以 loader/action 为主的站点，可选 React Router。<br>**History API** 足以处理单个入口，一旦增加嵌套路由、搜索参数与前进后退，就要自建匹配和序列化。 [React Router 模式][react-router] · [TanStack Router][router] |
| 快捷键与命令派发 | **按作用域共用一份命令定义，复用控件键盘行为与原生 KeyboardEvent** | TanStack Hotkeys<br>React Aria 的键盘交互 hooks | **基础。**菜单、快捷键和键盘移动共用命令。编辑器、终端、弹层优先处理所属按键，再看 WebView、宿主菜单和输入法组合态。 [Kettu 按键派发][k-keys] | **TanStack Hotkeys** 能减少可重映射快捷键与组合键序列的工作。目前主要复杂性是编辑器、终端与宿主谁接收按键，这个决策仍由 Doot 负责。<br>**React Aria useKeyboard** 适合单个控件，而应用命令还来自桌面菜单和窗口。在树内部可直接复用它。 [TanStack Hotkeys][hotkeys] · [React Aria useKeyboard][ra-keyboard] |
| 设置表单 | **简单字段用 React 与 shadcn，不预设表单库**（2026-11-19 用户裁决：三家均未直接采用，真有需要再评估） | react-hook-form（原首选，降为对照）<br>TanStack Form<br>React Aria Form | **按需。**React 和 shadcn 足以管理独立开关。Agent 问答按请求 ID 和选项 ID 回复 Runtime。用户裁决先不引入表单库，出现联动、脏字段、可增删字段组等实际需求时再评估。 [动态字段][rhf-array] · [现有问答][d-card] | **React Hook Form** 的 `useFieldArray` 与提交状态在联动和重复字段多时直接减少代码；按用户裁决降为对照，触发时优先复评。<br>**TanStack Form** 的字段订阅、跨字段类型和细粒度校验适合大量复杂联动。目前为少数设置项建立较完整的表单模型收益较小。<br>**React Aria Form** 擅长原生约束和可访问错误呈现，动态数组与脏字段的业务状态仍需组织。 [TanStack Form][tform] · [React Aria Form][ra-form] |
| 外部输入校验 | **集中手写类型守卫**。跨边界重复定义时优先复用已有契约。独立的前端运行时 schema 统一用 **Zod**（复审由 Valibot 翻转） | Valibot（对照）<br>Ajv + JSON Schema<br>按共享规范生成校验器<br>Effect Schema（T3 Code） | **按工程门槛。**Rust 生成类型已表达线程协议，运行时守卫只用于插件或远程 JSON 等外部输入。多个边界重复校验同一结构时再引入 schema。Zod 44,348★、本周 468,944,550 次下载，npm 由团队账号（hypermask）发布；MCP TypeScript SDK 与 AI SDK 的工具契约都以 Zod 为最大公约数，Doot 接 MCP/ACP 时 schema 与类型可直接复用，符合复用优先。 [Doot 类型入口][d-types] · [Zod][zod] · [ZCode 边界][z-validation] | **Valibot** 模块化组合与包体优于 Zod（本周 34,724,749 次下载），但 npm 单一维护者，且 Doot 生态位（MCP、AI SDK）以 Zod 为互认标准，独立优势不构成翻转理由。<br>**Ajv** 在已有 JSON Schema 时能直接编译校验。只为少数 TS 输入另写 schema，会多一份结构。<br>**生成校验器** 在已有权威共享规范时优先，否则先维护生成链的收益很小。<br>**Effect Schema** 与 T3 的 Effect 契约结合紧密，当前前端没有相应运行时。 [Valibot][valibot] · [Ajv][ajv] · [Zod Mini][zod-mini] · [T3 契约][t-schema] |
| 视图偏好持久化 | **小型窗口偏好用 localStorage，共享跨窗设置走 Tauri / Rust** | IndexedDB + Dexie<br>Tauri Store 插件 | 窗口宽度、上次打开面板按窗口标识分别存取，应用级主题建议交给宿主设置。跨窗口的线程历史和审批直接读 Runtime，避免多处写同一业务记录。 [Kettu 本地偏好][k-storage] · [Doot 投影][d-projection] · [Dexie][dexie] · [Tauri Store][t-store] | **IndexedDB + Dexie** 适合大量结构化离线记录与索引，几个窗口偏好用它要管理数据库版本与迁移。<br>**Tauri Store** 适合需原生侧共享的持久键值。仅恢复窗宽等本地 UI 值时，额外的异步读写和宿主初始化增加了启动依赖。确需跨窗、重启一致时可选它。 [Dexie][dexie] · [Tauri Store][t-store] |
| 附件、文件选择与剪贴板 | **Tauri Dialog／文件拖入事件 + `File`／`ClipboardEvent`** | 网页文件选择可用 react-dropzone<br>需要远端上传队列时用 Uppy | **随聊天和工作台接入。**桌面用官方 Dialog 选择文件或目录，外部文件拖入由 Tauri 返回受控路径，浏览器粘贴交付 File／剪贴板图像。所有入口转成同一草稿附件模型。 [Kettu 附件][k-attachments] · [Tauri Dialog][tauri-dialog] · [Tauri 原生拖放][tauri-drop] | **react-dropzone** 能把网页拖入转换成 File 并校验类型。在 Windows 桌面上仍须接 Tauri 的原生路径事件，覆盖不了两个入口。纯 Web 上传页才有明显收益。<br>**Uppy** 适合上传、进度与失败重试，当前本机文件直接随草稿提交。接入远端上传服务并需要队列时再选。 [react-dropzone][dropzone] · [Uppy][uppy] · [Tauri 事件][tauri-drop] |
| Markdown 内嵌 HTML 与 SVG | **Streamdown 的 HTML 白名单与链接过滤**，SVG 走独立图片预览 | 完全禁用原始 HTML 解析<br>额外引入 DOMPurify<br>每条回复用 iframe | **随 Markdown 接入。**保留原渲染契约要求的 HTML 元素并复用 sanitize / harden，集中约束链接与图片 URL。Kettu 传 `skipHtml`，也保留默认 `raw`。用 2.7.1 和 2.8.0 核验，在这组配置下普通 HTML 粗体仍会渲染。Kettu 将内联 SVG 先转成围栏再走独立图片预览。可执行网页另走隔离 frame。 [Kettu Markdown][k-md] · [Streamdown 安全说明][stream-security] · [默认插件顺序][stream-plugin-security] · [Kettu SVG 预览][k-svg-preview] | **完全禁用原始 HTML 解析** 会把测试中的 `<strong>` 显示为转义文本，改变参考行内格式。无 HTML 契约的独立页面可关闭 `raw`。<br>**DOMPurify** 适合处理 T3 那类独立 HTML 字符串。回复已在语法树层清洗，额外加库会重复处理。<br>**逐条 iframe** 适合可执行产物，放在常规消息中会割裂选区、滚动和主题。 [Streamdown 插件说明][stream-plugin-security] · [T3 文档页][t-html] · [Kettu 产物隔离][k-frame] |

## 开发与回归工具

| 功能类型 | 最终首选 | 其他选择 | 首选依据与接入时机 | 其他选择为什么暂不首选 |
| --- | --- | --- | --- | --- |
| 构建、类型检查 | **沿用 Vite + TypeScript + Bun** | Rsbuild<br>基于 Webpack 的构建 | **已有基础。**当前脚本以 Vite 构建桌面 WebView、TypeScript 检查类型，Bun 管理锁文件。编辑器、Diff worker、终端、图表按功能拆包，先测实际加载与构建耗时。 [桌面清单][d-deps] · [现有脚本][d-scripts] | **Rsbuild** 可利用 Rspack，工程变大且构建出现实测瓶颈时值得比较。切换需要重新验证 Vite 插件、worker 与静态资源路径。<br>**Webpack** 的 loader 和插件适合已有专用构建链。当前没有这种依赖，改用它还要重建这套配置与回归基线。 [Rsbuild][rsbuild] · [Webpack][webpack] |
| 格式化与静态检查 | **沿用 Biome** | ESLint + Prettier<br>Oxlint + Oxfmt | Doot 已有规则和验证入口。Kettu 用 ESLint / Prettier，ZCode 的根脚本使用 Oxc 工具链，这几套均可承载同类工作。 [Doot 配置][d-biome] · [Kettu 清单][k-pack] · [ZCode 脚本][z-scripts] | **ESLint + Prettier** 的专用规则生态是优势。若遇到 Biome 无法表达、又确实需要的规则，再考虑增加它。全量替换要重新对齐两套工具的输出。<br>**Oxlint + Oxfmt** 已被 ZCode 采用，迁移 Doot 的规则、忽略范围和格式基线需要成本，目前没有实测瓶颈支持更换。 [Biome 迁移说明][biome-migrate] · [Oxlint][oxlint] · [Oxfmt][oxfmt] |
| 纯逻辑与组件测试 | **投影、命令、草稿序列化等纯逻辑沿用 `bun test`** | Vitest<br>Jest | **已有基础。**投影、事件去重、命令与草稿往返可直接通过 `bun test` 回归。涉及 DOM 选区、字体换行、焦点和滚动几何的组件放到真实浏览器验证。 [Doot 脚本][d-scripts] · [Bun 测试][bun-test] | **Vitest** 能复用 Vite 插件并有浏览器模式。出现大量需真实浏览器挂载的独立组件测试时，它能补位。现阶段与已有纯逻辑测试、Playwright 会部分重叠。<br>**Jest** 适合已有插件与模拟资产的项目。这里要另接代码转换与配置，仍需真实浏览器验证选择与布局。 [Vitest 浏览器模式][vitest-browser] · [Jest 转换][jest-transforms] |
| 视觉与交互回归 | **Playwright Test** 做渲染器截图和交互。宿主回归可用 **WebdriverIO 客户端 + 官方 `tauri-driver`**（Windows / Linux） | Cypress（浏览器）<br>WebdriverIO 作为唯一测试框架<br>`@wdio/tauri-service`（内嵌驱动，对照） | **随界面接入。**同一组字体、主题、窗口、事件回放下，Playwright 比对截图并断言行为。WebdriverIO 可直接连接原生驱动覆盖宿主集成。macOS 的 WKWebView 和真实输入法需在对应系统上实测。 [Playwright 截图][playwright] · [Tauri 官方平台说明][tauri-test] · [手动驱动][tauri-manual] | **Cypress** 可以测浏览器，但桌面菜单、文件拖入仍另需宿主回归。当前也没有现成的 Cypress 用例可复用。<br>**仅用 WebdriverIO** 能统一执行器，但现阶段大部分用例是字体、布局与流式输出的跨浏览器截图，采用 Playwright 自带快照即可。<br>**`@wdio/tauri-service`** 的内嵌驱动覆盖 macOS，但它发布自单独的仓库，核验为 22★，低于本次门槛。WebdriverIO 主项目与这个服务独立核算。 [Cypress 的测试边界][cypress] · [服务包发布信息][npm-wdio] · [服务仓库][wdio-service] |

## 专项页面与资源

| 功能类型 | 最终首选 | 其他选择 | 首选依据与接入时机 | 其他选择为什么暂不首选 |
| --- | --- | --- | --- | --- |
| 本地文件与媒体预览 | **Markdown 复用回复渲染器，图片、音频、视频用 Web 原生元素** | 大图深度缩放用 OpenSeadragon<br>音视频定制控件用 Media Chrome | **功能接入。**还原 Markdown、SVG 的源码切换，图片缩放、媒体播放和超大文件提示。宿主提供受限资源地址。 [Kettu 文件预览][k-file] · [OpenSeadragon][opensea] · [Media Chrome][mediachrome] | **OpenSeadragon** 擅长瓦片图和超大图的分级加载。普通代码附件只有图片缩放，需额外适配瓦片源或查看器手势。<br>**Media Chrome** 适合跨浏览器定制播放控件。要实现统一播放工具栏时有收益，普通预览直接复用 WebView 的媒体控件即可。 [OpenSeadragon][opensea] · [Media Chrome][mediachrome] |
| 文档与幻灯片产物 | **复用 Markdown + React 结构化幻灯片查看器**，网页产物用隔离 iframe | 转为固定版式后用 PDF.js<br>设计式演示页可由宿主输出逐页 HTML | **功能接入。**Kettu 查看 `document.md` 和 `slides.json`，`docx` 与 `pptxgenjs` 在 agent-host 负责导出。进入任意 Office 文件预览时再评价专用解析器，T3 与 ZCode 都有相应实现。 [Kettu 产物格式][k-types] · [导出入口][k-export] · [页面隔离][k-frame] · [T3 Web 清单][t-pack] · [ZCode PDF][z-pdf] · [ZCode DOCX][z-docx] | **PDF.js** 能准确显示 PDF，但 Kettu 产物的输入是 Markdown／结构化幻灯片，先转 PDF 会加一段转换，也会改变文本回流和交互。收到原生 PDF 时再选。<br>**宿主逐页输出 HTML** 能承载自由排版，代价是同时维护 HTML 生成、资源路径和隔离策略。设计式演示页需要这些能力时才值得。 [PDF.js][pdfjs] · [Kettu 产物格式][k-types] · [网页产物][k-frame] |
| 工作流、任务关系图 | **`@xyflow/react`（React Flow）**，以 Kettu 已用的 12.x 作为首个兼容样本 | Cytoscape.js<br>SVG + Doot 的布局与导航 | **随工作流接入。**React Flow 管 React 节点、边、导航、缩放和视口适配。步骤分列、返工线和终点布局由 Doot 定义。13.0.0 是新主版，随发布记录评估迁移。 [Kettu 流程图][k-flow] · [工作流布局][k-flow-layout] · [React Flow][flow] · [npm 发布][npm-flow] | **Cytoscape.js** 的图分析和自动布局很强，若节点里需要 React 按钮、菜单和输入状态，另有界面桥接工作。图算法变成核心时优先考虑。<br>**自绘 SVG** 适合静态关系图。工作流交互还要写平移缩放、节点测量、连边命中与定位。 [Cytoscape.js][cyto] · [React Flow][flow] |
| 产物画板、页面框与手绘 | **DOM 网页框 + 同坐标系 SVG 标注**，使用 `PointerEvent.pressure` 采样 | Konva + react-konva<br>Fabric.js<br>Excalidraw | **随画板接入。**DOM 保留网页导航和输入，网页框与 SVG 笔迹共用视口变换、坐标和层次。笔尖压力、平滑、撤销与画布导出集中在同一层。Kettu 也使用 DOM 网页和 SVG 笔迹，压力算法由个人维护的 `perfect-freehand` 提供，可对照行为。 [Kettu 画板][k-canvas] · [笔迹][k-stroke] · [压力输入][pointer-pressure] | **Konva** 值得用于密集可命中对象，但仍要写网页框与 Canvas 坐标连接、笔迹压力和独立导出。先用同坐标系 DOM/SVG 实测。<br>**Fabric.js** 的选框、画布对象、序列化在对象编辑占主导时更有收益，现有 DOM 网页还要额外协调。<br>**Excalidraw** 的整套白板有自己的场景、工具栏和笔迹，适合通用白板。网页为主体的产物画板需要做较多适配。 [Konva][konva-draw] · [Fabric][fabric] · [Excalidraw][excalidraw] |
| 用量图与概览 | **Recharts 按页加载趋势图**，热力格、小时条和额度环用 CSS / SVG | 全用 SVG 自绘<br>Apache ECharts | **随用量页接入。**Kettu 的用量趋势由专用 KPI 图承载，ZCode 已用 Recharts 做类似坐标轴、图例和悬浮提示，Recharts 也是 shadcn Charts 组件的直接底座，主题变量与 Tailwind 令牌对齐。其它固定图形不需要通用图表库。Recharts 自带图表内部状态依赖，限制在用量页打包。 [Kettu 用量页][k-usage-page] · [活动热力格][k-usage] · [ZCode 用量趋势][z-usage] · [Recharts 发布包][npm-recharts] | **全用 SVG 自绘** 对固定热力格和额度环合适，但趋势图的时间轴、图例与提示框也会交给 Doot 维护。<br>**Apache ECharts** 在高数据量、多图联动时有优势，目前少数趋势图用它还要另管图表实例、主题和事件。 [Recharts][recharts] · [ECharts][echarts] |
| 日期选择控件与定时任务 | **React Aria RangeCalendar / DatePicker + `@internationalized/date`**，用量范围由 Base Popover 承载 | 原生日期输入 + 范围校验<br>shadcn Calendar 配 DayPicker（参考路线） | **随用量与例程接入。**React Aria 与文件树共用依赖，日历键盘、当地日期和范围由同一组件处理；Base UI 1.9.0 组件目录无日历（本地核验），shadcn Calendar 条目底层为 DayPicker，故走 Adobe 控件。Doot 实现桌面双月、窄屏单月、快捷预设与含尾日期转换。例程表单保留时间与时区，执行计划和下次运行由宿主计算。 [Kettu 用量页][k-usage-page] · [React Aria RangeCalendar][ra-range] · [日期模型][aria-date] | **原生日期输入** 适合单日选择。两个输入的跨日范围、悬停预览与月历样式要另行实现，弹出外观也随平台变化。<br>**shadcn Calendar / DayPicker** 是 Kettu 更贴近的路线，T3 也已用 v10。DayPicker 是个人维护仓，v9 到 v10 有包名和样式槽位变化。按现有维护偏好，复用已为树引入的 Adobe 日期控件更合适。 [shadcn Calendar][sh-base-calendar] · [T3 清单][t-pack] · [DayPicker 迁移][daypicker] · [发布信息][npm-daypicker] |
| 远程配对二维码 | **`uqr`（UnJS）** | Nimiq 的 `qr-creator`<br>显示宿主生成的配对码图像 | **功能接入。**直接把配对字符串编码成矩阵或 SVG，前端负责清晰缩放及文本替代，配对内容由宿主签发。 [Kettu 配对码][k-qr] · [uqr][uqr] · [qr-creator][qr-alt] | **qr-creator** 的接口面向 Canvas 样式和绘制，Doot 需要可按主题和屏幕密度渲染的矩阵／SVG，uqr 可直接返回对应结果。<br>**宿主生成图像** 适合宿主已有配对码图片的系统。这里只需宿主签发字符串，额外传图会增加桌面与 Web 的接口。 [uqr 输出][uqr] · [qr-creator][qr-alt] |

## 宿主和跨端入口

首次引导、账号、Marketplace、工作树、任务、例程和设置页复用公共控件、命令列表、表单和权限卡。下列功能还需要桌面或服务端提供能力，UI 库负责展示、输入和状态反馈。 [Kettu 功能入口][k-readme] · [Tauri 权限范围][tauri-cap]

| 功能类型 | 最终首选 | 其他选择 | 首选依据与接入时机 | 其他选择为什么暂不首选 |
| --- | --- | --- | --- | --- |
| 桌面窗口、托盘、系统通知与更新 | **Tauri Window / Menu / TrayIcon**，需要时接官方 Notification 和 Updater | 全部用 Web API 和站内 Toast<br>Electron 内置桌面 API | **随宿主功能接入。**窗口尺寸、托盘、系统通知权限和更新进度由宿主提供。渲染层复用站内 Toast、Progress、Dialog 和设置页。Tauri 插件官方发布来自同一仓。 [Kettu 功能入口][k-readme] · [Tauri 托盘][tauri-tray] · [Tauri Notification][tauri-notification] · [Tauri Updater][tauri-updater] | **Web API 和站内 Toast** 能反馈当前界面，托盘、窗口菜单和后台通知仍要桌面集成。<br>**Electron** 能提供这些原生入口，改壳会触及已采用的 Rust Runtime、打包及 IPC 实现。 [Doot 桌面包][d-deps] · [Tauri API][tauri-tray] |
| 浏览器标签与产物网页 | **Tauri 独立 `WebviewWindow` 为稳定入口**，内嵌标签采用 child WebView 验证，产物用隔离 iframe | 所有页面放进 iframe<br>Electron WebContentsView 路线 | **宿主验证项。**任意网站交给 Tauri WebView，外部页面与应用命令分区。Kettu 的浏览器标签内嵌页面可以接管、导航和调整大小。Tauri child WebView 当前仍标注 `unstable`，用独立窗口先承载浏览能力，目标 Windows、macOS、Linux 验证位置、焦点与浮层后再启用嵌入式标签。 [Kettu 浏览器宿主][k-browser] · [产物 frame][k-frame] · [Tauri child WebView][tauri-child] · [稳定窗口 API][tauri-webview-window] | **全部 iframe** 能显示允许嵌入的自有产物，第三方网站可通过其浏览器策略禁止嵌入，Tab 焦点和页面控制也有跨域边界。<br>**Electron WebContentsView** 已在参考项目验证，换壳才可直接使用。Doot 继续通过宿主接口提供同类导航及控制。 [iframe][iframe-ref] · [Kettu 浏览器宿主][k-browser] |
| 设备画面与电脑控制界面 | **DOM 设备框和操作控件 + `video` / `canvas`**，由宿主提供画面及输入能力 | 全 Canvas 或 WebGL 绘制界面<br>硬绑定单个远控客户端 SDK | **宿主能力就绪后接入。**浏览器用 DOM 显示旋转、尺寸、状态和接管按钮。有视频流时用 `video`，只有图像帧时用 Canvas。界面把指针位置投影到实际画面坐标，设备发现、授权、数据通道、输入执行归宿主。 [Kettu 功能范围][k-readme] · [Tauri 权限范围][tauri-cap] | **全 Canvas / WebGL** 能优化大规模绘制，但所有按钮、焦点顺序、无障碍和文本布局都要重建。<br>**专用远控 SDK** 适合已确定一种设备流协议的产品，Kettu 的模拟器、手机、电脑画面来源不同，需要先稳定宿主边界。 [Kettu 设备和电脑控制][k-readme] |
| 账号、分享、远程入口与深链 | **系统浏览器 + Tauri Opener / Deep Link + 宿主身份与远程连接接口** | 前端绑定商用身份 SDK（如 Clerk）<br>用应用内 iframe 完成账号登录 | **随连接能力接入。**Web 与桌面复用登录、配对和分享页面的状态模型。凭据、登录回跳、配对确认、账号会话和远程连接由宿主或服务负责，UI 呈现状态和错误，独立 Web 地址再接路由。 [Kettu 账号范围][k-readme] · [Tauri Deep Link][tauri-deep] · [现有 Tauri 依赖][d-deps] | **专用身份 SDK** 在产品先定身份供应方时节省接入工作，但 UI、桌面回跳及存储会与对应供应方耦合。<br>**内嵌 iframe** 会受第三方登录的嵌入策略和浏览器会话限制。外部浏览器路径能沿用系统会话与登录方式。 [iframe][iframe-ref] · [Tauri Deep Link][tauri-deep] |
| 窄屏 Web 与原生伴随客户端 | **窄屏 Web 复用同一 React renderer**。原生推送／锁屏交互确定交付时，首选 Expo / React Native 伴随端 | 另起一套移动 Web UI<br>用 Tauri Mobile 包装桌面 renderer | **Web 功能接入 / 原生独立交付。**共用协议、主题参数和回复渲染语义，窄屏用 CSS 切换侧栏、工具栏和多窗格投影。Kettu 有 Web 和原生伴随入口。T3 已采用 Expo，只有需要系统推送等独立能力时才增加原生依赖。 [Kettu Web][k-web] · [窄屏样式][k-phone] · [Kettu 移动入口][k-readme] · [T3 移动清单][t-mobile] · [Expo 通知][expo-notifications] | **独立移动 Web** 会重复线程显示、审批、Markdown 与主题修复。<br>**Tauri Mobile** 有共用 Web 视图的优势，但锁屏回复、原生推送和导航若成为主要交互，仍需开发对应原生集成。 [Tauri 移动插件][tauri-mobile] · [Expo 通知][expo-notifications] |

## 许可、版本和验收

- **许可。**Kettu 的公开代码以 AGPL-3.0 分发。`LICENSE-EXCEPTION` 另标出 `components/affect`，该许可只允许这些文件作为 Kettu 的一部分使用。Doot 用公共控件独立呈现这些区域的同类功能，采用自己的界面和素材。涉及工作台外壳、输入框、权限卡、模型选择、日期范围、用量、通知与设置。产品标志和引导原画分别核对授权。 [Kettu 许可][k-license] · [affectUI 文件][k-affect] · [私有 registry 配置][k-components]
- **版本。**`@shadcn/react` 的 0.3.1 是早期独立运行包，CLI 更新与它分别核对。Kettu 的 0.3.1、Streamdown 2.7.1 和 Pierre 主题包有补丁。Streamdown 2.8.0 与 Pierre Diffs 1.6.4 均已发布，后者已使用 `@pierre/theming` 1.0.2。优先锁住通过验收的版本组合，以原文、流式增高和主题切换回放判断是否需要补丁。 [Kettu 补丁][k-patches] · [shadcn 发布时间][npm-shadcn-timeline] · [Streamdown 发布][npm-stream] · [Pierre 发布][npm-pierre]
- **已安装记录（2026-11-19）。**用户确认的外壳与聊天依赖已装入 `apps/desktop`：`@base-ui/react` 1.9.0、Tailwind 4.3.5（含 Vite 插件）、CVA 0.7.1、`tailwind-merge` 3.7.0、`tw-animate-css` 1.4.0、`lucide-react` 1.75.0、`zustand` 5.1.0、`motion` 14.14.0、`i18next` 27.2.1 / `react-i18next` 18.0.2、Fontsource 可变字族 5.3.x（Inter、JetBrains Mono、Source Serif 4、Manrope）、Lexical 0.53.0 全家（含 `@lexical/extension`）、`@shadcn/react` 0.3.1、`streamdown` 2.8.0 / `@streamdown/cjk` 1.0.5、`shiki` 4.6.0、`katex` 0.19.1、`@pierre/diffs` 1.6.4、`@xterm/xterm` 6.0.0（fit 0.11.0、web-links 0.12.0、webgl 0.19.0）、`@tauri-apps/plugin-dialog` 2.8.4（Rust 侧 crate 随附件功能注册）、`recharts` 3.11.0、`@xyflow/react` 13.0.2（越过 12.x 样本直取最新，工作流页接入时按 12→13 迁移记录回放）。同日用户批准最后复审版并追加安装：`@tanstack/react-virtual` 3.14.26（消息列表第一天虚拟化）、`material-icon-theme` 5.40.0、`remark-breaks` 4.0.0、`ansi-to-react` 6.2.6、`react-aria-components` 1.22.1、`@react-aria/virtualizer` 4.2.1、CodeMirror 6 全家（codemirror 6.0.2、state 6.7.6、view 6.43.15、commands 6.11.1、language 6.13.1、search 6.7.2、`@lezer/highlight` 1.2.5，与豁免样例同版本）、`react-resizable-panels` 4.24.1、`es-toolkit` 1.53.2、`date-fns` 4.4.0、`@tanstack/react-query` 5.108.0、`zod` 4.6.7（ZCode 4.6.5 同主版）、`uqr` 0.1.3、`@internationalized/date` 3.12.4；开发依赖 `@playwright/test` 1.65.1 与 `webdriverio` 10.2.0（浏览器与 edgedriver 二进制随 E2E 初始化下载；tauri-driver 为 cargo 工具，非 npm 包）。按用户裁决未装：路由（桌面暂不需要）、表单库（不引入）。按需细项未装：`@date-fns/tz`、`@codemirror/language-data`、`@streamdown/code|math|mermaid`（随对应内容类型接入）。

### 本轮小样验证

样例在仓库外用 Bun 构建，浏览器交互跑于本机 Chromium。样例验证公开 API 和具体失效点，并复现参考项目的组合形态（把组件叠加到其生产用法），不只验证组件孤立行为。输入法、系统拖放与原生窗口用各平台的实际 WebView 验收。

| 样本 | 已复核的结果 | 实施时验收 |
| --- | --- | --- |
| Lexical 0.53.0 | 空行、空格、中文文本及 Markdown 标记往返，单块引用删除和撤销通过。 | 光标附近 Markdown 显隐、中文选词回车、引用粘贴、切线程还原草稿。 |
| Message Scroller 0.3.1 + @tanstack/react-virtual 3.14.26（组合） | Scroller 孤立样例通过：上翻内容增高不跳、前插三条保位、回底后继续跟随；TanStack 组合样例未建，生产依据为 ZCode v4 同形态。 | 组合样例复现 ZCode 形态：千级已装载消息滚动帧率、前插历史后视口保位（含卸载恢复）、流式贴底跟随、跨窗口选择边界、应用内搜索命中未渲染内容。 |
| Ark UI Splitter 5.40.0（已降为对照）/ react-resizable-panels 4.x（新首选） | Ark 样例通过键盘调节与受控比例回写；react-resizable-panels 未单独建样例，生产依据为 Kettu、ZCode 直用与 shadcn 官方条目。 | react-resizable-panels 组合样例：受控比例回写窗格树、键盘调节、嵌套九宫格、重启后布局与焦点恢复。 |
| Motion 14.14.0 / FormKit 0.7.0 | Motion 鼠标跨区域、指针取消通过，无 HTML5 DragStart。FormKit 禁用原生拖动后桌面鼠标用例失败，与发布源码一致。 | Windows 同一窗口内的系统文件拖入、内部排序、树到输入框／终端、键盘移动。 |
| Streamdown 2.7.1 / 2.8.0 | 服务端渲染中，默认插件加 `skipHtml` 仍把 HTML 粗体渲染为格式，移除 `raw` 时该标记显示为转义文本。 | 固定回复验证脚注、软换行、中文标点、公式、SVG 和应用链接。 |
| Pierre Trees 1.0.0 | 基本挂载、选择通过，网页组件使用 Shadow DOM。复核了与自有行的集成成本，保留作备选。 | 如替换文件树，验跨区拖放、右键定位、图标替换与外部改名恢复。 |
| CodeMirror 6（codemirror 6.0.2、state 6.7.6、view 6.43.15、commands 6.11.1） | 200,000 行 / 9.0 MB：state 构建 47ms、视口换入 2ms、末尾选区+滚动 5ms；`setState` 双签切换后各自撤销历史保留；合成 composition 序列文档一致且单步撤销，Chromium 实测全过。 | 真实输入法选词回车、语法高亮与搜索叠加在超大文件下的表现、WebView2/WKWebView 实测。 |

视觉对照固定主题、字体、语言、窗口大小、缩放和事件序列，Playwright 做渲染器截图与交互断言。窗口装饰、中文输入法、外部文件拖放和内嵌浏览器使用真实 WebView2、WKWebView 与 WebKitGTK 验收。Doot 独立设计的区域用自有截图基线。 [Playwright 图像回归][playwright] · [Tauri WebView][tauri-wv] · [Tauri 宿主测试][tauri-test]

[d-deps]: ../../apps/desktop/package.json
[d-lock]: ../../bun.lock
[d-client]: ../../apps/desktop/ui/agent/client.ts
[d-card]: ../../apps/desktop/ui/features/approval/InteractionCard.tsx
[d-projection]: ../../apps/desktop/ui/agent/projection.ts
[k-components]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/components.json
[k-thread]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/thread.tsx
[k-cv]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/components/ui/message-scroller.tsx
[k-input]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/composer/editor.tsx
[k-editor]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/files/code-editor.tsx
[k-license]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/LICENSE-EXCEPTION
[k-tokens]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/styles/tokens.css
[k-fileicon]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/files/file-icon-theme.ts
[k-marks]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/components/agents/marks/LICENSES.txt
[k-fonts]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/styles/globals.css
[k-view]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/stores/view.ts
[k-i18n]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/lib/i18n.ts
[k-chips]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/composer/editor-chips.tsx
[k-inputmd]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/composer/markdown-preview.ts
[k-prompt]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/composer/prompt-box.tsx
[k-question]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/entries/question-card.tsx
[k-permission]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/entries/permission-card.tsx
[k-md]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/markdown/markdown-impl.tsx
[k-remark]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/markdown/remark.ts
[k-code-theme]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/markdown/code-themes.ts
[k-reading]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/reading-position.ts
[k-tree]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/files/file-tree.tsx
[k-termtabs]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/terminal/terminal-panel.tsx
[k-split]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/split/split-view.tsx
[k-layout]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/split/layout.ts
[k-search]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/search/search-dialog.tsx
[k-file]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/files/file-preview.tsx
[k-diff]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/markdown/diff-impl.tsx
[k-filediff]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/files/diff-preview.tsx
[k-term]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/terminal/xterm-registry.ts
[k-types]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/shared/artifact-types.ts
[k-export]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/artifacts/types/export.ts
[k-frame]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/artifacts/page-frame.tsx
[k-flow]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/tasks/flowchart.tsx
[k-stroke]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/shared/canvas-stroke.ts
[k-usage]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/usage/activity.tsx
[k-qr]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/settings/qr-path.ts
[k-readme]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/README.md
[k-browser]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/main/browser/views.ts
[k-web]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/vite.web.config.mts
[k-phone]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/styles/phone.css
[t-dialog]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/ui/dialog.tsx
[t-input]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/ComposerPromptEditorTiptap.tsx
[t-time]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/chat/MessagesTimeline.tsx
[t-md]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/ChatMarkdown.tsx
[t-file]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/files/FilePreviewPanel.tsx
[t-term]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/terminal/ghostty/README.md
[t-diff]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/diffs/StyledDiffCodeView.tsx
[t-drag]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/RightPanelTabs.tsx
[z-readme]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/README.en.md
[z-components]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/components.json
[z-input]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/LexicalChatInput.tsx
[z-time]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/v4/ConversationTimeline.tsx
[z-md]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/components/ai-elements/message.tsx
[z-term]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/terminal/TerminalSession.tsx
[z-tree]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx
[z-diff]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/components/ui/diff-viewer.tsx
[z-pdf]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/components/ui/pdf-viewer.tsx
[z-docx]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/previewPaneOfficeDocxContent.tsx
[z-usage]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/settings/usage-stats/AppUsageDailyModelTrendChart.tsx
[k-patches]: https://github.com/kettuAI/kettu/tree/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/patches
[aria]: https://ui.shadcn.com/docs/changelog/2026-07-react-aria
[sh-install]: https://ui.shadcn.com/docs/installation/manual
[cn]: https://github.com/shadcn-ui/cn/blob/main/docs/build-setup.md
[huge]: https://hugeicons.com/license-agreement
[fontsource]: https://fontsource.org/
[zustand]: https://zustand.docs.pmnd.rs/
[motion]: https://motion.dev/docs/react-layout-animations
[motion-reduce]: https://motion.dev/docs/react-accessibility
[i18n]: https://react.i18next.com/
[formatjs]: https://github.com/formatjs/formatjs
[questionnaire]: https://ui.shadcn.com/docs/react/questionnaire
[markdownit]: https://github.com/markdown-it/markdown-it
[shiki]: https://shiki.style/guide/
[hljs]: https://highlightjs.org/
[prism]: https://prismjs.com/
[scroller]: https://ui.shadcn.com/docs/components/base/message-scroller
[virtual]: https://tanstack.com/virtual/latest/docs/introduction
[pragmatic]: https://atlassian.design/components/pragmatic-drag-and-drop/about
[cmdk]: https://github.com/dip/cmdk
[monaco]: https://microsoft.github.io/monaco-editor/
[pierre]: https://diffs.com/
[xterm]: https://xtermjs.org/docs/guides/using-addons/
[mediachrome]: https://www.media-chrome.org/
[flow]: https://reactflow.dev/
[cyto]: https://js.cytoscape.org/
[excalidraw]: https://github.com/excalidraw/excalidraw
[recharts]: https://github.com/recharts/recharts
[echarts]: https://echarts.apache.org/en/index.html
[daypicker]: https://daypicker.dev/upgrading
[uqr]: https://github.com/unjs/uqr
[tauri-cap]: https://v2.tauri.app/security/capabilities/
[npm-stream]: https://registry.npmjs.org/streamdown/2.8.0
[npm-pierre]: https://registry.npmjs.org/@pierre/diffs/1.6.4
[playwright]: https://playwright.dev/docs/test-snapshots
[tauri-wv]: https://v2.tauri.app/reference/webview-versions/
[tauri-test]: https://v2.tauri.app/develop/tests/webdriver/
[k-pack]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/package.json
[t-pack]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/package.json
[z-pack]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/package.json
[z-scripts]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/package.json
[k-formats]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/lib/format.ts
[t-formats]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/timestampFormat.ts
[z-formats]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/lib/codingPlanQuotaPresentation.ts
[z-lock]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/pnpm-lock.yaml#L20406-L20410
[k-delay]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/search/use-conversation-hits.ts
[t-delay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/lib/storage.ts
[z-cache]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/hooks/useClientScenesResource.ts
[k-search-model]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/search/search-model.ts
[z-search-model]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/app-shell/sidePaneTabSearch.ts
[k-history]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/app/history.ts
[t-router]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/router.ts
[k-keys]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/app/shortcuts.ts
[z-validation]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/web/src/share-manage/conversationShareManageClient.ts
[t-schema]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/contracts/src/agentSessions.ts
[k-storage]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/lib/storage.ts
[k-attachments]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/composer/attachments.ts
[t-html]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/files/DocumentPages.tsx
[z-command]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/components/ui/command.tsx
[ra-tree]: https://react-aria.adobe.com/Tree
[variants]: https://www.tailwind-variants.org/docs/introduction
[sortable]: https://github.com/SortableJS/Sortable
[tauri-drop]: https://v2.tauri.app/reference/config/#dragdropenabled
[dock-types]: https://dockview.dev/docs/overview/introduction/
[dock-license]: https://dockview.dev/docs/overview/licence/
[ace-api]: https://ace.c9.io/api/classes/src_editor.Editor.html
[pierre-edit]: https://diffs.com/edit
[opensea]: https://github.com/openseadragon/openseadragon
[konva-draw]: https://konvajs.org/docs/sandbox/Free_Drawing.html
[qr-alt]: https://github.com/nimiq/qr-creator
[estool]: https://es-toolkit.dev/
[lodash]: https://lodash.com/
[remeda]: https://remedajs.com/
[intl-spec]: https://tc39.es/ecma402/
[date-fns]: https://github.com/date-fns/date-fns
[date-tz]: https://github.com/date-fns/tz
[dayjs-tz]: https://day.js.org/docs/en/plugin/timezone
[pacer]: https://tanstack.com/pacer/latest/docs/overview
[query]: https://tanstack.com/query/latest/docs/framework/react/overview
[flex]: https://github.com/nextapps-de/flexsearch
[orama]: https://github.com/oramasearch/orama
[router]: https://tanstack.com/router/latest/docs/overview
[hotkeys]: https://github.com/TanStack/hotkeys
[rhf]: https://react-hook-form.com/
[tform]: https://github.com/TanStack/form
[d-types]: ../../apps/desktop/ui/agent/types.ts
[valibot]: https://valibot.dev/
[ajv]: https://ajv.js.org/
[dexie]: https://dexie.org/
[t-store]: https://v2.tauri.app/plugin/store/
[dropzone]: https://github.com/react-dropzone/react-dropzone
[uppy]: https://uppy.io/
[d-scripts]: ../../package.json
[d-biome]: ../../biome.json
[bun-test]: https://bun.com/docs/test
[gh-repo]: https://docs.github.com/en/graphql/reference/objects#repository
[cm-move]: https://github.com/codemirror/state/blob/main/README.md
[cm-cmd]: https://github.com/codemirror/commands
[cva-src]: https://github.com/joe-bell/cva
[tw-a]: https://github.com/Wombosvideo/tw-animate-css
[base-default]: https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default
[k-menu-base]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/components/ui/dropdown-menu.tsx#L33-L66
[sh-primitives]: https://github.com/shadcn-ui/ui/blob/main/skills/migrate-radix-to-base/universal-patterns.md
[css-modules]: https://github.com/css-modules/css-modules
[vanilla-vite]: https://vanilla-extract.style/documentation/integrations/vite/
[lucide]: https://lucide.dev/guide/
[tabler]: https://tabler.io/icons
[seti]: https://github.com/microsoft/vscode/blob/main/extensions/theme-seti/icons/vs-seti-icon-theme.json
[react-context]: https://react.dev/reference/react/useContext
[redux]: https://redux.js.org/toolkit/introduction/getting-started
[spring]: https://www.react-spring.dev/docs/components/use-transition
[lingui]: https://lingui.dev/introduction
[z-serialize]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/mentions/promptSerialization.ts
[lex-start]: https://lexical.dev/docs/getting-started/react
[t-source-map]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/composer-markdown-source.ts
[tiptap-md]: https://tiptap.dev/docs/editor/markdown
[tiptap-bold]: https://github.com/ueberdosis/tiptap/blob/d8fef7e41a4387daa1a240c0e9955c8005f780b9/packages/extension-bold/src/bold.tsx#L103-L109
[t-md-incremental]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/markdown-incremental.ts
[legend-list]: https://legendapp.com/open-source/list/v3/api/
[scroller-virtual]: https://ui.shadcn.com/docs/components/base/message-scroller#virtualization
[ra-virtual]: https://react-aria.adobe.com/Virtualizer
[dnd-sensors]: https://dndkit.com/react/guides/sensors/
[npm-dnd]: https://registry.npmjs.org/@dnd-kit/react/0.5.3
[ark-split]: https://ark-ui.com/docs/components/splitter
[npm-ark]: https://registry.npmjs.org/@ark-ui/react/5.40.0
[lumino]: https://github.com/jupyterlab/lumino/blob/main/packages/widgets/src/splitpanel.ts
[sh-resize]: https://ui.shadcn.com/docs/components/base/resizable
[npm-panels]: https://registry.npmjs.org/react-resizable-panels/4.24.1
[npm-dock]: https://registry.npmjs.org/dockview-react/8.9.1
[base-auto]: https://base-ui.com/react/components/autocomplete
[ra-combo]: https://react-aria.adobe.com/ComboBox
[monaco-faq]: https://github.com/microsoft/monaco-editor#faq
[ghostty-web]: https://github.com/coder/ghostty-web
[luxon]: https://github.com/moment/luxon
[dayjs-repo]: https://github.com/iamkun/dayjs
[query-invalidate]: https://tanstack.com/query/latest/docs/framework/react/guides/query-invalidation
[swr-mutate]: https://swr.vercel.app/docs/mutation
[router-search]: https://tanstack.com/router/latest/docs/guide/search-params
[react-router]: https://reactrouter.com/start/modes
[ra-keyboard]: https://react-aria.adobe.com/useKeyboard
[rhf-array]: https://react-hook-form.com/docs/usefieldarray
[ra-form]: https://react-aria.adobe.com/Form
[stream-security]: https://streamdown.ai/docs/security
[rsbuild]: https://rsbuild.rs/guide/start/
[webpack]: https://webpack.js.org/concepts/
[biome-migrate]: https://biomejs.dev/installation/migrate-from-other-tools/
[oxlint]: https://oxc.rs/docs/guide/usage/linter.html
[oxfmt]: https://oxc.rs/docs/guide/usage/formatter.html
[vitest-browser]: https://vitest.dev/guide/browser/
[jest-transforms]: https://jestjs.io/docs/code-transformation
[tauri-manual]: https://v2.tauri.app/develop/tests/webdriver/manual-setup/
[cypress]: https://docs.cypress.io/app/references/trade-offs
[npm-wdio]: https://registry.npmjs.org/@wdio/tauri-service/1.5.1
[wdio-service]: https://github.com/webdriverio/desktop-mobile
[pdfjs]: https://mozilla.github.io/pdf.js/
[fabric]: https://fabricjs.com/docs/
[sh-base-calendar]: https://ui.shadcn.com/docs/components/base/calendar
[npm-daypicker]: https://registry.npmjs.org/@daypicker/react/10.0.2
[cm-dev]: https://github.com/codemirror/dev
[cm-week]: https://api.npmjs.org/downloads/point/2026-11-11:2026-11-17/@codemirror/state
[npm-cm]: https://registry.npmjs.org/@codemirror/state/6.7.6
[lex-release]: https://github.com/meta/lexical/releases/tag/v0.53.0
[base-release]: https://github.com/mui/base-ui/releases/tag/v1.9.0
[k-market-actions]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/marketplace/actions.ts
[zod-mini]: https://zod.dev/packages/mini
[registry-nova]: https://ui.shadcn.com/r/styles/base-nova/index.json
[registry-command]: https://ui.shadcn.com/r/styles/base-nova/command.json
[registry-calendar]: https://ui.shadcn.com/r/styles/base-nova/calendar.json
[registry-toast]: https://ui.shadcn.com/r/styles/base-nova/toast.json
[registry-sonner]: https://ui.shadcn.com/r/styles/base-nova/sonner.json
[tailwind-support]: https://tailwindcss.com/docs/compatibility
[sh-toast]: https://ui.shadcn.com/docs/components/base/toast
[base-toast]: https://base-ui.com/react/components/toast
[motion-changes]: https://motion.dev/changelog
[motion-pan]: https://motion.dev/docs/react-gestures#pan
[motion-reorder]: https://motion.dev/docs/react-reorder
[formkit-mouse]: https://github.com/formkit/drag-and-drop/blob/v0.7.0/src/index.ts
[k-drag-model]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/split/session-drag-model.ts
[virtual-chat]: https://tanstack.com/virtual/latest/docs/chat
[pierre-trees]: https://trees.software/docs
[npm-pierre-trees]: https://registry.npmjs.org/@pierre/trees/1.0.0
[k-files-store]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/stores/files.ts#L179-L210
[t-pierre-tree]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/web/src/components/files/FileBrowserPanel.tsx
[stream-setup]: https://streamdown.ai/docs/getting-started#tailwind-css-configuration
[stream-math]: https://streamdown.ai/docs/plugins/math
[remark-breaks]: https://github.com/remarkjs/remark-breaks
[npm-stream-code]: https://registry.npmjs.org/@streamdown/code/2.0.1
[stream-plugin-security]: https://github.com/vercel/streamdown/blob/main/skills/streamdown/references/plugins.md
[k-svg-preview]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/session/markdown/svg-block.tsx
[npm-ace]: https://registry.npmjs.org/ace-builds/1.45.2
[xterm-flow]: https://xtermjs.org/docs/guides/flowcontrol/
[k-flow-layout]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/tasks/flow-layout.ts
[npm-flow]: https://registry.npmjs.org/@xyflow/react
[k-canvas]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/artifacts/canvas-editor.tsx
[pointer-pressure]: https://developer.mozilla.org/en-US/docs/Web/API/PointerEvent/pressure
[k-usage-page]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/features/usage/usage-page.tsx
[npm-recharts]: https://registry.npmjs.org/recharts/3.11.0
[ra-range]: https://react-aria.adobe.com/RangeCalendar
[aria-date]: https://react-aria.adobe.com/internationalized/date/
[tauri-dialog]: https://v2.tauri.app/plugin/dialog/
[tauri-tray]: https://v2.tauri.app/learn/system-tray/
[tauri-notification]: https://v2.tauri.app/plugin/notification/
[tauri-updater]: https://v2.tauri.app/plugin/updater/
[tauri-child]: https://v2.tauri.app/reference/javascript/api/namespacewebview/#the-unstable-cargo-feature
[tauri-webview-window]: https://v2.tauri.app/reference/javascript/api/namespacewebviewwindow/
[iframe-ref]: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe
[tauri-deep]: https://v2.tauri.app/plugin/deep-linking/
[t-mobile]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/mobile/package.json
[expo-notifications]: https://docs.expo.dev/versions/latest/sdk/notifications/
[tauri-mobile]: https://v2.tauri.app/develop/plugins/develop-mobile/
[k-affect]: https://github.com/kettuAI/kettu/tree/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/renderer/src/components/affect
[npm-shadcn-timeline]: https://registry.npmjs.org/@shadcn/react
[zod]: https://zod.dev/
[z-ansi]: frontend-stack-survey.md
[ansi-npm]: https://registry.npmjs.org/ansi-to-react
[anser]: https://github.com/nteract/anser
[stick]: https://registry.npmjs.org/use-stick-to-bottom
