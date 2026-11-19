# Biome 配置与工程落地调研

调研 Biome（biomejs.dev，前 Rome）的官方配置结构与工程接入方式，作为 Doot 引入 lint/format 工具链的对齐参考
事实核验于 2026-11-18，来源限定一手材料：biomejs.dev 官方文档、biomejs GitHub 组织仓库、`@biomejs/biome@2.6.8` 发布 tag 的 configuration_schema.json 与 CHANGELOG，以及在 2.6.8 上的本地 CLI 实测
撰写时当前稳定版本 2.6.8（2026-11-15 发布，npm dist-tag `latest` 同为 2.6.8），出处 https://github.com/biomejs/biome/releases/tag/%40biomejs%2Fbiome%402.6.8 与 npm registry

## 一、版本与安装

| 项目       | 事实                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 当前稳定线 | 2.x，最新 2.6.8；nightly 与 beta 有独立 dist-tag，`latest` 即稳定线                                                                                                                                       |
| npm 包名   | `@biomejs/biome`，devDependency 安装                                                                                                                                                                      |
| bun 安装   | `bun add -D -E @biomejs/biome`；`-E` 写入精确版本（官方 quick start 即用 `-E`，理由见十二节）                                                                                                             |
| 运行       | `bunx biome init`、`bunx biome check`、`bunx biome check --write`；npm 对应 `npx biome ...`                                                                                                               |
| 其他安装   | `npm i -D -E`、`pnpm add -D -E`、`yarn add -D -E`、`deno add -D npm:@biomejs/biome`；独立二进制 `curl -fsSL https://biomejs.dev/install \| bash`（Windows：`irm https://biomejs.dev/install.ps1 \| iex`） |

出处 https://biomejs.dev/guides/getting-started/ 、 https://github.com/biomejs/biome/releases

`biome init` 生成的默认 biome.json（2.6.8 实测，缩进即默认 indentStyle `tab`）：

```json
{
  "$schema": "https://biomejs.dev/schemas/2.6.8/schema.json",
  "vcs": { "enabled": false, "clientKind": "git", "useIgnoreFile": false },
  "files": { "ignoreUnknown": false },
  "formatter": { "enabled": true, "indentStyle": "tab" },
  "linter": { "enabled": true, "rules": { "preset": "recommended" } },
  "javascript": { "formatter": { "quoteStyle": "double" } },
  "assist": {
    "enabled": true,
    "actions": { "source": { "organizeImports": "on" } }
  }
}
```

## 二、biome.json 结构与覆盖层级

`$schema` 两种写法：

- 版本化远程 URL：`https://biomejs.dev/schemas/<version>/schema.json`，CLI 在 URL 版本与运行版本不一致时发出诊断
- 本地文件：`./node_modules/@biomejs/biome/configuration_schema.json`，始终与安装版本一致（官方推荐优先）

出处 https://biomejs.dev/reference/configuration/ 、 https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/configuration_schema.json

顶层节（2.6.8 schema 实测全集）：

| 节                                                | 作用                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `$schema`                                         | JSON Schema 校验与编辑器补全                                                                                  |
| `extends`                                         | 继承其他 Biome 配置；嵌套配置用 `"//"` 引用根配置；数组从左到右合并，单值后者覆盖，列表合并，当前文件最后生效 |
| `root`                                            | 默认 `true`；嵌套配置须显式 `false`（或使用 `extends: "//"`，此时隐式为 `false`）                             |
| `plugins`                                         | GritQL/JS 插件路径，可带 `includes`                                                                           |
| `files`                                           | 文件发现与过滤（见三）                                                                                        |
| `vcs`                                             | git 集成（见三）                                                                                              |
| `formatter`                                       | 全局格式化（见四）                                                                                            |
| `linter`                                          | lint 预设、分组、domains（见六）                                                                              |
| `assist`                                          | assist action（见七）                                                                                         |
| `javascript` / `json` / `css`                     | 按语言覆盖 parser/formatter/linter/assist/globals                                                             |
| `graphql` / `grit` / `html` / `markdown` / `yaml` | 其他语言节；html formatter 实验性且默认 disabled                                                              |
| `tailwind`                                        | Tailwind 规则的 class 属性与函数清单                                                                          |
| `overrides`                                       | 按文件组覆盖（见下）                                                                                          |

