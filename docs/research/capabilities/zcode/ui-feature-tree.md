# ZCode 前端功能目录

枚举 ZCode 用户在界面上能看到/能操作的功能，按功能模块分节组织成独立功能树。源码基线：ZCode 仓库 `fec9759`（2026-11-13，v3.18.2），与 [README](../README.md) 记录一致。层级约定：全文按 `##` 二级标题划分功能模块，每节一棵独立功能树——树根节点为模块名并尾注源码目录，其下用嵌套无序列表列子功能（树内 2-4 层）；仅收录用户可达的界面功能，机制细节见本目录各能力域文档；最完整的桌面工作台形态入主树，CLI/TUI 等其余形态见文末简表。

## 窗口与应用框架

- 窗口与应用框架（packages/ui/src/Root.tsx、App.tsx、app-shell/）
  - 窗口标签页
    - Workspace 页与设置页多开
    - 标签切换与关闭
  - 工作区顶栏（WorkspaceHeader.tsx）
    - 工作区路径与项目上下文展示
    - 最近活动时间
    - 在编辑器打开按钮组（多编辑器选择）
    - 侧面板开关
    - 终端开关
    - 帮助菜单
  - 侧栏收起浮层（DesktopTopOverlay.tsx）
    - 侧栏开关
    - 前进/后退导航
    - 新建任务按钮组（NewTaskButtonGroup.tsx）
    - 更新状态按钮
  - 窗口边框与控制（DesktopWindowFrame.tsx、DesktopWindowControls.tsx）
    - 最小化/最大化/关闭
    - Windows 标题栏菜单按钮
  - 托盘菜单（packages/desktop/src/main/desktopTray.ts）
    - 打开 ZCode/新建任务/打开工作区
    - 检查更新/关于/导出日志/退出
  - 应用菜单（packages/desktop/src/main/desktopApplicationMenu.ts）
    - macOS 菜单栏应用子菜单（关于/检查更新/服务/隐藏/退出）
    - 文件（新任务/打开工作区/关闭窗口）
    - 编辑（撤销/重做/剪切/复制/粘贴/全选）
    - 视图（全屏/放大/缩小/实际大小）
    - 窗口（最小化/缩放/前置全部）
    - 帮助（关于/检查更新/最新动态/清除所有数据（清空数据并重启）/切换开发者工具）
  - 命令中心（command-center/）
    - 命令、任务、文件聚合搜索
    - Quick Pick 命令分区列表（quickpick/）
    - 搜索历史（历史 chips 点击重填、scope 前缀、清除、展开/收起）
  - 全局查找
    - 任务搜索对话框（TaskSearchDialog.tsx）
    - 任务内查找
  - 显示快捷控制（WorkspaceSidebarFooter.tsx）
    - 深色/浅色主题切换
    - 界面语言切换
    - 界面缩放
  - 键盘快捷键体系（shortcuts/）
    - 快捷键绑定与命令标签提示

## 登录与新手引导

- 登录与新手引导（packages/ui/src/WelcomeScreen.tsx、login/、onboarding/）
  - 登录页
    - OAuth 浏览器授权登录（Z.ai/BigModel 区域标识）
    - 等待认证与登录链接复制
    - API Key 登录表单（LoginApiKeyForm.tsx）
    - 凭据存储恢复（备份并重建）
    - 用户协议/隐私政策入口
  - 账号操作
    - 登录/登出入口
    - 当前登录提供方提示
  - 新手引导向导（OnboardingDialog.tsx）
    - 职业选择网格（OccupationOnboarding.tsx）
    - 编程/办公模式选择
    - 既有会话扫描
    - Skills/MCP/Commands 导入
    - AGENTS 文件迁移
    - 会话迁移步骤
  - 空状态引导
    - 新任务空状态建议（v4/ConversationDraftEmptyState.tsx）

## 项目侧栏与任务列表

