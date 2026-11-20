# T3Code 前端功能目录

枚举 T3Code 用户在界面上可见、可操作的功能，按功能模块分节组织（机制细节见本目录各能力文档，此处不重复）。基线：commit `6ef2c05`（2026-11-17），源码仓库 `D:\GitHub\T3Code`。层级约定：文档按模块用 `##` 二级标题分节，每节一棵以模块名为根的独立功能树，用嵌套无序列表（`-`，2 空格一层）列出子功能，深度 2-4 层；模块源码目录尾注在标题行；只收用户可达的界面功能，设置里可开启的实验能力标注【实验】，纯开发调试入口不收；移动端与 `t3` CLI 交互面在文末单独简表。

## 应用外壳与导航（apps/web/src/components/sidebar/、Sidebar.tsx、SidebarChrome.tsx）

- 应用外壳与导航
  - 侧栏项目分组
    - 新建线程入口
    - 全部项目筛选
    - 项目搜索
    - 项目置顶/取消置顶
    - 项目图标与 favicon 展示
    - 复制项目路径
    - 项目设置入口
  - 侧栏线程列表
    - 草稿块（draft 线程行）
    - 线程状态指示（运行中/已结算/已打盹、linked PR 指示）
    - 线程操作菜单（右键）
      - 重命名线程
      - 重新生成标题
      - 置顶/取消置顶
      - 结算/取消结算（settle/unsettle）
      - 打盹（snooze 预设与自定义时间）
      - 自动结算行为（跟随设置/永不）
      - 标记未读
      - 分享给访客
      - 在该分支新建线程
      - 转为项目（Turn into project：无项目的独立文件夹线程一键建为项目）
      - 在线程内查找
      - 复制路径/分支/线程引用/线程 ID
      - 归档线程
      - 删除线程
      - 项目设置入口
    - 批量操作（批量结算、批量打盹、批量标记未读、批量删除、批量取消置顶）
    - 线程搜索与搜索结果列表
    - 线程跳转槽位（按住修饰键显示 1-9 提示、数字直达线程）
    - 上一个/下一个线程切换（mod+shift+[ / ]）
    - 线程删除撤销通知（undo notice）
    - 文件夹拖放到侧栏
    - Provider 更新提示 pill
    - 更新胶囊（release notes、Update everything 对话框）
  - 侧栏底部入口
    - 侧栏开合
    - 历史后退/前进
    - T3 Code 主页
    - Issues 入口
    - Usage 入口
    - Settings 入口
    - T3 Connect 登录/头像入口
  - 工作区布局
    - 主区 + 右侧面板分栏
    - 历史滑动导航（触摸滑动后退/前进）
    - 重新打开已关闭视图（view.reopenClosed）
    - Settings/Usage 模态路由（AppRouteModal）
    - 连接状态指示点
    - 桌面通知协调（线程活动通知）
    - 后台线程活动播报
  - 空状态
    - 无项目首页（NoProjectsHero，含添加项目按钮）
    - 托管部署空状态（HostedEmptyState）
    - 草稿启动失败重试
  - GitHub Star 提示

## 命令面板与全局查找（apps/web/src/components/CommandPalette.tsx、search/、chat/ThreadFindBar.tsx）

- 命令面板与全局查找
  - 命令面板（mod+K）
    - 动作
      - 在当前项目新建线程
      - 在指定项目新建线程（New thread in…）
      - 无项目新建线程
      - Triage an issue
      - 在当前线程查找
      - 在浏览器页面查找
      - 复制 prompt link（含带 repo 与 model 变体）
      - 关联/查看线程关联的 Pull request
      - 分享给访客
      - 重启 agent 会话（Restart agent session）
      - 前往文件（Go to file）
      - 搜索项目内容（Search project contents）
      - 新建项目（New project）
      - 添加项目（Add project）
      - 打开 WSL 文件夹
      - 打开 Pull requests / Issues / Usage / Settings
      - 在另一个应用中使用 T3 Code（MCP）
      - 项目设置
      - 工作区焦点循环（focusNext/focusPrevious）
      - 切换主题与外观（Light/Dark/System）
    - 最近线程（Recent Threads）
    - 线程消息内搜索（In messages）
    - 项目列表跳转
    - 设置项搜索直达
  - 线程内查找条（ThreadFindBar，匹配导航）
  - 项目内容搜索对话框（ProjectContentSearchDialog）
  - 预览页内查找条（PreviewFindBar）
  - 文件选择器（filePicker.toggle）

