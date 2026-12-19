# 架构与协议

本文档说明 X-Relay 的模块划分、HTTP/WebSocket 协议、加密与认证流程、数据模型、WebRTC 文件传输和前端结构。返回 [README](../README.md)。

## 总览

```mermaid
flowchart LR
    B["浏览器（SPA + WebCrypto + WebRTC）"]
    S["Node 服务（index.js + src/server）"]
    DB["SQLite（xrelay.db / WAL）"]
    CFG["room_pwd.json（热重载）"]
    P["对端浏览器"]

    B -- "HTTPS/WSS 同源 API 与信令" --> S
    S --> DB
    S --> CFG
    B -. "WebRTC DataChannel P2P 文件与信令交换" .-> P
```

- 服务端负责：静态 SPA、房间列表/创建/删除、WebSocket 信令、消息持久化与限流、公共频道策略。
- 浏览器负责：v2/v1 密钥派生、加解密、Markdown 安全渲染、WebRTC 连接与文件传输。
- 文件不经过服务端；加密房间的消息仅以密文形式存入 SQLite。

## 模块职责

| 路径 | 职责 |
|---|---|
| `index.js` | 加载配置、创建应用、监听端口、处理 `SIGINT`/`SIGTERM` 并优雅关闭 |
| `src/server/config.js` | 解析环境变量/命令行参数，校验 TLS、端口、ICE、公共频道策略与默认限制 |
| `src/server/app.js` | 组装 DB、auth、rooms、HTTP、WebSocket；启动清理定时器；实现幂等 `close()` |
| `src/server/db.js` | `node:sqlite` 打开/迁移、事务与房间/消息仓储方法、WAL checkpoint |
| `src/server/auth.js` | 纯函数（哈希/HMAC/恒定时间校验）、配置房间热重载与校验 |
| `src/server/rooms.js` | 在线用户表、房间 socket 广播、resume session（内存 Map） |
| `src/server/net.js` | 客户端 IP/代理解析、私网判断、同源校验、昵称/房间名消毒 |
| `src/server/http.js` | 安全响应头、静态文件/SPA 路由、API、限流、错误边界 |
| `src/server/ws.js` | Upgrade 校验、HELLO/AUTH/挑战认证、已注册消息处理、心跳 |
| `src/server/rate-limit.js` | 每个应用实例独立的内存滑动窗口限流器 |
| `www/js/protocol.js` | 客户端/服务端共享的协议事件码、限制常量、默认端口、加密参数、默认 STUN |
| `www/js/crypto.js` | WebCrypto 密钥派生、认证 proof、AES-GCM 加解密 |
| `www/js/socket.js` | RoomClient：连接、认证、重连、请求/响应解码与回调分发 |
| `www/js/rtc.js` | PeerManager：WebRTC 协商、DataChannel、文件队列与分块传输 |
| `www/js/views/lobby.js` | 大厅视图：列表、搜索、创建/分享/删除房间、主题/语言 |
| `www/js/views/room.js` | 房间视图：认证弹窗、消息、搜索、设置、文件 UI、通知/声音、导出 |
| `www/js/ui.js` | DOM 构建器 `el`、原生 `<dialog>` 封装、toast、图标、复制与格式化 |
| `www/js/i18n.js` | `zh-CN`/`en` 词典、`t()`、语言持久化与 DOM 翻译 |
| `www/js/router.js` / `main.js` | History 路由、视图动态加载与销毁、主题/语言切换 |
| `www/js/markdown.js` | 纯函数 Markdown tokenizer 与 DocumentFragment 渲染器 |
| `scripts/hash-room-verifier.js` | 从 stdin 密码生成 `room_pwd.json` 验证值（v2 或 `--legacy` v1） |
| `scripts/print-default-port.js` | 输出共享默认端口给 `start.bat` / `stop.bat` |

## HTTP 接口

所有 API 响应使用 JSON，成功响应带 `Cache-Control: no-store`；错误统一格式：

```json
{ "error": { "code": "FORBIDDEN", "message": "Wrong deletion password" } }
```

