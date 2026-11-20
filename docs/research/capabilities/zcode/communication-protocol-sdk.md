# 通信协议与客户端 SDK

ZCode 的进程通信分两条协议栈：Renderer/Host/远端之间的 Channel RPC（`@zcode/rpc` + `@zcode/client`，MessagePort/WebSocket 传输），以及 Host 与 `zcode-cli` 之间的 ZCode Protocol V4（stdio NDJSON、command inbox、权威 projection、topic 订阅与 delivery profile）。本文覆盖通信三层心智模型、Channel RPC 各层与 service descriptor/proxy 生成、`@zcode/client` SDK 面、V4 的 NDJSON 帧、命令信封与 inbox/ACK 语义、ProductProjection、snapshot/delta 同步、topic 订阅与两种 delivery profile 的差异及背压限额。桌面进程装配与 utilityProcess 归 desktop-host-process.md；远程连接与 mobile relay 语义归 remote-workspace-delivery.md。基线：ZCode commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，`chore: sync ZCode source v3.18.2`），引用路径相对 ZCode 仓库根。

## 通信分层模型

官方心智模型把每条链路拆成三层：第 1 层通道（MessagePort、stdio、WebSocket、Electron IPC、utilityProcess `postMessage`）只搬运字节；第 2 层信封（`@zcode/rpc`、ZCode Protocol JSON envelope、typed `postMessage`）负责请求/响应/事件分类、编号匹配与序列化；第 3 层内容（V4 对话协议、Service API、Host 控制消息）表达业务语义（docs/architecture/communication-protocol-layers.md:7-35、47-88）。链路对应关系：Renderer → Host 走 `@zcode/rpc`/MessagePort；Host → 本地 CLI 走 ZCode Protocol JSON/stdio NDJSON；Host → `zcode-server` 走 `@zcode/rpc`/SSH stdio 或 WebSocket；同一条 V4 命令可被多次 Service RPC 调用承载，"命令"与"调用"是不同概念（communication-protocol-layers.md:131-141、168-177）。

`@zcode/rpc` 内部再分 7 层：Layer 0 Foundation（Event/Emitter/Disposable/CancellationToken）、Layer 1 二进制序列化（类型标签 + VQL）、Layer 2 传输协议（`IMessagePassingProtocol`）、Layer 3 ChannelServer/ChannelClient、Layer 4 IPCServer/IPCClient、Layer 5 ProxyChannel、Layer 6 Remote；每层只依赖下一层，Layer 3 以上完全传输无关（docs/architecture/rpc.md:7-35、39-50）。

## Channel RPC 的传输层

`IMessagePassingProtocol` 是唯一抽象边界：`send(VSBuffer)` + `onMessage` 事件 + 可选 `drain()`（packages/rpc/src/protocol.ts:24-28）。实现有四个：

- `MessagePortProtocol`：MessagePort 天然保持消息边界，不分帧；只接受真实 `Uint8Array` 作为 RPC binary，`{ __zcodeRpcControl: "connection-flow-v1" }` 控制对象走独立的 `onFlowState`（protocol.ts:362-398、41-59）。`sendFlowState()` 把 saturated/drained 边沿作为 sideband 发出（protocol.ts:388-390）。
- `SocketProtocol`：TCP/WebSocket 等流式传输加分帧。帧格式固定 13 字节头 `type(1)+id(4)+ack(4)+length(4)`（protocol.ts:184-208）；`ChunkStream.peek()` 先确认整帧到齐再消费 header，避免分片时消息头被吃掉（protocol.ts:99-130、261-298）。
- `PersistentProtocol`：在 SocketProtocol 之上叠加 ACK 确认、心跳、断线重连重放与拥塞水位。心跳间隔 5 秒（persistent-protocol.ts:77），20 秒无 ACK 判定 socket 关闭（persistent-protocol.ts:81）；默认水位为未 ACK 字节高水位 1 MiB / 低水位 256 KiB，重放缓冲 8 MiB / 45 秒宽限窗，越界即 `abandonSession()` 发 Disconnect 并放弃协议会话，改由上层 `subscribe(base)` 语义恢复（persistent-protocol.ts:29-39、84-101、133-143、236-275）。`replaceSocket()` 重连时重放全部未 ACK 消息（persistent-protocol.ts:149-160）。
- `createQueuePair()`：内存互联 protocol 对，供测试与进程内通信（protocol.ts:319-340）。