## Composer 消息输入（apps/web/src/components/chat/ChatComposer.tsx 及 composer* 模块）

- Composer 消息输入
  - 提示编辑器（Tiptap 富文本）
    - 代码块与语言选择
    - 列表续写与 Markdown 粘贴
    - 撤销分组
    - 文本方向（LTR/RTL）
    - 占位文案
    - 预测下一提示（provider 预测的后续 prompt 占位展示，Tab 接受、Escape 关闭；Labs「Suggest next prompt」开启）【实验】
    - 提示长度校验
  - 触发菜单
    - @ 文件路径补全
    - @ Pull request 引用
    - / 命令（/model、/side、/btw、/clear）
    - provider skill 触发（slash skill 搜索）
    - 模型 mention chip
  - 附件
    - 附件按钮/拖放/粘贴上传（图片与文件）
    - 文件夹拖放
    - 附件缩略条（预览、下载、上传进度、排队附件、持久性警告）
    - 图片压缩
    - 问题附件（question attachments）
  - 上下文引用 chips
    - 图片/文件/终端/元素/预览标注/review 评论/mention/线程/环境/响应引用
    - 上下文拖拽插入
    - 跨线程/环境复制粘贴上下文片段
  - 控制条
    - 模型选择（Provider 分组模型列表、provider 跳转快捷键、模型编号 1-9 直达、模型可用性提示）
    - 推理力度 effort（增减档位）
    - 发送方式（前台/后台/备用发送）
    - 运行环境与 Workspace/worktree 选择
    - 分支选择
    - Traits 预设（ultrathink 等）
    - 语音听写按钮
    - 提示词暂存（prompt stash：暂存、恢复、删除）
    - 历史提示词回填
    - 折叠紧凑菜单
  - 发送与队列
    - 发送/发送并新建线程
    - 排队消息管理（查看、编辑、删除、steer）
    - 多模型同时发送
    - 停止生成（含强停）
    - 草稿持久化与恢复（折叠预览）
  - Composer 横幅
    - Provider 状态横幅
    - 用量限额恢复横幅（UsageLimitRecoveryBanner）
    - Server 更新状态
    - 权限上下文提示（ComposerContextPermissions）
    - 系统横幅栈

## 消息时间线（apps/web/src/components/chat/MessagesTimeline.tsx 及 Timeline* 模块）

- 消息时间线
  - 消息行
    - 用户消息（附件预览/下载、上下文 chips、从此处编辑重发）
    - 助手消息（复制、引用 chip 与来源、选中文本引用到 composer、从该响应分叉 fork、在侧聊中回复）
    - 工具与工作条目（WorkLog、命令输出面板、shell 命令块、子代理 tooltip、后台工作详情）
    - 单轮变更文件树（变更文件列表、Open diff 按钮、文件级右键菜单）
    - 生命周期行与系统分隔（turn 开始/结束、压缩等事件行）
  - Markdown 渲染
    - 代码高亮与代码复制
    - 外链警告
    - 文件链接与线程链接跳转
    - 链接右键菜单（外链：集成浏览器 / 系统浏览器打开、复制链接；文件链接：预览媒体、编辑器打开、集成浏览器打开、Reveal、复制路径）
    - 表格、数学公式、Mermaid 图、details 折叠块
  - 媒体渲染
    - 图片画廊与放大查看
    - 视频播放器
    - HTML 渲染对话框（缩放）
    - MCP Apps 帧（全屏切换）
    - 附件文件内嵌预览
  - 时间线导航
    - 加载更早 turn
    - Timeline minimap 缩略导航（含滚轮）
    - 滚动锚定与跟随、Thread now 指示
    - 检查点回滚（rewind 到某条消息）
    - 线程访问水印
  - 计划提案卡（ProposedPlanCard）

## 运行控制与审批（apps/web/src/components/chat/、permissions/）