- 项目侧栏与任务列表（packages/ui/src/project-sidebar/、TaskList.tsx）
  - 分区框架（项目/任务分区头拖拽排序、折叠与展开状态记忆、一键折叠 / 展开）
  - 项目管理
    - 项目列表与拖拽排序
    - 项目创建（目录选择）
    - 项目编辑与移除确认
    - 项目文件夹信任确认
    - 项目信息悬浮卡
    - 项目新建任务菜单
  - Worktree 管理（项目节点菜单 Worktrees 项，本机项目）
    - Worktree 管理弹窗
      - 打开 Worktree 任务
      - 复制路径
      - 清理（Prune）
      - 在文件管理器显示
      - 在编辑器打开
  - 归档管理
    - 归档分组卡片
    - 归档任务恢复与删除
    - 删除全部归档任务
  - 远程项目区
    - 远程主机分区
    - 远程项目选择器
    - 连接进度展示
    - 离线远程项目行
  - 任务列表
    - 任务行（状态徽标、未读标记、运行计时）
    - 置顶/取消置顶
    - 任务重命名
    - 任务归档
    - 重启任务/重启 Agent 进程
    - 标记为未读
    - 任务右键菜单（TaskListItemContextMenu.tsx）
    - 任务分组视图（TaskGroupedView.tsx）
    - 定时任务/闲时任务/Worktree 任务标识
    - 工作流实例行与在跑计数
    - 任务悬停快捷操作（task-row-hover/）
  - 侧栏底部（WorkspaceSidebarFooter.tsx）
    - 最近 30 天用量摘要
    - 套餐剩余额度与升级/续期入口
    - 登录账号与登出
    - 奖励中心入口

## 会话窗格布局

- 会话窗格布局（packages/ui/src/v4/）
  - 分屏 Workbench
    - 窗格拆分与关闭（WorkbenchSplitDivider.tsx）
    - 会话在新窗格打开
    - 任务跨窗格拖拽
    - 布局记忆与重置为主窗格
  - 会话头部（ConversationHeader.tsx）
    - 会话标题与远程徽标
    - 会话重命名/删除
    - 关闭窗格（会话继续运行）
  - 文件分屏查看（OpenSplitButton.tsx）
    - 在分屏中打开文件/diff
    - 复制路径/外部打开/另存为
  - 完整视图
    - 侧面板全屏切换（side-pane-full-view/）

## Composer 输入区

- Composer 输入区（packages/ui/src/v4/ConversationComposer.tsx、v4/composer/、chat-input-toolbar/）
  - 输入框（LexicalChatInput.tsx、prompt-editor/）
    - 富文本编辑与图片粘贴
    - 草稿保存与跨任务转移
    - 编辑上一条消息（composer-edit-mode/）
    - 排队消息编辑
  - 附件
    - 文件/图片附件选择
    - 拖拽文件/目录引用
    - 剪贴板图片
  - 上下文引用
    - @ 文件/目录/插件/对话提及（mentions/）
    - 网页元素上下文附件
    - PPTX 元素引用
    - 会话选区引用
    - 代码批注上下文
  - 斜杠命令面板（SlashCommandPlugin.tsx）
    - 斜杠命令（/）
    - 技能选择（$）
    - 子代理选择
  - 模型与模式工具条（V4ComposerToolbar.tsx）
    - 模型选择菜单
    - 供应商选择菜单
    - 会话模式切换（默认/计划/接受编辑/完全访问确认）
    - 思考深度切换（档位循环与滑杆）
    - 思考强度展示
    - Context 用量表
    - 电脑操作入口
    - Highspeed 加速指示与倒计时
  - 草稿头部（managed-worktrees/、workspace-plugin-preview/）
    - 新任务 Worktree 开关与分支选择（WorktreeToggle/WorktreeBranchPicker）
    - 办公模式工作区插件目录预览（WorkspacePluginPreview，点击打开插件市场/选中生成插件提及）
  - 发送控制
    - 发送/停止
    - 后续消息排队（队列/引导模式）
    - 语音输入（voice-input/）
  - 空状态建议
    - 建议提示词（ConversationDraftSuggestedPrompts.tsx）
    - 建议插件流程
  - 后台工作入口（ConversationBackgroundWorks.tsx）
    - 运行中终端/智能体/工作流快捷打开

## 会话时间线与消息