Layer 1 序列化格式为 `[1 字节类型标签][VQL 长度][数据]`，VQL 变长整数小值 1 字节；对象内嵌 `Uint8Array` 按 base64 加标记编码（约 4/3 体积），接收端还原为 `Uint8Array`（packages/rpc/src/serialization.ts:1-11；docs/architecture/rpc.md:130-137）。

## Channel 协议、服务代理与 Host 装配

Channel 层的客户端视角 `IChannel`（`call`/`listen`）与服务端视角 `IServerChannel`（多一个 `ctx` 标识请求来源）定义在 packages/rpc/src/channels.shared.ts:3-16。消息类型：客户端发 `Promise(100)/PromiseCancel(101)/EventListen(102)/EventDispose(103)`；服务端回 `Initialize(200)/PromiseSuccess(201)/PromiseError(202)/PromiseErrorObj(203)/EventFire(204)/EventError(205)`（channels.shared.ts:18-32）。`EventError(205)` 是订阅建立失败的独立终结响应：服务端捕获建立事件时的同步错误返回它，不建立活动订阅；旧客户端忽略未知 205（docs/architecture/rpc.md:247-254；channelServer.ts:51、232）。`ChannelClient.getChannel(name)` 按名取频道（channelClient.ts:37），传输终结时所有已发出与等待 Initialize 的请求统一 fail-closed 拒绝，防止上层 in-flight 去重 Promise 永久占用 workspace key（channelClient.ts:274-282）。`IPCServer` 管理一对多连接并支持反向 RPC 与多播，`IPCClient` 是一对一双向对等端（ipc.ts:95、280）。

`ProxyChannel` 消除手写 switch-case：`fromService(service)` 把服务端对象包装为 IServerChannel，`onXxx`（on+大写）属性视为静态事件、`onDynamicXxx` 视为动态事件、其余方法走 `call`；静态事件自动 buffer，订阅时先 flush 未消费事件（proxy-channel.ts:46-97、154-172、178-213）。`toService<T>(channel)` 用 ES6 Proxy 拦截属性访问生成类型安全代理；symbol 属性与 `then` 回退普通对象语义，避免把 service 误判成 thenable（proxy-channel.ts:106-146）。

服务身份用 `ServiceDescriptor<T>` 声明：`{ channelName, _brand? }`，利用 TypeScript 同名 interface + const 特性让调用方用同一名称引用类型与运行时描述符，`_brand` 是仅用于类型推断的 phantom 字段（packages/services/src/descriptors.ts:8-16）。

Host 侧每条 MessagePort attachment 的装配链：`wrapElectronPort` → `MessagePortProtocol` → `new ChannelServer(protocol, "host", 1000, deferInit)` → `LoggingChannelServer` → `NetworkTelemetryChannelServer`；remote attachment 用 `deferInit` 延迟发 Initialize，等远端建连完成，避免 renderer 过早请求撞上 "Unknown channel"（packages/desktop/src/host/index.ts:2776-2784；中间件实现在 packages/rpc/src/logging-middleware.ts:79、network-telemetry-middleware.ts:125）。

## @zcode/client SDK

`@zcode/client`（packages/client）是 Renderer 侧连接 Host 服务的 SDK，导出四组入口（packages/client/src/index.ts:1-17）：

