# Kettu 前端功能目录

Kettu 桌面端（Electron renderer）用户可见功能的模块化清单：按功能模块分节，每节一棵独立功能树，只列用户在界面上能看到或能操作的名词性功能，机制细节见本目录其余 10 篇能力文档。基线：commit `f5fc36b`，2026-11-19，源码仓库 `D:\GitHub\Kettu`。树的层级约定：`##` 二级标题为一个模块，节内树根即模块名（尾注源码目录），向下 2-4 层为子功能与子子功能；子功能来源不明显时才注路径；【实验】表示可在用户设置中开启的开发/实验入口。文末附 daemon CLI 交互命令面简表。

## 窗口框架与全局入口

- 窗口框架与全局入口（src/renderer/src/features/shell/、src/renderer/src/app/）
  - 标题栏角部控制
    - 侧栏折叠切换
    - 后退 / 前进
    - 导航历史对话框
    - 调试模式标记【实验】
  - 窗口顶部横幅（HostBanner）
    - agent host 断连提示与重连按钮
    - 复现步骤录制提示（RecordingPill）
  - 启动过渡画面（LaunchCover）
  - 搜索与命令面板（SearchDialog，Mod+K，src/renderer/src/features/search/）
    - 会话与对话内容搜索
    - artifact、routine、项目搜索
    - 设置分区搜索
    - 全局动作（新建会话、打开项目、打开 Usage/Artifacts/Routines/Marketplace/Settings、快捷键总览、切换侧栏、Star Kettu）
  - 会话切换快捷键（Mod+Shift+[ / ]，上一个 / 下一个会话）
  - 聚焦输入框（Mod+L）
  - 快捷键总览对话框（Mod+/）
    - 通用 / 会话 / 终端 / Composer 分组
    - 快捷键搜索
  - 应用菜单命令（桌面端菜单栏送达）
    - 打开项目、新建会话、设置（跳转指定分区）
    - 切换侧栏、后退 / 前进、导航历史
    - 关闭（页面 → 会话 → 窗口）
    - 退出二次确认提示（首次 Cmd+Q 倒计时）
    - 问题报告入口（带时间跨度）
    - 检查更新（跳转设置 › 关于并立即检查）
  - 窗口缩放（Mod+= / Mod+- / Mod+0，Windows/Linux）
  - 窄窗口形态
    - 侧栏变抽屉
    - 手机宽度面板菜单
  - 主机离线占位（HostAway / WindowHostAway）
    - 重试连接入口

## 侧栏

- 侧栏（src/renderer/src/features/sidebar/、src/renderer/src/features/account/）
  - 主导航菜单
    - 新建会话
    - Overview（待处理计数）
    - Artifacts
    - Routines（最强信号标记）
    - Marketplace
    - Usage（今日 tokens / 费用 / 限额尾注）
  - 账户区
    - 账户行与头像
    - 账户菜单（登录 / 取消登录 / 登出、主题、设置、主机列表、添加主机、快捷键、What's new、文档、编辑资料）
    - 计划限额卡
    - 主机切换栏（全部主机 / 单主机过滤）
  - 项目区
    - 添加项目（其他主机分组时弹该主机的文件夹浏览对话框：仅列文件夹、标记 Git 仓库、路径补全）
    - 置顶项目
    - 项目菜单（新建会话、导入会话、在终端打开、在文件管理器显示、worktree 设置、查看归档、移除项目）
  - 会话列表
    - 会话行（运行点、等待标记、项目归属）
    - 子会话缩进树
    - 任务行
    - PR 徽标与会话 PR 列表
    - prompt cache 状态环
    - subagent 徽标
    - 会话行菜单（停止、重试、打开、置顶、已读 / 未读、重命名、fork、新子会话、在分屏打开、查看 PR、在编辑器打开、在文件夹显示、打开终端、复制 resume 命令、复制会话 id、在父会话显示、移除 worktree、归档、删除）
    - 多选批量菜单（停止、已读 / 未读、置顶 / 取消置顶、归档、删除）
    - 删除确认对话框（运行中工作清单）
  - 归档确认对话框
  - 导入会话对话框
  - 侧栏通知卡片区
    - 应用与 agent 更新卡片
    - 登录提示卡
    - 不安全连接提示卡
    - GitHub Star 卡片（src/renderer/src/features/github-star/）
  - 窄窗口抽屉与悬停展开（peek）