- 会话时间线与消息（packages/ui/src/v4/ConversationTimeline.tsx、ToolCallBlocks/）
  - 时间线
    - 历史虚拟化渲染与流式尾轮
    - 加载更早消息
    - 轮次分组与轮导航器
    - 任务内查找与高亮定位
    - 时间线标记与系统行
  - 用户消息
    - 输入气泡与附件展示
    - 编辑/恢复
    - 复制
    - 排队中内容摘要
    - 定时任务发送标识
  - 助手消息
    - Markdown 正文渲染
      - Mermaid 图自动渲染与全屏图表预览（缩放/平移/捏合、导出菜单）
    - 思考过程展示（可关闭）
    - 消息操作（复制/赞/踩/重试）
    - 长消息展开/收起与完整消息加载
    - Markdown 选区批注（selection-comment/）
    - 选区快捷菜单（批注/加入任务/侧聊提问）
  - 会话分叉
    - 在当前目录分叉
    - 在新 worktree 中分叉（带未提交改动）
    - 分叉来源追溯标识
  - 工具调用卡片（ToolCallBlocks/）
    - 文件编辑内联 diff 卡
    - 命令执行与输出卡
    - 文件读取/搜索/网页抓取卡
    - 子代理调用卡
    - Todo 待办卡
    - 提问卡（ask-question）
    - MCP 工具卡
    - 电脑操作截图卡
    - 工作流族工具卡（创建/查询/恢复/填洞）
    - 节点 REPL 图片栅格卡
    - 原始 JSON 兜底卡
    - 工具调用加载更多/快照全量加载
  - Hook 执行摘要（ConversationHookDetailsAction.tsx）
  - gen-ui 生成界面卡（gen-ui/）
    - 可视化卡展开/收起
    - Tweak 调整面板
    - 复制为图片
  - 助手预览卡（AssistantPreviewCards.tsx）
    - PPTX 生成物自动打开预览
  - 插件安装确认卡（PluginInstallCard.tsx）
  - 工作流结果卡（ConversationWorkflowCompletion.tsx、WorkflowNotificationToolRow.tsx）
  - Bot 群回复标识（BotGroupDeliveryAction.tsx、ChannelMentionContent.tsx）
  - Highspeed 输出标记与节省时长（highspeed/）

## 会话状态与变更管理

- 会话状态与变更管理（packages/ui/src/v4/ConversationStatusPanel.tsx）
  - 状态面板
    - 计划与待办分区
    - 目标横幅（ConversationGoalBanner.tsx）
    - 后台工作列表（打开/取消）
    - 工作流运行状态区
    - 终端与子代理状态区
    - 文件变更入口
  - 文件变更摘要（ConversationFileSummaryPanel.tsx）
    - 每轮文件改动列表
    - 单文件撤销
    - 变更文件预览打开
  - 文件回退（ConversationFileRewindDialog.tsx）
    - 对话 + 文件重置
    - 仅重置对话
    - 回退冲突确认
  - 消息队列面板（ConversationQueuePanel.tsx）
    - 排队消息列表
    - 队列消息应用设置
  - 引导待执行清单（ConversationPendingGuideList.tsx）
  - 横幅与恢复入口
    - 套餐配额横幅（ConversationQuotaBanner.tsx）
    - 额度重置提醒（components/coding-plan-quota-reset/）
    - Agent 进程退出横幅（AgentRuntimeExitBanner.tsx）
    - 运行时重连
    - 待恢复命令横幅（PendingCommandRecoveryBanner.tsx）
    - Workspace Hook 待审横幅（WorkspaceHookPendingBanner.tsx）
    - 链路错误横幅（ChatErrorBanner.tsx，traceId 排查与 Coding Plan 入口）

## 交互审批与提问

- 交互审批与提问（packages/ui/src/v4/V4InteractionDialogs.tsx、PermissionDialog.tsx）
  - 权限审批对话框
    - 工具执行审批（命令/文件/网络）
    - 请求来源标识（InteractionRequestOriginBadge.tsx）
    - 批准/拒绝
  - 用户提问对话框（V4UserInputDialog.tsx）
    - 选项回答
    - 自由文本回答
    - 稍后回答（定时自动继续）
  - Elicitation 表单对话框（ElicitationDialog.tsx）
  - 计划审批
  - 插件安装审批
  - Workspace Hook 审查
  - 权限模式确认
    - 完全访问风险确认对话框
  - 浏览器与电脑操作权限
    - 站点权限提示（browser-use/EmbeddedBrowserPermissionPrompts.tsx）
    - 电脑操作权限确认（cua-permission/）