- MessagePort 连接：`connectViaMessagePort(port)` 返回 `IServiceAccessor`；`createMessagePortServiceConnection` 额外返回 `dispose`，scoped remote session 换代时必须同时释放 ChannelClient 与底层 port，否则旧 attachment 上的挂起 RPC 无法 settle（packages/client/src/messageport.ts:25-73）。
- WebSocket 连接：`connectViaWebSocket(wsUrl)` 把浏览器 WebSocket 包装成 `ISocket`（binary arraybuffer）接 `SocketProtocol` 再 `connectViaProtocol`（packages/client/src/websocket.ts:23-60、62-100）；`connectViaProtocol(protocol, { signal })` 支持 AbortSignal 触发统一拒绝（websocket.ts:102-113）。
- `RemoteServiceAccess`：构造时为约 60 个服务各建一个 `ProxyChannel.toService` getter（file/git/terminal/setting/zcodeAgent/zcodeSession/plugins/skills/hooks/memory 等）。可选能力（`managedWorktreeService`、`sourceServerManagementService`、`deviceSyncStateService`、extensions 三件套、语音输入等）只在 options 显式声明时创建代理——ProxyChannel 是惰性的，服务端未注册频道也能构造出"看似存在"的对象，错误只会在首次调用时暴露（packages/client/src/remoteServiceAccess.ts:76-145、220-265、259-265）。`providerProvisioningTargetService` 用 `Object.defineProperty` 设为不可枚举，避免向 Renderer 暴露 Secret 写入接口（remoteServiceAccess.ts:105-106、250-255）。
- 手机远控 relay 协议：`createWebRemoteControlRelayProtocol` / acknowledged 版本及限额常量（index.ts:6-10），语义归 remote-workspace-delivery.md。

## ZCode Protocol V4 概览与 NDJSON stdio

ZCode Protocol 是 App、Host 与 `zcode-cli` 之间唯一的 Agent 协议；CLI 是 conversation 事实源，UI 只拥有草稿/滚动等纯本地状态（docs/zcode-protocol.md:3-11）。传输拓扑：Renderer →(MessagePort RPC)→ Host Process →(stdio NDJSON)→ zcode-cli app-server，其内含 command inbox、ProductProjection reducer 与 conversation topic publisher（docs/zcode-protocol.md:15-26）。V4 物理 wire 协议版本为 3（`V4_WIRE_PROTOCOL_VERSION`，packages/shared/src/zcode-protocol-v4/core.ts:8），projection snapshot 内部仍用 `protocolVersion: 1`（snapshot.ts:535）。

Host→CLI 的 JSON envelope 以 NDJSON 传输。写侧固定 `output.write(\`${JSON.stringify(message)}\n\`)`（apps/zcode-cli/packages/bootstrap/src/zcode-protocol/transport.ts:138）；读侧按 LF `0x0a`分帧，逐行`.trim()`后`JSON.parse`并过 strict schema，解析失败回`-32700`parse error，schema 失败回`-32600`（transport.ts:144-156、305-329）。连接关闭后保留 100 ms EOF drain 让半关闭的短请求完成响应（transport.ts:26、158-176）。普通请求按序串行处理，但 V4 的 `v4/command`、`v4/conversation/subscribe`、`v4/commands/query` 与 session lifecycle、插件读请求等进入并发集合，不被前序长请求阻塞（transport.ts:30-59）。Host 侧对 V4 conversation 通道"只做透传，不落任何业务状态"（packages/services/src/zcode-agent/zcodeAgentService.ts:6779）。

连接握手双向：Host 向下发的 `hello` 携带 `protocolVersion`、`connectionId`、`clientMode`、`deliveryProfile`、`serverTime`（首次时钟校准）与 `hostCapabilities`，superRefine 强制 `clientMode` 与 `deliveryProfile` 匹配（desktop-continuous ↔ continuous，其余 ↔ replayable）；`clientHello` 上行的 capabilities 是 `.strict()` 的，客户端只有在 Host hello 里见到对应能力位为 true 才能声明，否则旧 Host 整条解析失败握不上手（packages/shared/src/zcode-protocol-v4/transport.ts:24-103、66-75、86-99）。Host 侧 hello 构造在 zcodeAgentService.ts:6783-6807（`workflowRunDeltas: true` 等能力位）。

## 命令通道：v4/command 信封与 command inbox