## 分屏多窗格

- 分屏多窗格（src/renderer/src/features/split/）
  - 分屏布局树（最多 9 窗格）
  - 窗格焦点切换（Mod+1…Mod+9）
  - 会话拖拽入窗格（拖放提示）
  - 会话标题拖出新建窗格
  - 关闭窗格
  - 布局折叠与记忆

## 新建会话

- 新建会话（src/renderer/src/features/session/，new-session 部分）
  - 问候语（时段问候、首次 / 回归文案）
  - 草稿输入框（发送即创建会话）
  - 主机选择菜单
  - 项目选择菜单（含 No project）
  - Agent 选择器
  - 权限模式选择
  - 模型菜单（模型、思考力度、开关项）
  - Worktree 菜单（新建 worktree / 基分支选择）
  - Workflow 菜单（选 workflow 以任务启动）
  - 分支标签
  - 启动前置提示
    - 选项降级通知（StartNotices）
    - Agent 不可用原因行（缺 Node / 待更新）
    - Agent 安装引导（AgentGuide）
  - Pick up 列表（最近会话，按设置可切换为最近 artifacts）
  - 最近 artifacts 列表
  - 附件拖放覆盖层
  - 子会话入口（父会话下新建）

## 会话线程

- 会话线程（src/renderer/src/features/session/）
  - 会话顶部栏
    - 面包屑（routine 名、父会话、任务步骤）
    - 会话标题（点击重命名）
    - 会话更多菜单（侧栏行菜单子集 + 删除对话框）
    - worktree 徽标
    - PR 徽标
    - Plan 徽标（agent 计划与进度）
    - 协作者查看指示（ViewersChip）
    - 面板按钮组（Board、Side chat、Computer、终端、浏览器、设备、Requests、Files）
    - 侧面板开关按钮
  - 消息列表
    - 用户消息（发送标记、回复引用、排队消息）
    - 助手回复（markdown 渲染）
    - 思考条目
    - 工具调用卡片（耗时、折叠组、产出缩略图）
    - Subagent 卡片（进度、打开子会话页）
    - 会话开始 / 系统通知条目
    - 上下文压缩条目
    - 回合结束标记
    - Git 事件条目
    - Artifact 条目
    - 失败回合条目
    - 会话来源标记（routine、任务步骤）
  - Markdown 渲染（src/renderer/src/features/session/markdown/）
    - 代码块（高亮、复制、在终端运行并内联回显输出）
    - diff 块与增删统计
    - 表格 / 数学公式 / mermaid / SVG
    - GitHub alerts 与 issue/PR 引用链接
    - Codex 引用
    - 本地图片与本地链接
    - 链接打开确认（可记住站点）
    - 链接右键菜单（在系统浏览器 / 会话中打开（Enter、Mod+Enter）、复制链接、复制 Markdown 链接、复制 GitHub 引用）
    - 文件下载
    - emoji shortcode
  - 媒体（src/renderer/src/features/session/media/）
    - 图片 / 视频 / 音频卡片与网格
    - 媒体查看器（缩放、播放、多图切换、另存 / 复制 / 在文件管理器显示 / 外部打开）
  - 消息操作
    - 复制、按回复 fork、引用回复
    - 选择片段回复（reply-selection）
  - 消息队列堆栈（QueueStack：排队消息排序与移除）
  - @ 文件提及行号
  - 会话内查找（Mod+F）
  - 消息大纲栏（outline rail：按消息跳转）
  - 跳到最新按钮
  - 线程宽度调节把手
  - 子会话控制栏（SubagentBar）
  - 回合状态点与阶段提示
  - 会话状态占位
    - 启动中骨架
    - 加载骨架与失败重试
    - 空会话提示语
    - agent 登录提示卡（SignIn）
    - agent 已移除 / 已停用警告
    - 账户迁移警告
    - 归档会话只读输入位
    - worktree 丢失占位
  - 文件拖放附件覆盖层