- 运行控制与审批
  - 审批操作（批准/拒绝/更多审批选项）
  - 结构化问题面板（逐题导航、作答与附件）
  - 子线程审批（ChildThreadApprovals）
  - 本地子线程工作对话框（NativeChildWorkDialog）
  - 权限检查清单（PermissionChecklist）
  - 密钥请求卡（SecretRequestCard）
  - 机器链接请求卡（LinkRequestCard，peer link）
  - 排队消息 steer 与编辑
  - 结算/取消结算（settle）
  - 中断当前 turn
  - 重启 agent 会话
  - 后台运行（后台发送、后台工作详情、完成通知）

## 线程详情与线程关系（apps/web/src/components/chat/ThreadDetailsPanel.tsx）

- 线程详情与线程关系
  - Workspace 区（工作区路径、worktree 状态与创建卡 WorktreeSetupCard）
  - Version Control 区（GitActionsControl）
  - Servers 区（线程注入的 MCP servers）
  - Automations 区（定时任务入口与状态）
  - Usage 区（用量限额、上下文窗口占用）
  - 线程关系
    - Lineage 父子线程列表（运行中计数）
    - Side chats 列表
    - lineage workflow 行
  - 关联项行
    - 关联 Pull request 行
    - 关联 Issue 行
  - 详情项菜单（添加关联项）
  - 线程详情面板开合

## 面板布局与侧面板（apps/web/src/components/RightPanelTabs.tsx、ChatCanvas.tsx、PanelLayoutControls.tsx）

- 面板布局与侧面板
  - 面板管理
    - 右侧面板开合/关闭/最大化/还原
    - 新建面板（rightPanel.new）
    - 面板宽度调整与布局保持
    - 关闭视图重开
  - 面板 surface 类型
    - Browser
    - Terminal
    - Files
    - Diff
    - Pull request
    - Linked pull requests
    - Device
    - Side chat
  - 面板 tab 操作（关闭、静音媒体 tab、重命名 device tab）
  - 线程终端抽屉开合（terminal.toggle）
  - Side chat 面板（关闭、删除）
  - 线程画布布局（ChatCanvas）

## 浏览器预览（apps/web/src/components/preview/、browser/）

- 浏览器预览
  - 预览工具栏
    - 地址栏（搜索或输入 URL）
    - 后退/前进
    - 刷新/停止
    - 系统浏览器打开
  - 缩放控制（放大/缩小/重置、缩放指示）
  - 页内查找（PreviewFindBar）
  - 标注（Annotate preview：元素拾取、标注发回 composer、标注语音朗读）
  - 截图与录屏（捕获截图、停止录制）
  - 设备工具条（响应式设备尺寸、屏幕旋转）
  - 多浏览器 profile（选择 profile 打开）
  - 预览会话管理（多 tab 会话、关闭会话、不可达状态、空状态）
  - 本地 dev server 发现（发现的端口卡片、一键打开）
  - 最近 URL 卡片
  - 画中画迷你播放器（ThreadPreviewMiniPlayer、桌面 PiP 窗口、弹窗打开）
  - Agent 操作光标显示（AgentBrowserCursor）
  - 文件在预览中打开、终端链接在预览中打开

## 终端（apps/web/src/components/ThreadTerminalDrawer.tsx、PersistentThreadTerminals.tsx）

- 终端
  - 终端抽屉（多终端标签、开合）
  - 持久线程终端（线程运行期间常驻）
  - 终端操作
    - 新建终端（terminal.new）
    - 水平/垂直拆分（terminal.split/splitVertical）
    - 关闭终端（terminal.close）
    - 写入终端输入
  - 终端输出链接识别点击
  - 终端输出引用为 composer 上下文（TerminalContextInlineChip、待引用终端上下文面板）

## 文件浏览与编辑（apps/web/src/components/files/）

- 文件浏览与编辑
  - 文件树（FileExplorerPane：目录展开、面包屑、文件树拖拽为 mention）
  - 文件上下文菜单（复制路径等）
  - 文件预览与编辑（FilePreviewPanel）
    - 源码编辑与保存（保存会话、脏状态恢复）
    - 只读源码预览
  - 预览格式
    - Markdown 预览
    - PDF 预览
    - Office 文档预览（含 OpenXML）
    - 音频/视频预览
    - 字体文件预览
    - Mermaid 文件预览
    - Notebook 预览
    - CSV/分隔表格预览（含虚拟化大表）
    - 大文本查看
    - 二进制文件查看
    - 图片预览
  - 项目文件选择器（ProjectFilePicker）
  - 文件行注释（fileCommentAnnotations）