V4 的 RPC 出入口复用 JSON-RPC（stdio NDJSON / socket），方法名带 `v4/` 前缀；`V4_METHODS` 覆盖 subscribe/resync/unsubscribe、rowsRange 等只读 query、附件 begin/chunk/commit/abort/read 事务与 `command: "v4/command"`；下行通知 `V4_NOTIFICATIONS.conversationFrame = "v4/conversation/frame"` 承载 topic 帧（transport.ts:345-413、436-450）。Host 的服务入口是 `sendConversationCommandV4`（zcodeAgentService.ts:6944），底层以 `client.request(V4_METHODS.command, envelope, commandAckSchema)` 发往 CLI（zcodeAgentService.ts:7106）。

命令信封 `commandEnvelopeSchema`：稳定 `commandId`（uuid v7，客户端生成，重试不变）、`clientId`、`sessionId`（createSession 为 null）、可选 `baseRevision`/`baseLogEpoch`、`type` + `payload`、`issuedAt`（仅遥测，不参与裁决）（packages/shared/src/zcode-protocol-v4/command.ts:435-454）。CAS 命令集合（`COMMANDS_REQUIRING_BASE_REVISION`，含 editUserQuery/retryTurn/applyFileRewind/forkAssistant/队列删除/排序/模型切换等 14 条）必带 `baseRevision`，row-targeting 命令（6 条）还必带 `baseLogEpoch`；`parseCommandEnvelope` 在信封校验后按 type 校验 payload 并做该存在性检查（command.ts:406-432、457-484）。`editQueueItem` 刻意不走 CAS，并发保护由 CLI 编辑锁承担（command.ts:413-415）。

ACK 状态为封闭六值 `accepted | rejected | stale | duplicate | noop | failed`，可带 `reasonCode`（guard id 或 fault code）、`revisionAtDecision` 与可选 `result`（命令判别联合：createSession 的 sessionId/input、inputAccepted、applyFileRewind preview 等）（command.ts:558-572、498-556）。ACK 只表示命令裁决结果；最终 UI 状态必须以带 `sourceCommandId` 的权威 projection 回流为准，`accepted` 不承诺跨 CLI 进程存活（docs/zcode-protocol.md:75；command.ts:563）。查询面 `v4/commands/query` 允许批量查 1..64 条命令记录，查不到返回 `"unknown"`；查询通道故障返回 `fault.command.queryUnavailable` 的 failed ACK，表示"无法确认是否执行"而非执行失败（command.ts:575-628）。

CLI 侧统一 admission 入口是 `CommandInbox`（apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/command-inbox.ts；gateway 构造于 apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts:764，`handle` 调用于 v4-gateway.ts:2671）。关键语义：

- 三类事实严格分离：in-flight（执行中）、live input（queue/guide 已接纳并 pin 的完整 intent）、settled（512 条/会话 LRU）——旧单表 LRU 会在 churn 时淘汰仍在执行的命令，新命令先 pin 再释放 key gate（command-inbox.ts:1-2、164-171、240-242、593-602）。
- 幂等：`(sessionId, commandId)` 判重，命中回放缓存 ACK 并把状态改写为 `duplicate`，但 `failed` 是终态事实不得被 duplicate 覆盖（command-inbox.ts:552-555）。`app-control-` 前缀命令额外计算 payload 摘要，同 commandId 改正文判 `proto.commandConflict`（command-inbox.ts:81、92-130、534-550）。
- 串行准入：固定锁序 key gate → per-session admission gate，session gate 持有到 `settle()` 才释放，同会话不同命令按 CLI 实际 admission 顺序串行，`admissionSeq` 单调分配（command-inbox.ts:136-162、197-199、225-227）。
- CAS 裁决：先校验 `baseLogEpoch`（不匹配 → `proto.staleLogEpoch`）再校验 `baseRevision`（不匹配 → `proto.staleRevision`），然后依次过 row-target resolver 与业务 guard（allow/stale/reject/noop 四种裁决）（command-inbox.ts:396-532）。
- 持久回源：内存三层未命中后按 transcript → timeline → child → discarded 顺序查持久账本（command-inbox.ts:372-394）。
- createSession 与 null sessionId query 归 `@global` 桶（command-inbox.ts:80-81）。