覆盖层级（先弱后强）：

1. 全局节（`formatter.*` 等）
2. 语言节（`javascript.formatter.*` 等），官方说明"Language-specific settings take precedence over corresponding global settings"，未设置的语言项继承全局
3. `overrides[]` 数组，每项以 `includes` glob 匹配文件并承载各节（`formatter`、`linter`、`javascript`、`json` 等）；同一单值设置被多个 override 命中时"the last matching override takes precedence"
4. lint 优先级：显式单规则 > 分组 preset > `linter.rules.preset`；assist 同理

出处 https://biomejs.dev/reference/configuration/

monorepo：2.x 支持嵌套配置。子目录配置 `root: false` + `extends: "//"` 继承根配置；Biome 从当前目录向上查找最近的配置。

出处 https://biomejs.dev/reference/configuration/ 、 https://biomejs.dev/guides/configure-biome/

## 三、files 与 vcs：文件选择、排除与 gitignore

### 3.1 files.includes

- glob 数组；省略时不过滤（处理全部受支持文件），空数组 `[]` 选中零个文件
- 模式按顺序评估，`!` 前缀取反排除（如 `"!**/dist"`）；`!!` 前缀为 force-ignore，连 scanner 索引也不做（普通 `!` 排除的文件仍可能为 project/types 域分析被索引，`!!` 用于彻底阻止）
- glob 语法：大小写敏感、`/` 分隔、段内 `*`、跨段 `**`、`{js,ts}` brace、反斜杠转义；不支持 `?`、字符类、嵌套 brace、相邻/连续 globstar；前导 `./` 会被去除
- `node_modules` 始终被忽略，即使模式命中
- 1.x 的 `files.include` / `files.ignore` 已在 2.0.0 移除，统一为 `files.includes` 的正向 + `!` 取反语义；`biome migrate` 可自动转换（2.0.0 CHANGELOG："You can run biome migrate to convert include and ignore into includes automatically"）
- `files.maxSize` 默认 1 MiB，超限文件跳过并告警；`files.ignoreUnknown` 默认 `false`（true 时未知扩展名文件不报错）

排除 `dist`/`target` 等产物目录的两种方式：

```json
{ "files": { "includes": ["**", "!**/dist", "!**/target"] } }
```

或启用 `vcs.useIgnoreFile` 复用 `.gitignore`（见 3.2）。

### 3.2 vcs 节

| 选项                | 默认                | 说明                                                                                                    |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------- |
| `vcs.enabled`       | `false`             | 启用需同时设置 `clientKind`                                                                             |
| `vcs.clientKind`    | —                   | 目前仅 `git`                                                                                            |
| `vcs.useIgnoreFile` | `false`             | 应用 `.gitignore`、`.git/info/exclude` 与受支持的 `.ignore`（含嵌套 ignore 文件），模式相对所在目录解析 |
| `vcs.root`          | biome.json 所在目录 | VCS 文件查找目录，相对路径相对配置文件解析                                                              |
| `vcs.defaultBranch` | —                   | `--changed` 无 `--since` 时的比较基线；两者都没有时使用 `--changed` 的命令直接失败                      |

`formatter.includes` / `linter.includes` / `assist.includes` 只能在 `files.includes` 基础上收窄（schema 原文 "This option can only narrow the files selected by files.includes"）。

出处 https://biomejs.dev/reference/configuration/ 、 https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/configuration_schema.json 、 https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/CHANGELOG.md

## 四、formatter 选项与默认值

以下均为 2.6.8 的正式（非 nursery）选项。全局节适用所有语言，JS 专属项写在 `javascript.formatter`。