## 会话分享

- 会话分享（packages/ui/src/conversation-share-interaction/）
  - 创建分享
    - 分享菜单与会话选择（ConversationShareMenu.tsx）
    - 可见性选择（仅自己/凭链接/可导入）
    - 有效期选择（ConversationShareExpiryPicker.tsx）
    - 分享范围选择面板（ConversationShareSelectionPanel.tsx）
  - 分享流程状态
    - 预检状态展示
    - 确认/成功 dock（ConversationShareConfirmationDock.tsx）
  - 分享落地页
    - 只读时间线（ConversationShareReadonlyTimeline.tsx）
    - 导入到本地会话
  - 分享管理（设置页分区）
    - 分享列表与到期状态
    - 停止/恢复/删除分享
    - 复制链接/打开分享页/跳转对话

## 工作台侧面板

- 工作台侧面板（packages/ui/src/app-shell/、lib/workspaceSidePane.ts）
  - 侧面板框架
    - 多标签侧面板与标签搜索
    - 面板宽度调节
    - 全屏完整视图切换
    - 标签右键菜单（关闭/关闭其他标签/关闭所有标签）
    - 恢复已关闭标签
  - 文件管理器（workspace-file-tree/）
    - 文件树目录导航与刷新
    - 文件名搜索过滤
    - Git 状态着色
    - 文件右键菜单（打开方式/另存为，file-menu/）
    - 文件拖拽引用到会话
  - 代码查看器
    - 代码高亮预览
    - 助手代码批注卡（AssistantCodeCommentCards.tsx）
  - 终端面板（Terminal.tsx、terminal/）
    - 多标签终端会话
    - 终端会话创建/关闭
    - 终端内链接识别
    - 侧边全高终端 tab（SidePaneTerminalPane.tsx）
  - 嵌入式浏览器（browser-use/、EmbeddedBrowserPaneParts.tsx）
    - 多标签浏览（地址栏/前进/后退/刷新）
    - 页面导出 PNG/PDF
    - 页面元素拾取
    - 响应式视口与缩放
    - 设计模式编辑（BrowserDesignToolbar.tsx）
    - 站点权限管理页
    - 最近访问
  - Browser-Use 智能体视图（BrowserUseSidePaneContent.tsx）
    - 人机双视图切换
    - Agent 操作进行指示
  - 白板（WhiteboardPane.tsx）
    - 画笔/橡皮/颜色选择
    - 撤销/重做/清空
    - 插入图片
    - 发送到会话
  - 模型调用轨迹（ModelTrajectoryPane.tsx）
    - 调用时间线与搜索
    - 展开详情与工具载荷
    - 错误块展示
  - 子代理面板
    - 子代理目录（SubagentDirectorySidePane.tsx）
    - 子代理会话记录（SubagentSessionSidePane.tsx）
    - 会话内子代理下钻（SubagentDrilldown.tsx）
  - 工作流运行面板（WorkflowRunSidePane.tsx）
    - 阶段列表与状态药丸
    - 参与者名单
    - 产物区
    - 运行追溯信息
    - 运行中提问行
    - 工作流工作区卡片（WorkflowWorkspaceSidePane.tsx）
  - 计划详情面板（PlanDetailSidePane.tsx）
  - 选区侧聊（SelectionSideChatPane.tsx）
    - 按会话多开编号侧聊
  - 后台 Bash 输出（BackgroundBashOutputSidePane.tsx）
  - 插件 UI 面板（plugin-ui/PluginUiSidePane.tsx）
    - 插件启动项（PluginUiLauncherItems.tsx）
    - 插件追问对话框
  - 扩展视图与扩展日志（extension-slots/）
  - 插件市场面板（plugin-ui/sidePane/）

## Git 面板

- Git 面板（packages/ui/src/GitPane.tsx、GitActionMenu.tsx、GitBranchSwitcher.tsx、git-graph/）
  - 变更列表
    - 变更来源切换
    - 文件变更查找
    - 暂存/取消暂存/丢弃
    - 变更文件卡片（GitPaneChangeCard.tsx）
  - Diff 查看
    - 差异查看器（components/ui/diff-viewer）
    - 变更摘要面板（MessageChangeSummaryPanel.tsx）
  - 提交与推送（git-action-menu/）
    - 提交对话框（AI 生成提交消息）
    - 提交并推送
    - 推送对话框（领先/落后状态）
  - 分支切换器
    - 分支搜索与切换
  - 提交图（git-graph/）
  - 工作区 Git 摘要
    - 顶栏脏文件计数与自动刷新