## Composer 输入区

- Composer 输入区（src/renderer/src/features/session/composer/）
  - 富文本输入框（自动高度、高度拖拽、粘贴图片、粘贴文件管理器复制的文件列表）
  - 添加菜单（+）
    - 添加文件（Mod+U）
    - 添加文件夹
    - 会话截图
    - @ 提及文件
    - / 命令列表
    - 侧边提问（Mod+J，/btw）
  - 附件托盘（缩略图、文本附件对话框）
  - @ 文件提及弹出层
  - / 斜杠命令（会话命令列表）
  - 权限模式选择（Shift+Tab 循环）
  - 模型菜单（模型、思考力度、布尔开关、计划限额、CLI 版本来源、切换 agent 入口）
  - Agent 切换
    - 待切换提示条（SwitchStrip：摘要压缩开关）
    - 切换确认对话框（运行中工作清点）
  - 发送 / 停止 / 队列按钮
    - 发送键约定（Enter 或 Mod+Enter）
    - 运行中排队与 steer（插入进行中回合）
  - 输入历史（上下键切换）
  - 草稿保存（按会话记忆）
  - 附件阻断原因提示
  - 上下文托盘
    - 主机 / 项目 / 分支链（SessionPlace、BranchTrayLink）
    - 生成速度指示
    - prompt cache 按钮
    - 上下文用量按钮（已用 tokens、上下文窗口、限额环）
  - prompt cache 过期通知（CacheNotice）
  - 额度用尽提示条（可切换模型）
  - 终端占用提示条（HeldStrip）
  - artifact 选中 chip（随消息发给 agent）
  - 状态占位符（启动中 / 等待审批 / 限额重置 / 被拒 / 运行中）

## 审批卡片与 SurfaceControls 接管

- 审批卡片与 SurfaceControls 接管（src/renderer/src/features/session/entries/、src/renderer/src/components/control/）
  - 审批等待卡片
    - 权限审批卡（diff 预览、Deny / Allow once / Always allow、变更文件清单）
    - 计划审批卡（plan diff、批准后进入构建模式）
    - 问题卡（逐个回答、选项按钮、一次性提交）
    - 选择题卡（elicitation）
    - 文件 / 文件夹访问卡（access-card）
    - 变更文件卡（changes-card：回合改动与统计、打开 diff、发起 PR）
    - 浏览器新站点请求卡（允许一次 / 总是 / 拒绝）
    - 设备访问请求卡
    - Computer 应用访问请求卡与设置请求卡
    - Surface 操作询问卡（control-ask：Done / Skip）
    - Marketplace 发布确认卡
    - 记忆写入条目（memory-entry）
    - 项目 hooks / MCP 条目（project-hooks、project-mcp）
    - agent 起草的问题报告条目（problem-report）
  - 键盘审批
    - 数字键 1-9 选选项
    - Enter 允许 / Mod+Enter 确认
    - Esc 拒绝（回合继续）
  - SurfaceControls 接管
    - Surface 标签组（Browser / Device / Terminal / Computer 的 Take over 与 Hand back）
    - Surface 状态灯（agent 操作动效）
    - agent 指针可视化（ControlPointer）
    - 用户持有气泡（HeldBubble）
    - 页面接管覆盖层（control-overlay：agent 驱动网页时的透明交互层）
  - 屏幕接管浮窗（src/renderer/src/features/computer-overlay/）
    - 浮动标签（Take over / Stop / Hand back、停止快捷键提示）

## Board 与 Side chat

- Board 与 Side chat（src/renderer/src/features/board/、src/renderer/src/features/side-chat/）
  - Board（会话右侧栏）
    - Now 卡片（等待用户的任务优先、subagent 列表、后台命令）
    - Earlier 汇总（按类型计数的已结束行）
    - Artifacts 列表（会话产物行）
    - 活动计数与未读圆点
    - 停止后台任务
  - Side chat（会话侧问栏）
    - 侧问输入（不进主队列，/btw）
    - 回答 agent 选择
    - 引用会话选段提问
    - 复制 / 删除条目
    - 新回答提示圆点

## Requests 面板