| 选项                | 取值                             | 默认       | 级别                        | 备注                                                                                                                                                |
| ------------------- | -------------------------------- | ---------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `indentStyle`       | `tab` \| `space`                 | `tab`      | 全局+语言                   | 默认是 tab，不是 space                                                                                                                              |
| `indentWidth`       | 0–24                             | `2`        | 全局+语言                   | tab 缩进时作为 tab 显示宽度参与行宽计算                                                                                                             |
| `lineWidth`         | 1–320                            | `80`       | 全局+语言                   |                                                                                                                                                     |
| `lineEnding`        | `lf` \| `crlf` \| `cr` \| `auto` | `lf`       | 全局+语言                   | `auto` 按平台取 CRLF/LF；默认固定 `lf`                                                                                                              |
| `attributePosition` | `auto` \| `multiline`            | `auto`     | 全局+JS                     | HTML/JSX 属性位置；1.6.0 引入                                                                                                                       |
| `bracketSpacing`    | boolean                          | `true`     | 全局+JS/JSON                | `{ value: 1 }` 与 `{value: 1}`                                                                                                                      |
| `bracketSameLine`   | boolean                          | `false`    | 全局+JS                     | 多行开标签的闭合括号位置；1.4.0 引入                                                                                                                |
| `expand`            | `auto` \| `always` \| `never`    | `auto`     | 全局+JS/JSON                | 数组/对象展开策略；2.0.0 引入；格式化 `package.json` 时默认按 `always` 处理                                                                         |
| `semicolons`        | `always` \| `asNeeded`           | `always`   | JS                          |                                                                                                                                                     |
| `quoteStyle`        | `double` \| `single`             | `double`   | JS；CSS 字符串同为 `double` | 避免转义时可交替使用另一引号                                                                                                                        |
| `jsxQuoteStyle`     | `double` \| `single`             | `double`   | JS                          | JSX 属性值引号                                                                                                                                      |
| `trailingCommas`    | `all` \| `es5` \| `none`         | `all`      | JS                          | `es5` 不含函数参数/调用/类型参数                                                                                                                    |
| `arrowParentheses`  | `always` \| `asNeeded`           | `always`   | JS                          |                                                                                                                                                     |
| `quoteProperties`   | `asNeeded` \| `preserve`         | `asNeeded` | JS                          |                                                                                                                                                     |
| `operatorLinebreak` | `after` \| `before`              | `after`    | JS                          | 2.2.0 引入                                                                                                                                          |
| `trailingNewline`   | boolean                          | `true`     | 全局+语言                   | 2.4.0 引入                                                                                                                                          |
| `delimiterSpacing`  | boolean                          | `false`    | 全局+JS/JSON/CSS            | `[ 1, 2, 3 ]` 风格；2.5.0 引入                                                                                                                      |
| `formatWithErrors`  | boolean                          | `false`    | 全局                        | 语法错误文件是否仍格式化                                                                                                                            |
| `useEditorconfig`   | boolean                          | `false`    | 全局                        | 读单个 `.editorconfig` 的 `indent_style`/`indent_size`/`end_of_line`/`insert_final_newline`；biome.json 优先；不支持级联与 EditorConfig `root` 属性 |

CSS 专属：`css.formatter.quoteStyle` 默认 `double`。JSON 专属见五。

出处 https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/configuration_schema.json 、 https://biomejs.dev/reference/configuration/ 、 CHANGELOG 各条目归属版本（`expand` 2.0.0、`operatorLinebreak` 2.2.0、`trailingNewline` 2.4.0、`delimiterSpacing` 2.5.0、`bracketSameLine` 1.4.0、`attributePosition` 1.6.0）

## 五、JSON 与 JSONC

- `json.parser.allowComments`、`json.parser.allowTrailingCommas`：未设置时"follow the file type's default behavior"（well-known 文件按其类别自动放宽，普通 `.json` 为严格 JSON）；显式设置可覆盖该行为，`biome.jsonc` 恒允许注释与尾逗号
- well-known 文件清单（按文件名而非扩展名识别，节选）：
  - 注释与尾逗号均允许（JSONC 级）：`tsconfig.json`、`jsconfig.json`、`.babelrc`、`.babelrc.json`、`babel.config.json`、`deno.json`、`devcontainer.json`、`.devcontainer.json`、`.swcrc`、`typedoc.json`、`nx.json`、`project.json` 等
  - 仅允许注释：`.eslintrc.json`、`.jshintrc`、`jscsrc`、`tslint.json`、`turbo.json`、`.ember-cli`
  - 严格 JSON：`.watchmanconfig`、`.tern-config` 等
  - `.vscode/*`、`.zed/*`、`.cursor/*` 目录下的 `.json` 允许注释与尾逗号