## 自动化与工作流

- 自动化与工作流（packages/ui/src/settings/AutomationsSection.tsx、settings/saved-workflows/）
  - 自动化主视图（workspace 主视图）
    - 自动化/工作流页签切换
    - 定时任务列表与状态筛选
    - 新建定时任务（手动/模板/去会话中创建）
    - 任务编辑（执行时间/指令/运行方式）
    - 立即运行/暂停/重启/删除
    - 运行历史页签
  - 闲时任务
    - 闲时任务创建与编辑（OffPeakEditView.tsx）
    - 闲时任务列表（OffPeakTaskList.tsx）
    - 新任务闲时入口（v4/OffPeakNewTaskEntry.tsx）
  - 已保存工作流（settings/saved-workflows/）
    - 工作流卡片与详情页
    - 参数表单与启动对话框（SavedWorkflowLaunchDialog.tsx）
    - 运行历史面板
    - 移动/提升为全局工作流
  - 会话内工作流运行
    - 工作流草稿加入（workflowDraftJoin.ts）
    - 运行时间线卡（components/workflow-timeline/）
    - 运行设置弹层（WorkflowRunSettingsPopover）
    - 产物 chips
    - 保存为工作流（project-workflow/WorkflowRunSaveControls.tsx）
    - 运行重试门控（workflowResumeGate.ts）

## Bot 与消息渠道

- Bot 与消息渠道（packages/ui/src/BotsDialog/）
  - Bot 管理对话框（BotsDialog.tsx）
    - Bot 概要卡
    - Provider 设置卡
    - 工作区访问卡
    - 已绑定群聊卡
      - 群启用开关
      - 话题详情与上下文摘要
      - 在飞书/Lark 打开话题
    - 私信回复重发
  - 群同步状态标识
    - 群回复同步/暂停/失败状态
  - 渠道会话展示
    - Bot 话题准备消息
    - 群成员共享工作区提示

## 远程工作区与多端

- 远程工作区与多端（packages/ui/src/remote-connection/、web-remote-control/）
  - 远程连接管理
    - 连接地址选择与历史输入
    - SSH 连接向导（SSHDialog.tsx、RemoteConnectionWizardChrome.tsx）
    - 密码输入与连接中状态
    - 连接配置编辑（EditConnectionProfileDialog.tsx）
    - 连接标签
    - 连接日志查看
  - 远程工作区恢复（remote/）
    - 源服务器边界提示
    - 断线工作区重连
  - 手机远控（web-remote-control/）
    - 远控配对对话框（WebRemoteControlDialog.tsx）
    - 手机端会话视图（WebRemoteControlMobileShell.tsx）
    - 远控主题菜单
    - 设备信息头
  - 手机推送通知
  - 移动端组件（components/mobile-ui/）
    - 底部抽屉

## 模型、套餐与权益

- 模型、套餐与权益（packages/ui/src/chat-input-toolbar/、highspeed/、rewards/）
  - 模型选择（chat-input-toolbar/ComposerModelMenu.tsx）
    - 模型搜索与列表
    - 管理模型入口
    - 模型切换确认与上下文压缩守卫
    - 运行中模型锁定提示
  - 套餐状态
    - 编程套餐用量面板（CodingPlanUsageRemainingPanel.tsx）
    - MCP 用量表（ChatCodingPlanMcpUsageMeter.tsx）
    - 套餐升级对话框（CodingPlanUpgradeDialog.tsx）
    - 套餐购买嵌入页（CodingPlanEmbeddedWebviewDialog.tsx）
    - 额度重置提醒与操作（components/coding-plan-quota-reset/）
    - Start Plan 余额与状态卡（settings/model-provider-section/）
  - Highspeed 加速（highspeed/）
    - 加速中指示与到期倒计时
    - 加速分享卡（HighspeedShareNoticeCard.tsx）
  - 奖励中心（rewards/RewardsWebview.tsx）
    - 邀请好友入口
  - 账号与权益
    - 套餐领取恢复（components/manual-claim-plan/）