错误码包括 `BAD_REQUEST`、`FORBIDDEN`、`NOT_FOUND`、`METHOD_NOT_ALLOWED`、`PAYLOAD_TOO_LARGE`、`RATE_LIMITED`、`UNSUPPORTED_MEDIA_TYPE`、`CONFLICT`、`INTERNAL`。

| 方法与路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /healthz` | — | `200 {"ok":true}` |
| `GET /api/rooms` | — | `200 {"rooms":[...],"publicChannel":boolean}` |
| `POST /api/rooms` | JSON：`roomId`、`name`、`passwordVerifier`、`cryptoVersion`、`kdfIterations`、`deletionPassword`、`visibleInLobby` | `201 {"room":{"id","name","encrypted","cryptoVersion","kdfIterations","visible"}}` |
| `DELETE /api/rooms/:key` | JSON：`{ "deletionPassword": "..." }` | `200 {"ok":true}` |
| `POST /api/rooms/:key/clear` | JSON：`{}`（`internal`）或 `{ "deletionPassword": "..." }` | `200 {"cleared":number}` |

房间列表项字段：`{id,name,encrypted,cryptoVersion,online,lastActivity,createdAt}`。

约定与限制：

- 写请求（`POST`/`DELETE`）若带 `Origin`，其 host 必须等于 `Host`；`Sec-Fetch-Site: cross-site` 直接拒绝。
- 带请求体的写接口要求 `Content-Type: application/json`，请求体上限 16KB；超限返回 413。
- 未知 `/api/*` 返回 404 JSON；已知路径错误方法返回 405 + `Allow`。
- `DELETE /api/rooms/:key` 对“不存在房间”和“密码错误”统一返回 403，避免泄露隐藏房间是否存在。
- `POST /api/rooms` 校验 `roomId` 与房间名 slug 一致；加密房间只接受 `cryptoVersion=2`、`kdfIterations=600000` 和 64 位小写 hex `passwordVerifier`；公开房间 `passwordVerifier` 为空。
- `clear` 对 `internal` 检查公共频道访问策略；其他房间必须提供删除密码。
- 默认 API 限流（`src/server/config.js`）：创建房间 20 次/10 分钟/IP；列表 120 次/分钟/IP；删除 10 次/15 分钟/IP+roomKey；清空 10 次/分钟/IP。超限返回 429 并带 `Retry-After`。

### 静态资源与 SPA 路由

- `/`、`/chat` 以及单段无扩展名路径返回 `www/index.html`（`Cache-Control: no-store`）。
- `/lobby.html` 返回 `302 -> /`。
- `/<roomId>` 进入房间；`/chat` 进入公共频道（`roomId:null`，服务端内部映射为 `internal`）。
- 其他具体文件从 `www/` 提供；原始 URL 只解码一次，拒绝 NUL、`..`、隐藏文件、反斜杠、冒号与越界路径。
- 文本资源在客户端支持 gzip 时压缩；静态文件支持弱 ETag 与 `If-None-Match` → 304。

### 安全响应头

所有响应包含：

- `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Resource-Policy: same-origin`
- 启用 HSTS 时附加 `Strict-Transport-Security: max-age=31536000; includeSubDomains`

## WebSocket 协议

- 端点：`/ws`（同一域名；客户端根据页面协议自动选择 `ws:`/`wss:`）。
- 升级请求必须为 `GET`，且必须带同源 `Origin`；不满足时拒绝升级。
- 默认限制：每 IP 连接 30 次/分钟；每 IP 并发 20 条；全局并发 200 条；单帧上限 `LIMITS.WS_MESSAGE_BYTES`（64KB）。
- 服务端每 30 秒发送 ping，未收到 pong 的连接会被终止；客户端依赖连接关闭事件与自动重连，不发自定义心跳。
- 事件码与负载限制的唯一来源是 `www/js/protocol.js`；服务端永远忽略客户端提供的 `uid`/`suid`，身份只取连接注册后的 `state.uid`。

### 连接与认证流程

1. 客户端建立 `/ws`，发送 `HELLO { roomId, resumeToken? }`。
   - `roomId: null` 表示公共频道。
   - 如果带有效 `resumeToken`（10 分钟内、同房间、同客户端 IP），直接复用原 `uid` 并跳过密码挑战。
2. 服务端解析房间：
   - 不存在 → `AUTH_ERROR not_found` 并关闭；
   - 公共频道但策略不允许 → `AUTH_ERROR public_unavailable` 并关闭；
   - 公开房间 → 直接注册；
   - 加密房间 → 发送 `AUTH_CHALLENGE { roomId, roomName, cryptoVersion, kdfIterations, nonce, iceServers }`。
3. 客户端派生密钥并计算 `proof = HMAC-SHA256(authKey, "${nonce}:${roomId}")`，发送 `AUTH { proof }`。
4. 服务端使用存储的验证值恒定时间比较。失败时发送 `AUTH_ERROR { code: "bad_password", attemptsLeft }` 并清除当前 challenge；每个 socket 最多 5 次失败，之后以 1008 关闭；未完成认证的连接在 15 秒后关闭。
5. 注册成功后固定顺序发送：`REG` → 广播 `ROOM_INFO { users }` → 本人 `JOINED { id }` → 本人 `CHAT_HISTORY { messages }`（空历史也发送空数组）。

`REG` 包含：`id`、`roomId`、`roomName`、`isPublic`、`cryptoVersion`、`kdfIterations`、`iceServers`、`resumeToken`、`historyLimit`。

### 已注册消息

客户端 → 服务端（均需已注册）：

| 事件 | 数据 | 说明 |
|---|---|---|
| `CHAT_MSG` | `{ text, replyTo?, clientId }` | `clientId` 为 32 位小写 hex；公开房间文本 1–4000 码点；加密房间为密文信封 JSON（UTF-8 ≤49152 字节）；`replyTo` 必须是同房间未删除消息 |
| `CHAT_EDIT` | `{ msgId, text }` | 仅作者可编辑；成功后向全房间广播 `CHAT_EDIT` |
| `CHAT_DELETE` | `{ msgId }` | 仅作者可删除；广播 `CHAT_DELETE`；正文保留至多 60 秒供撤销 |
| `CHAT_RESTORE` | `{ msgId }` | 仅作者且删除后 5 秒内可撤销；成功后广播 `CHAT_RESTORE { message }`，否则 `ERROR UNDO_EXPIRED` |
| `NICKNAME` / `DEVICE` | `{ nickname }` / `{ device }` | 服务端消毒后广播；昵称最多 24 码点、设备最多 64 码点 |
| `TYPING` | `{ typing: boolean }` | 广播给房间其他成员 |
| `CANDIDATE` | `{ targetId, candidate }` | WebRTC ICE 候选，`fromId` 由服务端填入当前 uid |
| `CONNECTION` / `CONNECTED` | `{ targetId, offer }` / `{ targetId, answer }` | SDP 描述必须在 32768 字符内 |
| `KEEPALIVE` | — | 忽略（保留事件码） |

服务端 → 客户端主要事件：

- 房间与消息：`REG`、`ROOM_INFO`、`JOINED`、`CHAT_HISTORY`、`CHAT_MSG`、`CHAT_MSG_ACK`、`CHAT_EDIT`、`CHAT_DELETE`、`CHAT_RESTORE`、`CHAT_CLEAR`。
- 身份与状态：`NICKNAME`、`DEVICE`、`TYPING`、`ERROR`。
- 认证：`AUTH_CHALLENGE`、`AUTH_ERROR`。
- 信令：`CANDIDATE`、`CONNECTION`、`CONNECTED`。
- 服务端所有入站帧都先经过 JSON/对象/字段类型校验；`CHAT_MSG` 成功广播给其他成员后再给发送者 `CHAT_MSG_ACK { clientId, msgId, ts }`。

### 消息限流

每个 socket 有独立限流桶（默认值来自 `src/server/config.js`）：

| 桶 | 默认 |
|---|---|
| 全部消息 | 100 条/秒 |
| 未认证帧 | 5 条/秒 |
| 聊天 | 20 条/秒 |
| 编辑/删除/撤销 | 5 条/秒 |
| typing | 5 条/秒 |
| 昵称/设备 | 2 条/秒 |
| 信令 | 50 条/秒 |

## 加密与认证协议

房间类型由 `rooms.password` 与 `crypto_version` 决定：公开房间（`cryptoVersion=0`）不加密；旧房间为 v1；新密码房间为 v2。

| 项目 | v1（旧房间） | v2（新房间） |
|---|---|---|
| 认证密钥 | `HMAC-SHA256(key=UTF8(roomId), msg=SHA256_HEX(password))` | `HMAC-SHA256` 不使用；`authKey = PBKDF2-SHA256(password, "x-relay:auth:" + roomId, 600000, 256 bit)` 的 hex |
| 加密密钥 | `PBKDF2-SHA256(password, "x-relay:" + roomId, 100000, 256 bit)`，用于 AES-GCM | `PBKDF2-SHA256(password, "x-relay:enc:" + roomId, 600000, 256 bit)`，用于 AES-GCM 256 |
| 密文信封 | `{ v: 1, iv, ct }` | `{ v: 2, iv, ct }` |
| AAD | 无 | UTF-8(`"x-relay:v2:" + roomId`) |
| IV | 12 字节 CSPRNG | 12 字节 CSPRNG |
| 服务端存储 | 64 位 hex 认证密钥（`rooms.password`） | 64 位 hex `authKeyHex`（`rooms.password`） |

- 服务端不计算 v2 PBKDF2，只保存客户端提交的验收值（verifier）。
- 密码验证：认证挑战使用 16 字节随机 nonce；`proof = HMAC-SHA256(authKeyBytes, "${nonce}:${roomId}")`，服务端用 `crypto.timingSafeEqual` 比较。
- 删除密码：新房间 `HMAC-SHA256(key=UTF8(roomId), msg=原始删除密码)`；验证时兼容旧版 `legacySanitize`（去除 `<>"'`、trim、截断 64 字符）结果的 HMAC，所有候选都执行恒定时间比较。
- 房间配置 `room_pwd.json` 的 `pwd`：v2 存 `authKeyHex`；v1 存旧 `legacyAuthKey`。热重载每次重建内部 Map，解析失败保留上一份有效配置。
- 旧版 v1 仅用于兼容旧房间；新房间应始终创建为 v2。
- 认证与自定义事件码、限制常量、默认端口和加密参数均定义在 `www/js/protocol.js`，避免服务端与客户端各自写死。

## 数据模型与清理

SQLite 使用 `PRAGMA user_version = 1` 管理增量迁移，启动时自动建表并补充缺失列。

| 表 | 主要列 | 说明 |
|---|---|---|
| `rooms` | `room_key` PK、`name`、`password`（验证值）、`deletion_password`、`visible`、`created_at`、`created_by`、`crypto_version`、`kdf_iterations` | 用户创建的公开/加密房间；预设房间来自 `room_pwd.json`，不写入此表 |
| `messages` | `id`、`room_key`、`uid`、`text`、`nickname`、`ts`、`deleted`、`reply_to`、`edited_at`、`deleted_at` | 消息；公开房间明文，加密房间密文信封 |
| `nicknames` | `room_key`、`ip`、`nickname`、`updated_at` | 旧版本遗留表，仅为迁移兼容保留，当前版本不再读写 |

数据策略：

- 每房间最多保留最近 500 条未删除消息；加入房间时加载最近 100 条。
- 已删除消息保留 `deleted=1` 与 `deleted_at` 供 5 秒撤销；60 秒后清空正文与昵称；7 天后物理删除。
- 删除房间在 `BEGIN IMMEDIATE` 事务中删除消息与房间记录；清空消息为物理 `DELETE`。
- 服务端启动时立即执行一次清理，之后每 60 秒执行一次；定时器 `unref()`，不阻止进程退出。
- 关闭数据库前对非内存库执行 `PRAGMA wal_checkpoint(TRUNCATE)`。

## WebRTC 与文件传输

`www/js/rtc.js` 中 `PeerManager` 管理每个对端的连接与文件队列：

- **发起者确定**：`isInitiator(selfId, peerId) = selfId > peerId`（字典序），避免双方同时 offer。
- **DataChannel**：label 固定为 `x-relay`，`{ ordered: true }` 可靠有序；控制帧为 JSON 字符串（≤4096 字节），文件块为 ArrayBuffer。
- **连接恢复**：候选在远端描述之前到达时缓存（最多 200 个）；失败/断开后按 `1s / 3s / 8s` 退避重建，最多 3 次后标记不可用。
- **信令**：offer/answer/candidate 经服务端转发给同房间目标；服务端校验 SDP 类型、长度与候选对象类型。
- **文件协议**：每个对端同一时刻一个活动传输，其余排队；控制消息：
  - 发送方 `start { id, name, size }` → 接收方 `accept { id }` 或 `reject { id, code }`；
  - 数据块 `chunk { id, index }` 后紧跟 32KB 二进制块；
  - 发送方 `end { id }` → 接收方校验完整后回 `done { id }`；
  - 任一方 `cancel { id, code }` 失败而不关闭 DataChannel。
- **限制**：单文件 ≤256MB；分块 32KB；接收端逐块校验长度与顺序；控制帧上限 4096 字节；发送缓冲高水位 1MB / 低水位 256KB；accept 超时 30 秒，done 超时 60 秒。
- **文件名与 MIME**：`sanitizeFileName` 取最后一段、去掉控制/零宽/双向控制字符、替换非法字符、限制 200 码点（保留扩展名最多 24 字符），空/`.`/`..` 回退为 `file`；仅安全图片扩展返回 `image/*`，其他使用 `application/octet-stream`。
- **生命周期**：接收文件创建独立 blob URL，归对应本地文件消息所有；新文件到达不会 revoke 旧 URL。清空消息/房间销毁/离开页面时统一释放。文件消息不参与服务端编辑/删除/历史，刷新页面后消失。

## 前端结构

- `www/index.html` 是唯一入口；`theme-boot.js` 在样式加载前同步设置主题，避免闪烁；`main.js` 根据路由动态 `import()` 大厅或房间视图。
- 路由：
  - `/` → 大厅
  - `/lobby.html` → 重定向 `/`
  - `/chat` → 公共频道
  - `/<roomId>` → 房间（`decodeURIComponent` 一次）
- 视图接口：`mount(root, ctx)` / `refreshText()` / `destroy()`；切换路由时销毁旧视图，清理定时器、WebSocket、RTCPeerConnection、blob URL 与 dialog。
- 无内联脚本与非白名单内联样式；DOM 通过 `ui.el()` 与 `textContent` 构建，不使用 `innerHTML`。`<dialog>` 使用原生 `showModal()`，点遮罩不关闭，Esc 与取消按钮走统一确认逻辑。
- 本地存储键前缀为 `xrelay.`：`xrelay.theme`、`xrelay.lang`、`xrelay.nickname`、`xrelay.sound`、`xrelay.notifications`。
- 设计 token 在 `www/styles/tokens.css`；浅色/暗色关键前景背景对比度由 `test/static-ui.test.js` 校验（≥4.5:1）。
- Markdown 渲染先按代码块/行/行内 token 化，链接仅允许 `http://`/`https://` 且使用 `target="_blank" rel="noopener noreferrer"`；所有文本作为文本节点写入。

## 生命周期与关闭

- `createApp()` 打开 DB、加载 auth、创建 HTTP/WS 服务、启动每分钟清理任务。
- 收到 `SIGINT`/`SIGTERM` 时 `app.close()`：停止接收连接 → 关闭所有 WS（1001）→ 清理定时器 → 关闭 HTTP/TLS → 关闭数据库并 checkpoint。
- `close()` 幂等；正在关闭时新的 WebSocket Upgrade 返回 503。
- `server.requestTimeout = 15000`、`headersTimeout = 10000`，结合 WS 心跳清理半开连接。