- `tauri.conf.json` 不在 well-known 清单内，按严格 JSON 处理（本仓库该文件确无注释，无需额外配置；若未来加注释，需在 `overrides` 中对该路径开 `json.parser.allowComments`）
- `json.formatter` 无独立缩进默认：`indentStyle`/`indentWidth` 未设置时继承全局（即默认 tab/2）；`json.formatter.trailingCommas` 取值 `none` \| `all`，默认 `none`；`expand` 对 `package.json` 默认按 `always`
- 因此对带注释的 `tsconfig.json` 无需任何配置——默认即按 JSONC 解析与格式化

出处 https://biomejs.dev/guides/configure-biome/#well-known-files 、 https://biomejs.dev/reference/configuration/

## 六、linter：preset、分组与 domains

### 6.1 分组与预设

分组全集：`a11y`、`complexity`、`correctness`、`nursery`、`performance`、`security`、`style`、`suspicious`。不存在 `strict` 分组（常见误记；ESLint 生态的 strict 概念在 Biome 中不存在）。

| 配置                       | 默认             | 说明                                                                                                       |
| -------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `linter.enabled`           | `true`           |                                                                                                            |
| `linter.rules.preset`      | `"recommended"`  | `recommended`（推荐的非 nursery 规则）\| `all`（全部非 nursery）\| `none`；2.6 起取代 `rules.recommended`  |
| `linter.rules.recommended` | `true`（已废弃） | "will be removed in the next major version. Use `linter.rules.preset` instead"；`biome migrate` 可自动更新 |

- recommended 预设默认开启 correctness/suspicious 等组的推荐规则；`style` 组在推荐集内但其规则"only generate warnings instead of errors"（默认 warning 级）
- nursery：新规则的孵化分组，stable 版本默认不启用、需显式开启；"Rules that belong to this group are not subject to semantic version"（不受 semver 约束，minor 间可变可删）；nightly 构建中默认运行；规则稳定后晋升到正式分组（晋升为推荐规则属 minor 变更）
- 单条规则配置：`"off"` / `"on"`（默认 severity）/ `"info"` / `"warn"` / `"error"`，带选项时对象形式 `{ "level": "error", "options": {}, "fix": "safe"|"unsafe"|"none" }`；分组整体可设 `"off"`/`"on"`/severity 或对象 `{ "recommended": true, "<rule>": "error" }`；分组内另有 `preset` 覆盖 `linter.rules.preset`

```json
{ "linter": { "rules": { "style": { "noShoutyConstants": "on" } } } }
```

### 6.2 domains

`linter.domains`：按框架/项目特征聚合规则，取值 `all` | `recommended` | `none`。2.6.8 全集：`astro`、`drizzle`、`next`、`playwright`、`project`、`qwik`、`react`、`reactNative`、`solid`、`svelte`、`tailwind`、`tanstackQuery`、`test`、`turborepo`、`types`、`vue`。

- 部分域按 `package.json` 依赖自动激活（如 react ≥16.0.0、next ≥14.0.0 声明即激活对应 recommended）
- `project` 域：模块图/依赖解析类规则（`noPrivateImports`、`noUndeclaredDependencies`、`noUnresolvedImports`、`useImportExtensions`、`noImportCycles`）
- `types` 域：类型推断规则（`noFloatingPromises`、`useAwaitThenable`、`noMisusedPromises`、`useStrictBooleanExpressions` 等）
- `project`/`types` 域激活全项目扫描与依赖索引，官方明示"The scanning phase will have a performance impact on the linting process"

出处 https://biomejs.dev/linter/ 、 https://biomejs.dev/linter/domains/ 、 https://biomejs.dev/reference/configuration/

## 七、assist（Biome 2.0 起）