## Diff 查看与代码审查（apps/web/src/components/DiffPanel.tsx、diffs/）

- Diff 查看与代码审查
  - Diff 面板
    - Diff 范围选择（工作区/提交对比）
    - 对比基准分支切换（comparison base、仅远端冲突选择）
    - 布局切换（stacked/split）
    - 自动换行开关
    - 隐藏测试文件
    - 全部折叠/展开
    - 刷新 diff
  - 文件树（DiffFileTree、文件状态、文件级折叠/展开）
  - 行内审查
    - 可标注代码视图（AnnotatableCodeView）
    - diff 行注释（添加/删除、评论提交快捷键）
    - 评论上下文引用到 composer（review comment）
  - 文件操作
    - 复制文件路径
    - diff 统计标签（增删行数）
    - 打开对应提交
  - Diff 偏好设置（diffs 设置联动）

## Git 操作与 Worktree（apps/web/src/components/GitActionsControl.tsx、BranchPicker.tsx）

- Git 操作与 Worktree
  - Git 快捷操作
    - Commit（提交信息编辑、文件包含/排除勾选）
    - Push
    - Commit + Push
    - Pull
    - 发布仓库（Publish repository，私有/公开选择）
    - 提交失败恢复（提交信息保留）
  - 分支状态展示
  - Worktree
    - Worktree 创建卡（WorktreeSetupCard）
    - Worktree 基分支选择（WorktreeBaseBranchPicker）
    - 分支选择器（从远程分支开始 worktree）
    - 切换上一个 worktree
    - 分支命名规则设置
    - Worktree 清理（存储设置中的 cleanup）
  - 编辑器集成
    - 打开文件于外部编辑器（OpenInPicker，多编辑器品牌）
    - 打开收藏编辑器（editor.openFavorite）

## Pull request 工作台（apps/web/src/components/pullRequest/）

- Pull request 工作台
  - PR 列表页
    - 搜索（支持 label: 等过滤语法）
    - 过滤菜单（compact filter）
    - 列表分组与行状态指示
    - Saved views（保存视图菜单）
    - PR 栈视图（stack layers、栈菜单与弹层）
    - 候选 PR 选择（关联到线程）
    - 列表空态与不可用状态
  - PR 详情
    - PR 链接右键菜单（复制链接、在宿主打开；消息内 PR 链接另有 Link to thread / Unlink from thread）
    - Summary tab
    - Timeline tab（评论、reactions、新旧顺序切换、more replies）
    - Code tab（diff 查看、viewed 标记、行评论、diff 选项、变更统计）
    - Guide tab（Review guide：生成、导览 tour、侧栏 rail、笔记）
    - 操作菜单（Close/Merge/Ready for review/Reopen 快捷操作、Revert、允许维护者编辑）
    - Checks 弹层（CI 状态）
    - 标题/描述编辑
    - Reviewers 与 labels 选择
    - 评论（发表、解决会话、markdown 编辑）
    - Review 表单（review 类型与注释）
    - Base 分支信息与 copy number
    - Change breakdown 网格
  - 线程关联
    - 关联/解除关联 PR（LinkPullRequestDialog）
    - 线程侧 PR 面板（ThreadPullRequestsPanel）
    - PR 上下文注入 composer（PullRequestContextDetails）

## Issues 工作台与 triage（apps/web/src/components/issue/）

- Issues 工作台与 triage
  - Issues 列表页
    - 搜索
    - 过滤器（labels、people、状态）
    - Saved views
    - 列表偏好与排序
    - 刷新与不可用状态
  - Issue 详情
    - 标题/描述编辑
    - 评论 composer 与 activity（评论数）
    - Assignees 与 labels 选择
    - 关联 Pull requests 区
    - 关联/解除关联线程
    - 刷新 issue
  - Triage 工作流
    - Triage an issue 入口（命令面板）
    - Triage 草稿 hero（TriageDraftHero）
    - Triage 会话行（线程内 workflow 行）

