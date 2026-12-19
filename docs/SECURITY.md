# 安全模型

本文档说明 X-Relay 的信任边界、加密与认证机制、Web 防护、数据保留策略以及已知限制。返回 [README](../README.md)。

## 威胁模型与范围

**信任边界**

- 浏览器端：运行客户端代码的普通设备；加密房间的密码、派生密钥与明文只存在于页面内存中。
- 服务端：负责房间元数据、消息存储、WebSocket 信令与限流。服务端**不保存**加密房间的密码、解密密钥或明文消息，但可以看到房间 ID、房间名、在线状态、昵称/设备、时间戳、消息长度、IP 地址和连接元数据。
- 对端浏览器：同一房间的其他成员。公开房间消息对所有成员可见明文；加密房间成员共享房间密钥，因此能解密该房间全部消息。WebRTC 文件直接在浏览器间传输，对端可获知彼此的 ICE 候选与源地址（取决于网络与 TURN）。

**本版本重点防护**

- 跨站写请求/WebSocket 劫持（CSRF/CSWSH）、XSS、路径穿越、畸形帧崩溃、身份冒用、消息越权编辑/删除、密码验证重放、代理 IP 伪造、无鉴权导出、目录/静态资源探测、文件名校验、恶意文件大小与传输 ID 串扰。
- 旧版主要问题已修复：身份取自 socket 而不是 payload；密码验证值不再进入 URL；删除/清空/导出接口加鉴权与限流；无反射 CORS；配置房间热重载与校验修复。

**不在本版本范围内**

- 已被攻陷的服务器或浏览器、恶意扩展、物理访问、键盘记录。
- 公开房间的保密性（消息按设计为明文）以及房间成员的恶意行为（任何知道密码的成员都可以读取/发送加密房间消息）。
- 无账号体系、无多因素认证、无 RBAC、无消息审计后台、无防 DDoS 的网络层防护（仅应用层限流）。
- 文件传输的防病毒/内容审核；浏览器间 P2P 文件不做服务端扫描。
- 浏览器/网络中继的匿名性：WebRTC 可能暴露候选 IP，必要时使用 TURN 中继。

## 加密与认证

### 房间类型

房间由 `rooms.password` 是否为空与 `crypto_version` 区分：

- 公开房间（`cryptoVersion=0`）：消息明文；无需密码。
- v1 旧房间（`cryptoVersion=1`, `kdfIterations=100000`）：保留兼容，不用于新房间。
- v2 新房间（`cryptoVersion=2`, `kdfIterations=600000`）：新密码房间一律使用。

### 密钥派生与密文

| 项目 | v1（旧） | v2（新） |
|---|---|---|
| 认证密钥 | `HMAC-SHA256(key=UTF8(roomId), msg=SHA256_HEX(password))` | `authKeyHex = HEX(PBKDF2-SHA256(password, "x-relay:auth:" + roomId, 600000, 256 bit))` |
| 加密密钥 | PBKDF2-SHA256(password, `"x-relay:" + roomId`, 100000) → AES-GCM 256 | PBKDF2-SHA256(password, `"x-relay:enc:" + roomId`, 600000) → AES-GCM 256 |
| 信封 | `{ "v": 1, "iv": "<b64>", "ct": "<b64>" }` | `{ "v": 2, "iv": "<b64>", "ct": "<b64>" }` |
| AAD | 无 | UTF-8(`"x-relay:v2:" + roomId`) |
| IV | 12 字节 CSPRNG | 12 字节 CSPRNG |

- 服务端不计算 v2 PBKDF2，只保存客户端派生后提交的 64 位小写 hex `authKeyHex`（`rooms.password`）。
- 认证采用一次性 nonce 挑战-响应：

  1. 客户端连接 `/ws` 后发送 `HELLO { roomId }`；
  2. 加密房间返回 `AUTH_CHALLENGE { nonce, cryptoVersion, kdfIterations, ... }`；
  3. 客户端计算 `proof = HMAC-SHA256(authKeyBytes, "${nonce}:${roomId}")` 并发送 `AUTH { proof }`；
  4. 服务端用 `crypto.timingSafeEqual` 比较，成功后注册并轮换 resume token。