- 2.0.0 起 v1 顶层 `organizeImports` 节移入 assist（CHANGELOG："The `organizeImports` is now part of Biome Assist"）；assist action "similar to the fixes in lint rules, but without the diagnostics"，由 `biome check`/`ci` 与编辑器 source action 执行，无独立 `biome assist` 子命令
- `assist.enabled` 默认 `true`；`assist.actions.preset` 默认 `recommended`（另有 `all`/`none`）；action 的 level 只有 `"on"`/`"off"`（无 severity）
- `source` 组 action（2.6.8）：`organizeImports`、`useSortedKeys`、`useSortedAttributes`、`useSortedPackageJson`、`useSortedEnumMembers`、`useSortedInterfaceMembers`、`useSortedProperties`、`useSortedTypeFields`、`noDuplicateClasses` 及 GraphQL 排序系列
- `organizeImports` 选项：`groups`（预定义组 `:URL:`、`:NODE:`、`:BUN:`、`:PACKAGE_WITH_PROTOCOL:`、`:PACKAGE:`、`:ALIAS:`、`:PATH:`、`:STYLE:` 与特殊条目 `:BLANK_LINE:`，加自定义 matcher 的 `source`/`type`/`kind` 字段；未配置时按 URL → 协议前缀 → 包 → 别名 → 相对路径排序，组内 natural order）、`identifierOrder` 默认 `natural`、`sortBareImports`
- `useSortedKeys` 选项：`sortOrder`、`groupByNesting`（按值嵌套深度分组排序）

```json
{
  "assist": {
    "actions": {
      "source": {
        "organizeImports": {
          "level": "on",
          "options": { "groups": ["...", ":PACKAGE:", ":TYPE:"] }
        }
      }
    }
  }
}
```

出处 https://biomejs.dev/blog/biome-v2/ 、 https://biomejs.dev/assist/actions/organize-imports/ 、 https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/CHANGELOG.md

## 八、CLI 命令面与退出码

| 命令            | 行为                                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `biome init`    | 在当前目录生成默认 biome.json（`--jsonc` 生成 biome.jsonc）                                                                                                                                                         |
| `biome check`   | "Checks the specified files for formatting, linting, and assist actions"，format + lint + assist 一体                                                                                                               |
| `biome format`  | 仅格式化检查/写回                                                                                                                                                                                                   |
| `biome lint`    | 仅 lint（`--suppress` 与 `--reason` 生成 suppression 注释）                                                                                                                                                         |
| `biome ci`      | CI 场景的三合一检查，"without modifying files"，不支持 `--write`；支持 `--changed`/`--since`                                                                                                                        |
| `biome migrate` | 预览版本升级所需的配置变更，`--write` 应用；子命令 `migrate eslint`（导入 ESLint 配置与 ignore，`--include-inspired`、`--include-nursery`）、`migrate prettier`（导入 Prettier 配置与 ignore）、`migrate stylelint` |
| `biome explain` | 打印规则文档或 daemon 日志路径                                                                                                                                                                                      |
| 其他            | `start`/`stop`（daemon）、`version`、`rage`（诊断报告）、`search`（实验 GritQL）、`lsp-proxy`、`upgrade`（standalone 安装自更新）、`inspect`、`clean`                                                               |

关键 flag：

- `--write`（别名 `--fix`）应用格式化与安全修复，`--unsafe` 放开 unsafe 修复
- `--staged`：仅检查暂存文件，官方注明"intended for local use"；`--changed`（配 `vcs.defaultBranch` 或 `--since=REF`）："intended for CI"
- `--error-on-warnings`：出现 warning 诊断即以错误状态退出
- `--reporter=<default|concise|summary|json|json-pretty|github|gitlab|junit|checkstyle|rdjson|sarif>`，可重复并用 `--reporter-file` 落盘；`github` 生成 GitHub workflow command 注解（PR diff 内联标注）
- `--no-errors-on-unmatched`：无匹配文件时不报错；`--files-ignore-unknown=true`：未知类型文件跳过

退出码（2.6.8 本地实测）：无诊断退出 0；仅有 warning 退出 0；有 error 退出 1；warning 加 `--error-on-warnings` 退出 1。

`migrate eslint/prettier` 的定位：把既有 `.eslintrc`/flat config 与 `.prettierrc` 的已支持项映射进 biome.json 并导入 ignore 文件，默认仅预览差异；对 Biome 没有对应实现的规则/选项只能丢弃或以 `--include-inspired`（映射"受其启发"的规则）、`--include-nursery`（引入 nursery 近似规则）近似替代，不能保证语义等价——本项目此前无 ESLint/Prettier，无迁移需求。

出处 https://biomejs.dev/reference/cli/ 、本地 `bunx @biomejs/biome@2.6.8` 实测