- Requests 面板（src/renderer/src/features/requests/）
  - 模型请求列表（按回合一行、回合汇总计数）
  - 请求行（输入 / 输出 / 缓存 tokens、耗时、模型名）
  - 请求详情（就地展开：参数、分组记录、发送与接收内容、原始记录、逐条复制）
  - 加载骨架与错误重试

## 终端面板

- 终端面板（src/renderer/src/features/terminal/）
  - 终端标签页（新建、重命名、关闭、拖拽排序）
  - 终端左右分栏
  - xterm 终端视图（本地字体）
  - 会话终端归属提示（agent 占用时）
  - 终端上下文菜单（含 Ask：以选中文本向 agent 提问）
  - 选中文本 Ask 按钮（点击或 Mod+L 提问）
  - 进程退出 / 停止提示条与重启按钮
  - 终端面板头（新建 / 分栏 / 关闭）

## 文件面板

- 文件面板（src/renderer/src/features/files/）
  - Changes / All files 切换
  - 文件树
    - 新建文件 / 新建文件夹
    - 重命名
    - 折叠全部
    - 名称过滤搜索
    - 在终端打开（文件夹）
    - @ 提及此文件
    - 剪切（Mod+X，粘贴到 Composer 即为附件）
    - 复制 / 粘贴（Mod+C / Mod+V）
    - 复制路径 / 复制相对路径（Alt+Mod+C / Shift+Alt+Mod+C）
  - 文件标签页（预览标签、关闭、未保存圆点）
  - 文件预览（代码高亮、类型图标）
  - 代码编辑器（查找替换）
  - diff 预览（hunk 头、上一处 / 下一处导航）
  - 变更徽标与行数统计
  - 在编辑器中打开（可选应用）
  - 在文件管理器中显示
  - 未保存 / 删除确认提示
  - 线程内文件链接跳转（file-link）

## 浏览器面板

- 浏览器面板（src/renderer/src/features/browser/）
  - 页面标签页（新建、选择、关闭、数量菜单）
  - 地址栏（输入 URL）
  - 后退 / 前进 / 刷新 / 停止
  - 新站点请求栏（OriginBar：agent 首次打开站点时放行 / 拒绝）
  - 登录带入提示（复用其他浏览器登录态）
  - 在系统浏览器打开当前页
  - 接管 / 交还（Take over / Hand back）
  - 登录管理对话框（Sign-ins，src/renderer/src/features/browser/sign-ins-dialog.tsx）
    - 来源浏览器与配置选择
    - 可带入站点列表
    - 已带入站点管理与退出登录

## 设备面板

- 设备面板（src/renderer/src/features/devices/）
  - 设备选择器（iOS 模拟器、Android 模拟器、真机）
  - 设备画面镜像（触控、滚动、键盘、文本输入）
  - 设备外框与硬件按钮（Home、Lock、音量、Back、Recents、旋转）
  - 设备工具栏
    - 截屏 / 录屏（保存到 Downloads）
    - 旋转 / 明暗切换
    - 音量 / 电源 / 锁定
    - 断开 / 刷新 / 启动
  - 设备初始化引导（device-setup）
  - 接管 / 交还（Take over / Hand back）
  - 设备访问请求入口（agent 请求时审批）

## Computer use

- Computer use（src/renderer/src/features/computer/）
  - Computer 面板（agent 所用窗口的实时画面）
    - agent 指针与操作动效
    - Take over / Hand back 药丸
    - 应用图标指示
    - 窗口边缘状态灯
  - macOS 权限申请入口（屏幕录制 / 辅助功能）
  - 授权与约束（设置 › Computer use：允许应用、使用时暂停、停止快捷键）
  - Kettu 后台时的屏幕浮窗（src/renderer/src/features/computer-overlay/）
  - 网页操作覆盖层（src/renderer/src/features/control-overlay/）

## Git 与 worktree