## 设备工作台（apps/web/src/components/device/）

- 设备工作台
  - 设备流送视图（DeviceStreamView：Android/iPhone 视口、Duo 双屏、折叠屏控件、trackpad）
  - 设备控件栏（DeviceControlsRail）
  - 设备工具面板（DeviceToolsPanel）
    - Host 诊断
    - App 外观（含 Liquid Glass）
    - 无障碍
    - 推送通知
    - 位置预设
    - 权限
  - 设备接入设置（DeviceSetup、host 可用性与更新、工具版本）
  - 线程内 Device 面板 surface

## 用量（apps/web/src/components/usage/、routes/_chat.usage.tsx）

- 用量
  - Usage 页
    - 周期切换（day/week/month/quarter）
    - 指标切换（cost/tokens/limits）
    - Provider 用量图表
    - 明细 breakdown（按 provider、按时间）
    - 未定价用量详情
    - 多环境报告警告
    - 刷新用量/限额
    - 用量占比条（UsageShareBar）
  - 用量限额
    - 限额列表（单源与 pooled）
    - 添加额度源对话框（AddUsageLimitSourceDialog）
    - 限额模型对话框（UsageModelDialog）
    - ChatGPT plan 共享状态（Codex 额度）
  - 价格覆盖（UsagePriceOverrides、价格表单与表格）
  - Provider 用量源设置（UsageProviderSettings）
  - 用量快捷键（usage.open/cost/tokens/limits、周期切换）

## 设置（apps/web/src/components/settings/、routes/_chat.settings.*）

- 设置
  - 设置外壳
    - 分区导航（Preferences/Agents/Code/Connections/More）
    - 设置范围切换（device/environment/project/checkout scope）
    - 设置继承提示（SettingInheritance）
    - 设置内搜索（直达设置项锚点）
    - 恢复设备默认值
  - General
    - Notifications
    - Sidebar
    - Confirmations
    - Display
  - Appearance
    - Colors & themes（主题选择、自定义主题编辑器、CSS 编辑、主题导入、VSCode/OpenVSX 主题导入）
    - Interface
    - Typography（字体族选择）
    - 面板动画预览
  - Chat
    - Composer
    - Follow-ups
    - Activity
    - Screen reader
  - Diffs
    - Diffs
    - Pull requests
  - Keybindings
    - 命令快捷键列表与编辑
    - 捕获新快捷键
    - when 条件编辑
    - 脚本命令绑定（script.*.run）
    - 配置冲突警告
  - Voice
    - Input（麦克风选择/测试/排序、听写快捷键）
    - Transcription（转写引擎、语言、翻译为英语、静音过滤、填充词删除）
    - Dictionary（自定义词典）
    - Cleanup（清理转写、指令、correction cue）
    - Models（模型目录、下载/卸载、流式转写、硬件）
    - 云端语音配置
  - Snap-shot
    - SnapShots（捕获快捷键录制、捕获配置、setup 引导）
  - Providers
    - Provider 实例列表与状态
    - 添加实例向导（含 ACP Registry 搜索）
    - 认证（认证终端、ChatGPT 账号选择、Codex 账号添加、Codex setup）
    - 模型管理（模型清单、自定义模型编辑）
    - 实例 accent color
    - 高级设置（CLI 命令行等）
    - ACP 会话管理
  - Threads
    - New projects 默认行为
    - Snooze 预设
    - Usage limits 源
    - Auto-settle（天数、保留含 PR 线程）
    - Text generation（线程标题指令）
  - Browser
    - Agent access
    - Browsing（自定义搜索 URL）
    - Recordings
    - 浏览器数据导入向导（本地浏览器 profile 导入）
  - Devices
    - 设备 host 编辑（本地/EAS/Simlock）
    - Device sources
    - Host 连接检查
  - Scheduled tasks
    - 任务列表与状态
    - 新建/编辑任务（名称、间隔、模型、分支、线程选择）
    - Webhook delivery（Headers、Query 展示）
  - Projects
    - 项目列表
    - 项目页（名称、图标/favicon、pin、archive、checkouts、danger 删除）
    - 项目脚本与动作（Project scripts）
    - 项目默认值
    - 分支命名
    - PR 路由
  - Source control
    - Server 环境源码控制设置
    - Source control providers（8 家 host）
    - Host 账号与 token（多账号切换）
    - App sign-in
    - Writing settings（提交/PR 文案）
    - Issue tracker（Linear）
  - Worktrees
    - Creation
    - Branches
  - Connections
    - This app（本地环境开关、存储说明）
    - Environments（已保存环境列表、云远端行、添加环境对话框、环境路由列表、环境图标选择、WSL）
    - Load balancing（自动负载均衡权重）
    - Linked environments（peer link 管理）【实验】
    - Tunnel usage
  - Access
    - Authorized clients（已授权客户端列表与吊销）
    - Connect device approval（设备审批开关与吊销）
    - 配对链接创建（访问级别与机器选择）
  - Secrets
    - Secret providers（1Password）
    - Secret 来源输入
  - Maintenance
    - Updates（检查更新、update track 切换）
    - Background activity
    - 存储清理（Storage cleanup、Worktree cleanup）
    - 进程信号操作
    - 诊断入口
  - Labs【实验】
    - Beta 功能开关
  - About
    - App（组织、版本）
    - Legal
    - 开源许可证（详情页）
  - Archived threads（归档线程搜索/恢复/删除）
  - Diagnostics（详情页：连接诊断、资源遥测）
  - 移动端 App 推广行（App Store/Play Store 链接）
  - 遥测导出（TelemetryExportSettings）