## 插件与扩展生态

- 插件与扩展生态（packages/ui/src/plugin-ui/、extension-slots/、settings/PluginsSection.tsx）
  - 插件市场
    - 市场浏览与分区筛选
    - 推荐插件列表
    - 插件安装/卸载/启用
    - 已安装插件管理
    - 市场源管理（AddMarketplaceSourceDialog.tsx）
  - 插件运行界面
    - 插件 UI 侧面板（plugin-ui/PluginUiSidePane.tsx）
    - 插件工具卡（PluginUiToolCallBlock.tsx）
    - 插件引用图标
  - 扩展
    - 扩展视图面板
    - 扩展日志面板
    - 重新加载扩展命令
    - Composer 工具条状态插槽位（composer.status）
    - 侧栏主导航插槽位（nav.primary）
    - 文件查看器插槽位（file.viewer，按扩展名路由到扩展视图）
    - @ 提及候选插槽位（composer.mention）
  - 外部代理导入（ExternalAgentImportDialog.tsx）

## 媒体与文档预览

- 媒体与文档预览（packages/ui/src/PreviewPane.tsx、image-preview-editor/、presentation/）
  - 预览面板
    - 代码预览（Shiki 高亮）
    - Markdown/SVG 双模式预览
    - 图片预览
    - 音视频播放
    - PDF 预览
    - PPTX 预览
    - Office 文档预览（docx/xlsx/doc）
    - Diff 预览
    - Patch 兜底内容
  - 图片标注编辑（image-preview-editor/）
    - 标注绘制工具
    - 编辑工具栏
    - 结果发送到输入框
  - 已发送媒体预览
    - 有序相册浏览
    - 视频首帧与播放
  - 演示文稿控制（presentation/）
    - 放映控制
    - 文本选择
    - PDF 打印导出

## 设置

- 设置（packages/ui/src/SettingsPage.tsx、settings/）
  - 设置框架
    - 分区导航与分组（基础设置/Agent 能力/数据与统计）
    - 设置搜索（settings-search/）
    - 面包屑导航（SettingsHeaderBreadcrumb.tsx）
    - 设置页为窗口标签页
  - 常规
    - 界面语言
    - 界面模式（编程/办公）
    - 集成终端 Shell 与终端字体
    - 工具搜索模式（自动/本地/关闭）【实验】
    - 增强 Find/Grep
    - HTTP 代理/代理例外/自定义证书
    - Chrome 硬件加速
    - 预览版更新接收/自动下载安装更新
    - 任务通知与通知声音/手机推送
    - 关闭窗口时隐藏到托盘
    - 保持电脑运行
    - 显示思考过程/显示待办
    - 交互行为（队列/引导）
    - 插件自动推荐
    - 主动任务推荐（仅办公模式）
    - 提问自动继续
    - 动态工作流模式（关闭/按需/常开，服务端提供可选模式时显示）
    - 完整保留模型 I/O
    - 性能模式
    - 自动归档旧会话与保留时长
    - 数据存储路径迁移
  - 外观
    - 主题（浅色/深色/跟随系统）
    - 界面字号与字体平滑
    - 代码主题/字号/显示方式
  - 模型 Provider（ModelProviderSection.tsx）
    - Provider 列表与连接状态
    - Provider 模板与 API 格式选择
    - API Key 配置
    - 模型编辑器（元数据/推理等级/模态）
    - 模型排序
    - OAuth 授权操作
  - 个性化
    - 自定义指令编辑器
  - 记忆
    - 工作区记忆开关
    - 记忆查看器（按工作区/文件/搜索）
  - 子代理
    - 子代理列表与配置
    - 推理展示字段
  - 插件（PluginsSection.tsx）
    - 插件/MCP/技能/命令页签
  - MCP（McpSettingsSection.tsx）
    - MCP 服务器列表与表单
    - 连接失败诊断
  - 技能（SkillsSection.tsx）
    - 技能列表与启用
  - 命令（CommandsSection.tsx）
    - 命令卡片与表单
  - Hooks（HooksSection.tsx）
    - Hook 列表与表单
    - Hook 信任审查
  - 浏览器（BrowserSettingsSection.tsx）
    - 内置浏览器设置
    - 站点权限
    - 导入 Chrome 登录状态（Windows 隐藏）
    - 文件树 HTML 打开方式
    - 证书策略（允许不安全证书）
    - 清除内置浏览器缓存 / 清除全部浏览器数据（含确认对话框）
  - 电脑操作（ComputerUseSection.tsx，桌面端）
    - CUA 权限与可用性
  - 快捷键（ShortcutSettingsSection.tsx）
    - 快捷键搜索与录制
    - 冲突提示与恢复默认
  - 远程设备（SourceServerManagementPanel.tsx，桌面端）
    - 源服务器管理
    - 设备列表
    - 迁移报告与更新活动
  - 设置同步（data-sync/）
  - 用量统计（UsageStatsSection.tsx）
    - 应用用量看板（趋势图/饼图/热力图）
    - Coding Plan 用量图表
  - 项目管理（ProjectManagement.tsx）
  - 归档管理（ArchiveManagement.tsx）
  - 分享管理（SettingsShareManagement.tsx）