## ProductProjection 与 snapshot/delta

`ProductProjection` 是 CLI 权威投影 reducer：输入 CLI 事件日志（`SessionEvent`，权威事实源），输出 `ConversationDelta[]`；快照推进复用协议规范的 `applyConversationDeltas`，构造上保证投影演进与 delta 流逐字节一致，黄金测试再以独立重放交叉验证（apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts:1-8；类定义 product-projection.ts:655）。

`ConversationSnapshot` 是完整可恢复视图（packages/shared/src/zcode-protocol-v4/snapshot.ts:533-577）：`sessionId/logEpoch/seq/revision` 水位四件套；A 区键级整体替换字段——control（phase/activeWorks）、availability、inputRouting、meta、config、usage、queue、pendingInteractions、pendingCommands、backgroundWorks、subagents、workflowRuns、goal、plan、软门禁 admission 态；B 区 `rows` 尾窗。A 区更新语义是字段级整体替换（`state.updated`），绝不深合并（snapshot.ts:1-3；delta.ts:41-67）。快照 rows 只带尾部窗口 60 行（`snapshotTailWindowRows`，core.ts:77；更早历史走 `v4/conversation/rowsRange` 游标分页，单页上限 200 行，transport.ts:555-582）。

`ConversationDelta` 的 op 集合封闭（packages/shared/src/zcode-protocol-v4/delta.ts:108-192）：`row.appended`（尾部追加）、`row.upserted`（按 rowId 整行替换）、`row.removed`（删除该行及之后所有）、`row.delta`（流式文本追加，path 限定 text/inputText/output.text/summaryText 四条流式路径，core.ts:24-25）、`state.updated`（StatePatch 键级整体替换）；`pluginUi.*` 四条是 live-only 通知，不改快照、不进冷恢复；`workflowRun.updated/workflowRun.removed` 是唯一键级增量例外——`workflowRuns` 是高频状态键，整键重发代价 O(N)/事件，语义仍是"键内整体替换、下探两级"，没有任何字段级深合并（delta.ts:1-9）。凡封闭模型表达不了的结构变化（无 row.inserted 中间插入、无 row.moved、无字段级 JSON patch），服务端一律发 snapshot resync（delta.ts:1-4）。

## topic 订阅与 snapshot/delta 同步

V4 有三个生产 topic，均以 `<名字>/<id>` 构造并各自拥有独立 seq/logEpoch/订阅恢复：`conversation/<sessionId>`（对话投影）、`sessions-index/<workspaceId>`（会话列表活性摘要）、`workspace-config/<workspaceId>`（模型/模式/slash 目录，additive 变更）（transport.ts:207-343；docs/zcode-protocol.md:79-87；构造函数 transport.ts:1218-1227）。topic 帧 `TopicFrame` 用 `(fromSeq, toSeq]` 区间记账，snapshot 帧 `fromSeq` 固定为 0，`subscriptionId` 是防旧流交错的代际标识，`sentAt` 供 clockOffset 估计（transport.ts:175-202）。

订阅入口 `v4/conversation/subscribe`：subscribe ACK 本身不内嵌 snapshot，response 严格 ACK-only（`mode: snapshot | resume` + `logEpoch`）；initial/recovery 帧由 server 的 request-scoped post-response outbox 在 response line 之后按序作为 owned notification 发出（transport.ts:455-509；apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts:325-331——"先 take，再写 response line，最后按数组顺序写 notification"；server.ts:690——recovery 只能在 ACK line 后发送）。subscribe 参数带可选 `base: { logEpoch, seq }`（水位不变量：仅当客户端真持有该时刻一致状态才允许带）、`connectionId` 与可信 `clientMode`（由 Host 注入，renderer 选不了）（transport.ts:122-134、455-482）。