- Git 与 worktree（src/renderer/src/features/git/、src/renderer/src/features/worktrees/）
  - 分支托盘链（分支名、领先 / 落后计数）
  - 分支弹层
    - 分支摘要（上次提交、同步状态）
    - 拉取 / 推送
    - 同步状态条（SyncStrip）
    - 切换分支 / 新建分支
  - Git 对话框（GitDialogsHost）
    - 提交（选择文件、提交信息、AI 起草提交信息）
    - 丢弃变更确认
    - 发布仓库（公开 / 私有）
    - 发布分支
    - 创建 PR
    - 推送确认
    - 提交历史（LogView）
  - PR 部件（状态、检查、作者）
  - GitHub 引用卡片与悬停预览（issue / PR 状态）
  - worktree 标签（会话顶部栏与托盘）
  - Worktree 设置对话框（分支前缀、复制策略、setup 脚本）
  - 移除 worktree 对话框
  - 后台 fetch（设置内开关）

## Artifacts

- Artifacts（src/renderer/src/features/artifacts/）
  - Artifacts 页
    - artifact 卡片列表（类型图标、缩略图、时间）
    - 搜索与过滤（agent、项目、类型）
    - 分组与排序切换
    - Ask 磁贴（按类型请 agent 制作，点击以预填草稿新建会话）
    - 项目文件夹树
    - 导入（HTML 文件或文件夹）
    - 最近删除与恢复
  - Artifact 查看器
    - 页面渲染（iframe）
    - 版本历史（切换、恢复、保留期）
    - 评论面板（锚点评论、评论框）
    - 分享弹出层（发布到 Kettu / Cloudflare、访问级别与访问码、复制链接、访客数、下架）
    - 画布编辑（帧布局、编辑工具栏、页面参数、选中元素随消息发给 agent）
    - 文档编辑面板
    - 演示模式（Presenter）
    - 导出（HTML、PNG、Markdown、Word、PowerPoint；幻灯片类可导出 PDF）
    - 在外部浏览器打开
    - 在场者头像与 agent 光标
    - artifact 更多菜单（重命名、删除、恢复等）
  - Artifact 侧面板（会话旁打开）
  - 发布同意对话框（页面读文件 / 询问 agent 的授权）
  - 自动发布通知条
  - artifact 对话框宿主（删除确认等）

## Tasks

- Tasks（src/renderer/src/features/tasks/）
  - 任务页
    - 任务标题（重命名）与 workflow 名
    - 进度环与进度文本
    - Timeline 视图（步骤列表、步骤状态、步骤会话入口）
    - Flowchart 视图（DAG 节点、连线、状态）
    - 步骤面包屑
    - 任务菜单（取消任务、删除任务及确认对话框）
    - 步骤备注 composer（对运行中及后续步骤追加说明）
    - 步骤产物侧面板
    - 需要关注标记（needs）
  - 步骤退回提示（StepSentBack）

## Overview

- Overview（src/renderer/src/features/overview/）
  - Inbox 视图
  - Flow 视图（按状态 / 项目分组）
  - Timeline 视图（按状态分组）
  - 状态过滤（待取 / 需要你 / 运行中 / 已停止计数标签）
  - 汇总行（状态标记、步骤标签、产物 chip、时间）
  - 空状态

## Routines

- Routines（src/renderer/src/features/routines/）
  - Routines 页
    - 开启 / 关闭分组卡片
    - routine 行（schedule、agent、状态、最近运行标记）
    - routine 菜单（暂停 / 恢复、编辑、删除及确认对话框）
    - 示例库（一键创建）
  - Routine 页（新建 / 编辑）
    - 名称、项目、agent 选择
    - schedule 字段
    - 权限范围字段
    - 时间限制与保留运行会话数
    - 启停开关
    - 运行历史（打开每次运行的会话）
  - 运行中会话跳转

## Usage

- Usage（src/renderer/src/features/usage/）
  - 日期范围选择
  - 过滤（agent、项目）
  - 计划限额卡（限额环）
  - 关键数字图表（tokens、费用）
  - 来源分解（按模型 / 项目）
  - 用量曲线（每 agent 一条线）
  - 时段分布图
  - 年度活动热力图
  - 记录来源与日志同步
  - 清除记录
  - 问题报告入口

## Marketplace