## 连接与账号（apps/web/src/components/cloud/、clerk/、auth/）

- 连接与账号
  - T3 Connect 云账号
    - 侧栏登录/头像
    - 账号页（T3 Connect/T3 Chat/移动客户端 user profile）
    - 移除 T3 Connect 环境对话框
  - 环境配对
    - /pair 配对页（自托管与 hosted 变体）
    - 配对 URL 选择器（访问级别、目标机器）
  - 设备审批（连接审批协调、吊销设备对话框）
  - 外部授权入口
    - /connect CLI OAuth 授权页
    - /approve-agent agent 审批页
    - /connect-agent agent 连接页
    - MCP 使用信息对话框（URL 与配对码复制）
  - Connect 引导
    - Connect onboarding 对话框
    - Relay 客户端安装对话框
    - 云环境连接列表
  - SSH
    - SSH 密码提示对话框
    - SSH host 保存
  - 欢迎与首次运行
    - /welcome 引导页（登录/安装 → provider 就绪检查 → 项目扫描与导入 → 手机 App 步骤）
    - FirstRunGate
  - 托管部署空状态入口

## 项目导入与首次引导（apps/web/src/components/AddProjectToMachineDialog.tsx、onboarding/）

- 项目导入与首次引导
  - 添加项目流（命令面板承载）
    - 选择目标环境
    - 本地路径浏览
    - 远程克隆（Git URL、forge 源选择、仓库确认）
    - 打开 WSL 文件夹
  - 新建项目流（目标环境与目录）
  - 项目扫描（首次引导中的项目发现）
  - Agent 会话导入（Claude/Codex/Pi 历史导入到线程）

## 分享与对外入口（apps/web/src/components/guest/、promptLinks/、mcp/）

- 分享与对外入口
  - 访客分享
    - 开启/关闭分享（分享链接复制）
    - 访客待审消息（查看与处理）
    - /guest 访客页（只读会话流、提议消息与附件、媒体查看、链接失效状态）
  - Prompt links
    - 复制 prompt link（含带 repo 与 model）
    - /new 链接落地页（预填新线程）
  - MCP Apps
    - 线程内 MCP App 帧（全屏）
    - 在另一个应用中使用（Use in another app）

## 语音输入（apps/web/src/speech/、chat/VoiceInput*.tsx）

- 语音输入
  - 听写入口（composer 麦克风按钮、dictation 快捷键、全局听写指示器）
  - 实时转写显示（VoiceInputPill）
  - 转写目标（本机模型/环境转写/云端转写）
  - 错误提示 pill
  - 首次设置引导（VoiceInputSetup）
  - 文本字段语音输入（useTextFieldSpeech）
  - 录音授权管理

## 更新与维护（apps/web/src/components/ServerUpdateAction.tsx、sidebar/SidebarUpdatePill.tsx）