CLI 的 `ConversationTopicPublisher` 做订阅裁决（apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.ts:623-726）：`base.logEpoch` 匹配当前 epoch 且 `base.seq` 落在有界 delta 日志保留窗内（`eventRetentionPerSession: 2000`，core.ts:76）→ resume，按 `(base.seq, current]` 重放 delta 且与在线续流同一条 filter→coalesce 管线；base 失效 → initial snapshot。同 `connectionId` 重复 subscribe = 替换旧订阅并清其 flush buffer，旧 subscriptionId 不再产帧（conversation-topic-publisher.ts:1-12、627-631、681-726）。帧的 `deliveryKind` 由 publisher reservation 权威标记为 `initial | online | recovery`，consumer 禁止按 RPC 时序猜测（wire.ts:15-17）。活跃订阅用 `v4/conversation/resync` 恢复：客户端只声明自己已确认的水位与是否 `forceSnapshot`，topic/connectionId 由 Host owned registry 反查注入（transport.ts:513-542）。客户端规则：只按 seq 连续应用 delta，`toSeq <= localSeq` 静默丢弃，首个 gap 只发起一次 resync，resume 后再 gap 升级 `forceSnapshot=true`（docs/zcode-protocol.md:50；docs/v4-refactor/05-transport-and-backpressure.md:239-248）。

物理承载用 `TopicWireFrame`（wire v3）：logical frame 保持原子 seq 语义，超大帧只在 UTF-8 byte 层分为 `complete` / `fragment` 两种信封；fragment 携带 `fragmentIndex/fragmentCount/logicalBytes` 与 crc32 checksum（传输完整性，非安全认证），单 logical frame 最多 1024 片，每片独立 base64、客户端必须拼回原始 bytes 后一次性 UTF-8 decode（packages/shared/src/zcode-protocol-v4/wire.ts:1-43、7-13、85-159）。assembly 限额：单 logical 16 MiB、1024 片、并发 32 个、staged 32 MiB、30 秒超时；缺片/冲突/超限/校验失败丢整个 assembly 走 resync，禁止部分 apply（core.ts:66-71；docs/v4-refactor/05-transport-and-backpressure.md:192-225）。

## delivery profile 与背压

两种 delivery profile 定义在 CLI flush 管线的参数表里，客户端代码禁止出现 profile 变量（core.ts:23、35-60）：

|                  | `continuous`                                         | `replayable`                                  |
| ---------------- | ---------------------------------------------------- | --------------------------------------------- |
| 绑定 clientMode  | `desktop-continuous`（桌面，含 SSH/WSL/Docker 窗口） | `web-remote-replayable`（手机远控/WebSocket） |
| flush 窗口       | 30 ms                                                | 150 ms                                        |
| 流式路径         | text/inputText/output.text/summaryText 全开          | 仅 text                                       |
| 单条流式输出上限 | 262144 字节                                          | 0（不投递）                                   |
| toolProgress     | false                                                | true                                          |

profile 由可信连接注入：UI 和 subscribe 参数不含 profile，connection-scoped facade 按 Host 注入的 `clientMode` 选唯一 profile；hello 握手强制两者匹配（core.ts:23；docs/v4-refactor/05-transport-and-backpressure.md:77-99；transport.ts:66-75）。profile 只影响中间帧：每订阅 flush 管线第一步 filter（`row.delta` 按 streamPaths 开关过滤）→ coalesce → 打帧，恢复回放走同一函数保证确定性重投递；收口不变量是"被 profile 过滤的事件必须最终被某个不可过滤的事件收口"（如被滤掉的 inputText delta 由定稿时的 `row.upserted` 携带完整 inputText 补齐），黄金测试要求两 profile 终态逐字段一致（packages/shared/src/zcode-protocol-v4/profiles.ts:1-35；05-transport-and-backpressure.md:99）。未声明 `workflowRunDeltas` 能力的订阅在扇出时被抹平：批内 `workflowRun.*` op 丢弃，替换为一条按旧界 256 钳位的整键 `state.updated{workflowRuns}`（05-transport-and-backpressure.md:56-69）。