- Marketplace（src/renderer/src/features/marketplace/）
  - 目录页
    - 标签页（All、Plugins、Skills、MCP、Workflow、Installed、登录后 Published）
    - 搜索
    - Add（发布本地插件 / 技能 / workflow 文件夹）
    - 条目瓦片（品牌标记、安装状态）
  - 条目列表页（详情、安装 / 卸载）
  - 安装确认对话框
  - MCP 连接管理（服务器密钥填写、agent 环境变量）
  - Kettu 内置 MCP 服务器页（运行状态、按组工具清单、逐 agent 工具开关）
  - 发布对话框（文件夹选择、表单、问题清单）
  - 已发布条目管理（版本、下架）
  - 条目举报对话框

## 更新与问题报告

- 更新与问题报告（src/renderer/src/features/updates/、src/renderer/src/features/report/）
  - 更新对话框（应用与 agent CLI 更新列表、更新说明、下载 / 重启）
  - 侧栏更新卡片（单项 agent 更新、harness 更新队列）
  - 更新通知条
  - 自动更新设置（下载 / 重启 / 仅提醒 / 关闭）
  - 退出确认对话框（运行中会话、活动终端、未保存文件、后台继续选项）
  - 退出倒计时提示（首次 Cmd+Q）
  - 调试重启确认对话框【实验】
  - 问题报告对话框
    - 描述与时间范围（hour / today / 2d）
    - 附加内容（标题、消息、verbose、dumps）
    - 窗口截图与复现步骤录制
    - 报告文件查看
    - 保存 zip / 提交（返回 issue 编号）
  - 崩溃恢复通知
  - 问题报告状态条（录制中）

## 托盘面板

- 托盘面板（src/renderer/src/features/tray/、src/main/tray.ts）
  - 菜单栏面板（tray-panel）
    - 会话列表（agent 标记、运行状态、相对时间）
    - 待处理审批速览（工具调用、新站点、应用访问、设置步骤）
    - 打开会话 / 新建会话 / 设置
    - relay 连接摘要
    - 计划限额环
  - 托盘图标
    - 右键短菜单（打开、新建会话、远程访问开关、检查更新、退出）
    - 图标状态（空闲、运行中呼吸点、等待审批、host 离线变暗）
    - 平台差异（macOS 左键面板 / 右键菜单，Windows 左键开窗 / 右键菜单，Linux 右键菜单）

## 首启引导与附属页面

- 首启引导与附属页面（src/renderer/src/features/onboarding/、src/renderer/src/web/、src/renderer/src/viewers/）
  - 首启引导（Onboarding，全屏覆盖）
    - 欢迎步骤
    - 云连接选择步骤
    - 账户登录步骤（浏览器确认）
    - Agent 检测与安装步骤（无 agent 引导）
    - 步骤进度点
  - 浏览器配对页（pairing-page：扫码配对确认）
  - 附件文档 / 幻灯片查看器（viewers/document、viewers/slides）
  - Web 客户端入口（src/renderer/src/web/）
    - 托管登录与主机连接
    - 托管连接问题卡（连不上主机时的全屏提示：重试、切换主机 / 账户）
    - 远程主机路径选择对话框（补全输入代替系统文件对话框）
    - 通知与标签页注意力同步

## 设置