- 更新与维护
  - Server 更新（检查/下载/重启更新、进度、拒绝原因提示）
  - 桌面壳更新（更新 toast、侧栏更新状态图标、release notes）
  - Update everything（侧栏更新胶囊批量更新）
  - Provider 更新提示（ProviderUpdatesAction）
  - 更新渠道切换（UpdateTrackSwitchDialog）
  - 诊断与维护入口（Maintenance/Diagnostics 设置页）

## 桌面壳专属功能（apps/desktop/src/、apps/web/src/components/desktop/）

- 桌面壳专属功能
  - 应用菜单（About、Check for Updates、Settings、关闭窗口、粘贴为文本、语音朗读菜单（macOS 朗读所选文本）、缩放与开发者工具、窗口管理）
  - SnapShot 截图捕获
    - 全局 Shift 快捷键（独立 worker 进程承载）
    - macOS 窗口捕获
    - Windows 区域捕获
    - Linux Wayland 捕获（Hyprland/Niri/KDE/Portal/GNOME 后端）
    - 捕获反馈与过渡动画
    - 捕获权限请求与设置窗口（macOS）
  - 桌面内嵌预览浏览器
    - 桌面浏览器会话（CDP 桥接）
    - 元素拾取窗口
    - Passkey 支持
    - 浏览器 profile 数据导入
    - Favicon 捕获
  - 退出保护（长按退出 QuitHoldOverlay）
  - SSH 远端环境（SSH 密码提示、远端 server 启动/端口转发）
  - WSL 后端（WSL 环境树、WSL 文件夹打开）
  - t3code:// 协议与深链（DesktopWebLinks）
  - 应用激活（`t3 app` 唤起）
  - 图片右键菜单（ContextMenuImage）
  - 无本地环境模式（localEnvironmentEnabled=false，仅连远端环境）

## 移动端（apps/mobile/src/，简表）

- 移动端
  - Home：线程列表（过滤菜单、swipe 操作与撤销、FAB 新建线程、空状态、连接状态标题）
  - 线程会话（composer、附件、模型控制、队列、后台工作、agents、检查点 review、评论、线程设置 sheet）
  - 线程子面板（文件树/文件、终端、浏览器预览、设备预览、MCP App 全屏、附件查看、diffs）
  - 线程检查器全屏（平板分栏下最大化进入的全屏模态）
  - 新任务流（项目/环境/分支选择、文件与附件、线程设置）
  - 添加项目流（来源选择、Repository 克隆、Destination、Local 路径、新建项目五屏）
  - Git（总览、commit、branches、确认、线程 PR）
  - Pull requests（列表、详情、文件、讨论、评论、reviewers、labels、编辑、过滤搜索、review、inline comment、guide stop）
  - Issues（列表、详情、编辑、labels、assignees、过滤搜索）
  - Usage、归档线程、分享、prompt links、triage、语音输入
  - 硬件键盘命令与移动端命令面板
  - 连接管理（Connections、ConnectionsNew、Connect onboarding）
  - 设置（环境、外观、项目分组、Projects 项目设置页（重命名 / pin / 归档 / 删除 / checkouts）、导航标签自定义、组织、语言、键盘、语音与模型、follow-up、定时任务及选择器、客户端存储、诊断、用量账号、通知、Labs、Provider 账号、源码控制、issue tracker、worktrees、threads、维护、关于、法律、开源许可证、auth、waitlist、归档）
  - 系统集成（Agent Activity widget、订阅用量 widget、推送通知、Live Activity/Live Update）

## t3 CLI 交互面（apps/server/src/cli/，简表）

- t3 CLI 交互面
  - 顶层命令：start、serve、app、pair、auth、environment、browser、project、thread、up、status、service、update、install、uninstall、theme、trace、doctor、policy、triage、connect、acp-mcp-bridge、acp-mcp-call
  - auth 子命令（pairing create/list/revoke、connect-device list/approve/revoke、session issue/list/revoke）
  - connect 子命令（login/link/status/publish/unlink/logout）
  - `t3 up` 交互式就绪向导（--connect/--lan 暴露面选择）
  - `t3 triage`（与应用内 triage 共享会话文件）