## 九、CI 与 git hooks

### 9.1 GitHub Action

```yaml
- name: Setup Biome CLI
  uses: biomejs/setup-biome@v2
  with:
    version: 2.6.7 # 可省略：自动探测
- run: biome ci
```

`version` 支持 `latest` 或精确号；省略时按 lockfile（npm/yarn/pnpm/bun）→ package.json → biome.json `$schema` URL 的顺序自动探测，semver 范围取满足的最高版；`token` 默认 `github.token`；`working-dir` 指定探测目录。

出处 https://github.com/biomejs/setup-biome

### 9.2 pre-commit / husky

- 官方 git hooks 配方：husky 挂 `lint-staged`，对 staged 文件跑 `biome check --write --no-errors-on-unmatched` 系列
- shell 方案：`.git/hooks/pre-commit` 直接 `biome check --staged --files-ignore-unknown=true --no-errors-on-unmatched`，并对部分暂存（partial staging）场景用 `git update-index --again` 收尾
- pre-commit 框架：官方钩子仓库 `biomejs/pre-commit`，四个 hook id：`biome-ci`、`biome-check`、`biome-format`、`biome-lint`；须用 `additional_dependencies: ["@biomejs/biome@<version>"]` 锁版本

出处 https://biomejs.dev/recipes/git-hooks 、 https://github.com/biomejs/pre-commit

## 十、类型感知规则现状

- Biome 2.0（代号 Biotype）自带类型合成器，官方口径"the first JavaScript and TypeScript linter that provides type-aware linting rules that doesn't rely on the TypeScript compiler"，可"lint your project without necessarily installing the typescript package"
- 启用方式：`linter.domains` 开 `types`（推断规则）与 `project`（模块图规则），激活 scanner 全项目扫描与依赖索引
- 覆盖度：`noFloatingPromises` "can detect floating promises in about 75% of the cases that would be detected by using typescript-eslint"，性能成本低得多；类型相关规则不进默认 recommended
- 与 tsc 的关系：Biome 的推断不依赖、也不替代 tsc 的类型检查；项目仍需 `tsc --noEmit` 做权威类型校验（Doot 现有 `bunx tsc` 脚本保留）

出处 https://biomejs.dev/blog/biome-v2/ 、 https://biomejs.dev/linter/domains/

## 十一、编辑器集成

VS Code 官方扩展 `biomejs.biome`（Marketplace 与 Open VSX，VSCodium/Cursor 用后者）：`editor.formatOnSave` + code action `source.fixAll.biome`（安全修复）与 `source.organizeImports.biome`（import 排序）；常用设置 `biome.requireConfiguration`（默认 false，true 时仅工作区存在 biome.json 才接管）、`biome.lsp.bin`（自定义二进制路径）。

出处 https://biomejs.dev/reference/vscode/

## 十二、版本策略与锁定

官方 versioning 约定（节选）：

| 级别  | 纳入                                                                                                                                                            |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| major | 导致格式化输出变化或 lint 报错增减的配置变更（增删选项、改默认值）；公共 API 变更                                                                               |
| minor | 新增规则、规则晋升稳定组、加入 recommended 规则、nursery 晋升推荐、新语言特性支持（"even if that results in more reported lint errors"）、移除 recommended 规则 |
| patch | 误报修复；"Changing the formatting of established syntax" 也归 patch                                                                                            |

即 patch 也可能改变格式化结果，minor 会新增诊断；官方因此建议锁定精确版本——quick start 安装命令统一带 `-E`，setup-biome 也建议 pin 依赖版本。升级路径：minor/major 升级后跑 `biome migrate --write` 应用配置层的破坏性变更改写。nursery 规则与配置不受 semver 保护。

出处 https://biomejs.dev/internals/versioning 、 https://biomejs.dev/guides/getting-started/

## 十三、Doot 的落地配置

Biome 已按下列配置落地（`biome.json`、`.gitattributes`、根 `package.json`、CI），一至十二节的事实核对支撑各项选择。

### 13.1 biome.json