- 每个 socket 未认证最多 5 次失败；认证超时 15 秒；失败后清除当前 challenge，需要重新 `HELLO`。
- 密码验证值、proof、密码与解密密钥不写入 URL、日志或 `localStorage`；WS 路径不包含密码哈希。
- 客户端每次创建/进入加密房间在页面内存中派生密钥；刷新页面后需要重新输入密码（resume token 仅在内存中，不持久化）。
- 服务端 `room_pwd.json` 保存配置房间的 64 位 hex 验证值（v2 为 `authKey`；v1 为 legacy auth key）；该文件已被 `.gitignore` 忽略，应限制文件权限并避免提交。

### 删除密码

- 新房间删除密码验证值：`HMAC-SHA256(key=UTF8(roomId), msg=原始删除密码)`，不 trim、不裁剪。
- 兼容旧房间：同时计算旧版 `legacySanitize`（去除 `<>"'`、trim、截断 64 字符）结果的 HMAC；候选值全部执行恒定时间比较。
- `DELETE /api/rooms/:key` 对不存在房间与密码错误统一返回 403，避免枚举隐藏房间。
- 创建/删除/清空均有限流；清空 `internal` 还需公共频道访问权限。

### 会话与 resume token

- 注册成功后服务端生成 16 字节（128 位，32 位小写 hex）随机 token，保存在服务端内存 Map 中，客户端仅在当前页面内存保存。
- 重连时 `HELLO { roomId, resumeToken }` 仅在 token 未过期（10 分钟）、房间一致且客户端 IP 一致时复用原 `uid`，并轮换 token。
- 会话与 token 不持久化，服务重启即失效；删除房间、清空房间或关闭 socket 时会清理相关会话。

## Web 安全

### 响应头与 CSP

所有响应（包括 API、静态资源、404）设置：

- `Content-Security-Policy`：默认只允许同源脚本/样式/连接；图片允许 `self`、`blob:`、`data:`；禁止 `object`、`base-uri`、`frame-ancestors` 与跨站表单提交。
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy` 禁用摄像头、麦克风、地理位置、支付、USB
- `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`
- 启用 HSTS 时发送 `Strict-Transport-Security: max-age=31536000; includeSubDomains`（内置 TLS 启用时默认开启）

### 跨站与同源校验

- 写 API 与 WebSocket Upgrade 若带 `Origin`，要求 `new URL(origin).host`（小写）等于请求 `Host`；无效 `Origin` 拒绝。
- 检测到 `Sec-Fetch-Site: cross-site` 一律拒绝。
- 无 `Origin` 的非浏览器 HTTP 客户端允许访问 API，但 WebSocket Upgrade 强制要求同源 `Origin`。
- 不发送 CORS 允许头；不反射任意 `Origin`。

### XSS 与 DOM 安全

- SPA 不使用 `innerHTML`、`outerHTML`、`document.write`、`eval` 或 `new Function`；全部 DOM 通过 `ui.el()` 与 `textContent` 构建。
- Markdown 渲染器将文本作为文本节点处理，仅允许 `http://`/`https://` 自动链接，链接使用 `target="_blank" rel="noopener noreferrer"`。
- 接收到的文件名经消毒后才显示/作为下载名；图片预览仅对安全图片 MIME 使用 blob URL。
- 服务端对房间名、昵称、设备名做 NFC、控制/零宽/双向控制字符清除与长度限制；房间 ID 有严格正则。
- 静态文件路径只解码一次，拒绝 NUL、`..`、隐藏文件、反斜杠、冒号；`path.resolve` 必须落在 `www/` 内。

### 请求与连接限制

- HTTP 请求体上限 16KB；WS 单帧上限 64KB；WS 消息先经过 JSON/对象/字段校验，异常只返回错误不崩溃。
- 默认限流（`src/server/config.js`）：

| 对象 | 默认限制 |
|---|---|
| `POST /api/rooms` | 20 次 / 10 分钟 / IP |
| `GET /api/rooms` | 120 次 / 分钟 / IP |
| `DELETE /api/rooms/:key` | 10 次 / 15 分钟 / IP+roomKey |
| `POST /api/rooms/:key/clear` | 10 次 / 分钟 / IP |
| WS 建连 | 30 次 / 分钟 / IP |
| WS 并发 | 每 IP 20 条；全局 200 条 |
| WS 全部消息 | 100 条/秒/socket |
| WS 未认证帧 | 5 条/秒/socket |
| 聊天 | 20 条/秒/socket |
| 编辑/删除/撤销 | 5 条/秒/socket |
| typing | 5 条/秒/socket |
| 昵称/设备 | 2 条/秒/socket |
| 信令 | 50 条/秒/socket |