- 设置（src/renderer/src/features/settings/）
  - 设置外壳
    - 分区列表（本客户端 / 主机 / 关于三组）
    - 设置内搜索与匹配计数
    - 主机选择器（查看其他主机的设置）
    - 设置对话框形态（settings-dialog）
  - 通用（General）
    - 语言、发送键
    - 默认 agent、新会话列表内容
    - 恢复上次会话、退出确认、会话标题
    - 后台驻留（远程访问时锁定）
    - 消息大纲摘要
    - 开机启动
    - 云连接开关与其他连接
  - 外观（Appearance）
    - 主题（主题色卡、主题目录安装 / 导出、颜色模式）
    - 缩放、字号
    - 侧栏悬停展开
    - 减弱动效
  - 通知（Notifications）
    - 通知预览与测试
    - 权限 / 回合结束 / routine / 错误开关
    - 声音、Dock / 任务栏角标
  - 账户（Account）
    - 账户卡（登录 / 登出）
    - 计划、设备数用量、存储用量、积分、订阅状态
  - 主机（Hosts）
    - 本机信息行
    - 已连接主机列表与主机页（改名、直连地址、SSH 管理：更新 / 改址 / 重连 / 卸载）
    - 添加主机（粘贴链接配对、SSH 地址、SSH config 导入、密钥文件选择）
    - 账户主机发现与配对（双端码确认）
    - Web 客户端变体（当前主机、浏览器名称、忘记主机）
  - 浏览器（Browser）
    - 登录带入（来源浏览器、站点列表、移除）
    - 链接打开方式（系统浏览器 / 会话 / 询问）
    - 链接打开确认与记住的站点
    - 清除浏览数据
    - 允许站点列表（agent 可打开的站点，按项目）
  - 设备（Devices）
    - agent 可直接使用的设备白名单（移除后下次重新请求）
  - Computer use
    - 开关、允许的应用
    - 使用时暂停
    - 停止快捷键
    - macOS 权限入口
  - Agents
    - agent 列表（启停、账号、颜色、移除、添加 agent）
    - agent 页（模型与选项、账号）
    - 空闲会话释放（释放模式、时限、上限）
    - workflow 设置（可执行步骤的 agent）
  - Harnesses（CLI 发行版）
    - 已安装 / 未安装分组
    - 安装、更新标记、指定程序路径
    - 环境重载说明
  - Memory
    - 记忆条目列表（全局 / 项目分层）
    - 记忆条目页（编辑、移到全局、删除）
  - Usage 设置
    - 记录来源（本机日志）与日志列表、同步
    - 侧栏尾注显示（今日 tokens / 费用 / 限额 / 关闭）
    - 清除记录
  - Git
    - git / gh 工具检测与 gh 登录指引（复制 gh auth login 命令）
    - 后台 fetch
    - worktree 根目录
  - 归档（Archived）
    - 归档会话列表（恢复 / 删除）
  - Artifacts
    - 页面权限列表（读项目文件、询问 agent 的授权撤销）
  - Sharing（分享发布）
    - Kettu 发布账号与自动发布开关、存储用量
    - 已发布页面（访问级别、复制链接、下架）
    - Cloudflare 账号连接
  - 终端（Terminal）
    - shell 选择
    - 终端字体、字号
  - 远程（Remote）
    - 远程访问开关与主机名
    - 设备列表（添加 / 重命名 / 移除）、配对码
    - 设备详情页（加入方式与日期、最近连接、近 30 天活动记录）
    - 直连（开关、端口、自有地址）
    - 终端使用权限、可被发现
    - relay（开关、区域）
    - 重置远程访问
  - 高级（Advanced）
    - 代理设置
    - 问题报告入口
    - 日志文件夹、复现步骤录制、详细记录
    - 调试模式开关【实验】
    - 数据文件夹（打开 / 更换）
    - 移除全部会话
  - 关于（About）
    - 版本信息
    - 检查更新、自动更新、下载源

## daemon CLI 交互命令面

- daemon CLI 交互命令面（`kettu` 命令，src/daemon/args.ts）
  - 命令简表
    - `run`：前台运行守护进程（`--debug` 开 Node inspector，仅 127.0.0.1）
    - `restart`：重启已安装的服务
    - `status`：查看守护进程运行状态与详情
    - `devices` / `devices remove <id>`：列出 / 移除已配对设备
    - `pair`：添加设备（终端显示扫码，随后确认）
    - `direct` / `direct port` / `direct add` / `direct remove`：查看与修改直连端口和地址（改端口需 `-y` 确认）
    - `terminal` / `terminal on` / `terminal off`：查看与设置设备可用终端权限
    - `service install` / `service uninstall`：安装 / 卸载开机服务
    - `update`：更新到最新版本（服务一并更新）
    - `login` / `logout`：登录 / 登出 Kettu 账户（浏览器确认）
    - `report`：生成问题报告 zip（`-m` 描述、`--range`、`--with`、`-o`、`--submit`）
    - `logs`：查看日志（`--process`、`--level`、`--op`、`--since`、`--until`、`-f`）
    - `verbose on` / `verbose off`：开启 / 关闭 24 小时详细记录
    - `ssh-setup [<request>]`：由桌面应用添加 SSH 主机时调用
    - `--help` / `--version`