```json
{
  "$schema": "./node_modules/@biomejs/biome/configuration_schema.json",
  "vcs": {
    "enabled": true,
    "clientKind": "git",
    "useIgnoreFile": true,
    "defaultBranch": "main"
  },
  "files": {
    "includes": [
      "**",
      "!apps/desktop/ui/components/ui",
      "!core/adapters/*/tests/fixtures",
      "!core/bindings",
      "!core/provider-api/bindings",
      "!bun.lock"
    ]
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "space",
    "indentWidth": 2,
    "lineEnding": "lf"
  },
  "css": {
    "parser": {
      "tailwindDirectives": true
    }
  },
  "linter": {
    "enabled": true,
    "rules": { "preset": "recommended" }
  },
  "javascript": {
    "formatter": { "quoteStyle": "double" }
  },
  "assist": {
    "enabled": true,
    "actions": { "source": { "organizeImports": "on" } }
  }
}
```

逐项依据：

| 项                                        | 依据                                                                                                                                                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema` 指本地文件                      | 【事实】始终与安装版本一致，官方推荐优先于版本化 URL                                                                                                                                                                                                                          |
| `vcs.useIgnoreFile: true`                 | 【事实】复用 `.gitignore` 的 `node_modules`、`dist`、`target`（无斜杠的 `dist` 匹配任意层级，覆盖 `core/adapters/claude/bridge/dist`）；不必再在 `files.includes` 重复排除产物目录。【推断】保留 `"!**/dist"`、`"!**/target"` 双写亦可，属冗余防御                            |
| `vcs.defaultBranch: "main"`               | 【推断】为将来 CI 用 `biome ci --changed` 留基线；不用 `--changed` 可省略                                                                                                                                                                                                     |
| 排除 `fixtures/**`                        | 【推断】`core/adapters/*/tests/fixtures` 是各协议工作包的回放基线（含 round-trip 忽略测试），格式化或 lint 改动会牵动测试语义。`.gitignore` 不覆盖它们，必须显式排除。【事实】JS 属于 Biome 默认会处理的文件类型，不排除就会被 check 覆盖                                     |
| 排除生成目录与锁文件                      | 【推断】`!apps/desktop/ui/components/ui` 为 shadcn 生成目录，视同第三方源码（见桌面 UI 层架构）；`!core/bindings` 与 `!core/provider-api/bindings` 为 ts-rs 生成物，事实来源在 Rust；`!bun.lock` 为锁文件，均不应被格式化或 lint 改写                                         |
| `indentStyle: "space"` + `indentWidth: 2` | 【推断】Biome 默认 `tab` 与 Doot 现有源码（2 空格）不符，显式覆盖避免全量 reformat 产生 tab                                                                                                                                                                                   |
| `lineEnding: "lf"`                        | 【推断】默认即 `lf`，显式写出以表明意图。工作区虽是 CRLF（`core.autocrlf=true`，index 全为 LF），配合下述 `.gitattributes` 统一为 LF 后 check 不会因行尾抖动。备选 `"crlf"` 保持 Windows 行尾，但会与 CI（ubuntu）反向打架，不推荐；`"auto"` 按平台取值，跨平台必然抖动，禁用 |
| `quoteStyle: "double"`                    | 【推断】默认即 `double` 且与现有代码一致，写出来仅为自文档                                                                                                                                                                                                                    |
| `css.parser.tailwindDirectives: true`     | 【事实】schema 描述：解析 Tailwind CSS 4.0 的指令与函数（`@theme`、`@utility`、`@variant`、`@source`、`@apply`），默认 `false`。【推断】`apps/desktop/ui/App.css` 为 Tailwind v4 CSS-first 入口（`@import "tailwindcss"`、`@theme inline`），不开启则 CSS 解析报错            |
| linter 用 `rules.preset`                  | 【事实】`rules.recommended` 已废弃，下个 major 移除                                                                                                                                                                                                                           |
| react domain 不配置                       | 【事实】依赖声明 react ≥16 即自动激活 react 域 recommended 规则；【推断】如需更强确定性可显式 `"domains": { "react": "recommended" }`                                                                                                                                         |
| `types`/`project` 域暂不开                | 【推断】全项目扫描有性能成本，且 `noUnusedLocals`/`noUnusedParameters` 已由 tsconfig 承担；后续要 `noFloatingPromises` 等再单独开                                                                                                                                             |
| claude 桥不建嵌套配置                     | 【推断】`core/adapters/claude/bridge` 的 TS 源码由根配置直接覆盖（`files.includes` 默认含全部），`node_modules`/`dist` 已被忽略；只有当子项目需要独立规则集时才建 `root: false` + `extends: "//"` 的嵌套 biome.json【事实：嵌套配置机制存在】                                 |
| tsconfig.json / tauri.conf.json           | 【事实】`tsconfig.json` 在 well-known JSONC 清单（注释自动合法，零配置）；`tauri.conf.json` 按严格 JSON 处理，本仓库该文件无注释，零配置                                                                                                                                      |
| `trailingCommas`、`semicolons` 等其余选项 | 【推断】全部采用默认值（`all`/`always`/...），与现有代码风格冲突面小，首启只跑一次 `format --write` 全量对齐                                                                                                                                                                  |

### 13.2 行尾与 .gitattributes（已落地）

【事实】git 现状：`core.autocrlf=true`，index 内全 LF，工作区 CRLF 混合；Biome `lineEnding` 默认 `lf`。
仓库已引入 `.gitattributes` 统一：

```
* text=auto eol=lf
*.png binary
*.ico binary
*.icns binary
```

checkout 即 LF，本地 `biome check` 与 CI 一致；后续可把 `core.autocrlf` 设为 `input` 或 `false` 消除双重转换。

### 13.3 package.json 脚本与依赖（已落地）

采用最小集（`format` 系列被 `check` 覆盖，不再单列），根 `package.json` 仅两条：

```json
{
  "scripts": {
    "lint": "biome check",
    "lint:fix": "biome check --write"
  }
}
```

- 依赖以精确版本锁定：`@biomejs/biome` 为 `2.6.8`【事实：`-E` 为官方 pin 精确版本的方式；patch 也可能改格式化输出，禁止 `^` 范围】
- 类型检查由 `tsc -b`（根 `build` 与 CI）承担，Biome 不做类型检查【事实：见十】

### 13.4 CI 接入（已落地）

`.github/workflows/ci.yml` 在 `bun install` 之后执行（action 从 bun.lock 自动探测版本【事实】）：

```yaml
- uses: biomejs/setup-biome@v2
- run: biome ci --error-on-warnings
```

`--error-on-warnings` 使 style 组的 warning 也阻断（不加则仅 error 阻断【事实：实测退出码】）。如需 PR 内联注解，可换 `biome ci --reporter=github`【事实：github reporter 生成 workflow command 注解】。

### 13.5 fixtures 取舍小结（已落地）

结论为不纳入：它们是被测 payload 而非工程源码，lint 价值低于测试基线稳定性风险；若未来想 lint，用 override 单独降级为只跑 `noDebugger` 一类无害规则即可，不必全局开启。

## 来源列表

官方文档，站点为 biomejs.dev

- https://biomejs.dev/guides/getting-started/
- https://biomejs.dev/guides/configure-biome/ （含 #well-known-files）
- https://biomejs.dev/reference/configuration/
- https://biomejs.dev/reference/cli/
- https://biomejs.dev/reference/vscode/
- https://biomejs.dev/linter/
- https://biomejs.dev/linter/domains/
- https://biomejs.dev/assist/actions/organize-imports/
- https://biomejs.dev/recipes/git-hooks
- https://biomejs.dev/blog/biome-v2/
- https://biomejs.dev/internals/versioning

官方仓库，均为 GitHub biomejs 组织

- https://github.com/biomejs/biome/releases/tag/%40biomejs%2Fbiome%402.6.8 （2.6.8 发布）
- https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/configuration_schema.json （2.6.8 配置 schema，默认值一手来源）
- https://github.com/biomejs/biome/blob/%40biomejs%2Fbiome%402.6.8/packages/%40biomejs%2Fbiome/CHANGELOG.md （选项引入版本与 2.0.0 破坏性变更记录）
- https://github.com/biomejs/setup-biome （官方 GitHub Action）
- https://github.com/biomejs/pre-commit （官方 pre-commit hooks）

其他

- npm registry `@biomejs/biome` dist-tags（latest = 2.6.8）
- `bunx @biomejs/biome@2.6.8` 本地实测（init 输出、退出码、`--help`）