- API 超限返回 429 与 `Retry-After`；WS 超限返回关闭码 1008 或 `ERROR RATE_LIMITED`。
- 限流是基于内存的，单进程重启后清零；多实例部署需要外部共享限流。

### 代理与公共频道

- 默认不信任 `X-Forwarded-For`。只有 `XRELAY_TRUST_PROXY=1` 且 socket 来自回环地址时，才取最右侧 `X-Forwarded-For` 作为客户端 IP。
- 若请求带 `X-Forwarded-For` 但未信任代理，标记为 `proxied` 并在 `XRELAY_PUBLIC_CHANNEL=local` 下 fail-closed 拒绝公共频道。
- 公共频道策略：
  - `off`：关闭；
  - `local`（默认）：仅私网 IP 且满足代理条件；
  - `on`：任何来源可访问，公网部署时请配合访问控制。
- 私网判定覆盖 IPv4 10/8、172.16/12、192.168/16、127/8、169.254/16 与 IPv6 `::1`、`fc00::/7`、`fe80::/10`；不是安全边界，仅用于公共频道可见性策略。
- 反向代理部署时必须传递 `Host`、`X-Forwarded-For`，并设置 `XRELAY_TRUST_PROXY=1`；建议服务端仅监听 `127.0.0.1`。

## 数据、隐私与运维安全

- 公开房间消息以明文存入 SQLite；加密房间只存密文信封与验证值。服务端不保存房间密码与解密密钥。
- 消息保留最近 500 条/房间（加载最近 100 条）；已删除正文最多保留 60 秒供 5 秒撤销，之后清空；墓碑 7 天后物理删除；服务端每分钟清理一次。
- 接收的文件只存在于浏览器内存中的 blob URL，刷新后消失；服务端不保存文件。
- 浏览器 `localStorage` 只保存偏好（`xrelay.theme` / `lang` / `nickname` / `sound` / `notifications`），不保存密码、密钥或消息。
- 服务端日志不记录密码、proof、resume token、消息正文或 TURN credential；错误日志记录方法/路径或 UUID 前缀与房间 ID。
- 敏感文件：`xrelay.db*`、`room_pwd.json`、`.env*`、TLS 私钥必须排除在版本控制与公开部署包之外（`.gitignore` 已覆盖常见模式）。
- 初始化的数据库文件包含用户消息与删除密码验证值；备份与权限应按敏感数据处理。
- 默认 STUN 使用 Google 公共服务器（`www/js/protocol.js`），仅用于 NAT 探测；可在 `XRELAY_ICE_SERVERS` 或 `room_pwd.json` 的 `turns` 中替换。TURN 的用户名/凭据会下发给客户端（包括未完成认证的挑战阶段），请使用短期/受限凭据。
- 内置 TLS 启用时默认发送 HSTS；证书与私钥由运维方管理，不在仓库内生成或提交。

## 已知限制

1. **加密房间成员资格 = 知道房间密码**：没有账号/权限系统，知道密码的成员可读取全部消息；删除/编辑仅校验消息作者 uid，同一成员换页面后会获得新 uid，无法再编辑旧消息。
2. **无密码轮换与密钥协商 UI**：修改房间密码需要删除重建或迁移；静态房间密钥没有前向保密（同一密码/房间密钥加密全部历史消息）。
3. **v1 旧房间较弱**：v1 使用 100,000 次 PBKDF2 与旧认证密钥派生；只用于兼容，新建房间请使用 v2。
4. **公开房间明文**：公开房间仅用于非敏感内容，消息可被服务端与所有成员读取。
5. **WebRTC 元数据**：P2P 文件传输可能向对端暴露候选 IP；TURN credential 对客户端可见。
6. **内存限流/会话**：单进程内存实现，重启丢失；横向扩展需要外部存储或粘性会话。
7. **无管理后台/审计日志**：不提供用户管理、消息审计或统计接口；旧 `/api/stats` 与 `/api/rooms/:key/export` 已移除。
8. **依赖与运行时安全**：需要 Node.js ≥ 22.5；部署方负责依赖升级、操作系统/Node 安全补丁、TLS 证书更新与防火墙。