背压分两级。连接级：transport 只暴露只读 `ConnectionFlowControl`（`unacknowledgedBytes` + `onSaturated`/`onDrained` 边沿），不解析 topic/seq/snapshot；饱和时暂停该 connection 的 publisher drain、coalesce 继续吸收，回落低水位公平恢复，`needsResync` 订阅优先发最新 snapshot（protocol.ts:35-39；persistent-protocol.ts:56-61、139-143、230-234；05-transport-and-backpressure.md:343-360）。手机链路的流控信号走 sideband 贯穿到 CLI `v4/connection/flow`（`{ connectionId, state: saturated | drained | closed }`），只 pause/resume 该 connection 的订阅，relay/main 不持有 conversation buffer（transport.ts:423-434；05-transport-and-backpressure.md:361-385；Host 侧入口 `setConnectionFlowStateV4`，zcodeAgentService.ts:6813-6821）。订阅级：每个 subscription 独立易失 buffer，硬边界 500 ops / 1 MiB，字节上限取 `min(max(1 MiB, snapshot 上界), 16 MiB - 64 KiB)` 且按 UTF-8 真实字节计量；任一超限原子转入 `needsResync`——清空 delta buffer、只发最新权威 snapshot（core.ts:73-75；conversation-topic-publisher.ts:160-172；05-transport-and-backpressure.md:101-148）。

规范性限额（均为 UTF-8 序列化 wire bytes）：物理帧（含 envelope）≤ 1 MiB，计量的三条承载为 CLI NDJSON notification、Channel event binary 与 mobile relay 外层 JSON；logical delta frame 通常 ≤ 1 MiB 走 complete，超大 snapshot/resume 走 fragment；transport id ≤ 256 字符（core.ts:65-101；05-transport-and-backpressure.md:180-190）。附件是独立业务事务，不复用 logical frame 分片：`attachment/begin → chunk×N → commit/abort`，单 chunk 解码后 ≤ 512 KiB、每个 Channel/NDJSON request ≤ 1 MiB、单 upload ≤ 20 MiB、最多 64 片（transport.ts:397-410；05-transport-and-backpressure.md:387-411；core.ts:85-100）。

## 队列与输入账本的协议面

CLI runtime command queue 是唯一权威队列：running 时的输入按 `inputRouting` 在 admission 边界裁决立即执行/enqueue/guide/held queue，桌面与手机不各自维护 accepted queue；输入在执行前写入 `session_input` lifecycle ledger 用于 promotion 原子性与跨重启查重，未 promotion 的 admitted 输入在 CLI 重启时明确转 discarded（docs/zcode-protocol.md:89-97）。队列操作全部走 V4 命令（sendQueuedNow/lock-edit/release-edit/edit/reorder/delete/setAutoDrain），编辑锁由 CLI 承担并发保护（command.ts:270-311）。UI 只可做短暂 optimistic 展示，终态以 snapshot/delta 收敛为准（docs/zcode-protocol.md:93）。

## 值得注意的实现约束

- 协议 schema 的唯一事实源在 `packages/shared/src/zcode-protocol-v4/`（只放 schema 类型 + 纯函数，禁止运行时/IO），修改协议先改这里再动 CLI reducer、Host transport 与两种 profile 验证（core.ts:1-2；docs/zcode-protocol.md:141-145）。
- CLI 的 NDJSON 连接层对反向 request 的 response 不等"最后一个排队请求开始"，否则形成「请求等 response、response 等后续请求」死锁（transport.ts:219-230）。
- V4 subscribe 的 initial 帧与 recovery 帧按 JSON-RPC request id 隔离走 post-response outbox，时序靠 take→response line→notification 数组顺序保证，不靠 microtask 猜（server.ts:325-331）。
- `CommandInbox` 的 resident 去激活要求 in-flight/live facts 未清空时拒绝 `clearSession`，settled 可从 durable 回源（command-inbox.ts:327-347）。