## 帮助、反馈与更新

- 帮助、反馈与更新（packages/ui/src/feedback/、UpdateStatusDialog.tsx、WorkspaceHelpMenuButton.tsx）
  - 帮助菜单
    - 产品文档
    - 问题报告（含漏洞报告入口）
    - 功能请求
    - 社区入口
    - 检查更新/重启更新
    - 导出日志
    - 复制设备标识 MID
    - 关于
  - 反馈中心（feedback/）
    - 问题提交表单与截图选取（FeedbackSubmitForm.tsx、FeedbackScreenshotPicker.tsx）
    - 功能请求对话框（FeatureRequestDialog.tsx）
    - 工单列表与详情（TicketsView.tsx、TicketDetail.tsx）
    - 工单补充说明
    - 处理进度视图（FeedbackProcessView.tsx）
    - 联系方式偏好
    - 后台上传指示
  - 更新（UpdateStatusDialog.tsx）
    - 检查更新
    - 下载进度提示
    - 更新说明浮层（UpdateReleaseNotesTooltip.tsx）
    - 强制升级提示窗口（阻塞式独立窗口：仅可立即更新或退出）
    - 重启安装
  - 资源管理器（resource-manager/ResourceManagerApp.tsx）
    - 进程占用（基础服务/任务/插件分组）
    - 网络状态分区（NetworkSection.tsx）
    - 存储占用与清理（分类清理确认对话框、重新计算）
  - 营销触达（components/marketing-touch/）
    - 活动横幅
    - 活动对话框
  - 云端公告对话框（components/cloud-content-dialog/）

## 其他客户端形态

除桌面工作台主树外，其余客户端形态的主要界面/交互简表：

| 形态                | 源码位置                                          | 主要界面/交互                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI 交互式 TUI      | `apps/zcode-cli/packages/tui/src/`                | 输入窗格（输入历史、键盘建议、文件提及面板、排队输入）；会话记录流（Markdown/Shiki 高亮、diff 视图、工具卡）；侧栏（会话列表、MCP 状态、修改文件、子代理）；权限/提问/审批面板；模式/模型/思考深度建议面板；工作流卡与事件镜像；子代理侧栏与只读记录；主题（defaults/legacy/terminal） |
| CLI 非交互/headless | `apps/zcode-cli/packages/cli/`                    | 命令行运行 Agent 会话与工具流水线，无图形界面                                                                                                                                                                                                                                          |
| Web 客户端          | `packages/web/src/`                               | 复用桌面同一 `Root` 单页应用直连 ws relay；登录页与 OAuth 回调页（`src/auth/`）；手机远控扫码/设备列表/连接中/失败/切换账号页（`src/web-remote-control/`）；会话分享落地页只读时间线（`packages/ui` 子路径导出 `conversation-share-readonly`）                                         |
| 分享 Web 应用       | `packages/web-share/src/`                         | 会话分享落地页与 OAuth 回调页；分享管理页（分享列表与撤销/恢复/删除分享，复用 `packages/web/src/share-manage/`）                                                                                                                                                                       |
| 手机远控壳          | `packages/ui/src/WebRemoteControlMobileShell.tsx` | 手机端会话操作视图、主题菜单、底部抽屉                                                                                                                                                                                                                                                 |
