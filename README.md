# X-Relay

基于 WebRTC 的局域网 / 公网 P2P 文字与文件传输工具。房间消息可选端到端加密，文件直接在浏览器之间传输；服务端只负责房间、信令、限流与（加密房间的）密文存储。

- Node.js ≥ 22.5
- 零构建前端（原生 ES Modules + CSS）
- 依赖只有 `ws`
- [MIT License](LICENSE)

## 目录

- [快速开始](#快速开始)
- [功能特性](#功能特性)
- [运行方式](#运行方式)
- [配置](#配置)
- [数据与备份](#数据与备份)
- [部署](#部署)
- [常见问题](#常见问题)
- [测试](#测试)
- [项目结构](#项目结构)
- [文档](#文档)

## 快速开始

要求 Node.js **≥ 22.5**（使用内置 `node:sqlite` 与 ESM，无需原生编译 SQLite）。

```bash
npm install
npm start            # 默认 http://localhost:8081
```

Windows 可直接双击 `start.bat` 启动，双击 `stop.bat` 停止：

```bat
start.bat            :: 打开独立控制台窗口并自动打开浏览器
start.bat 9000       :: 指定端口
stop.bat             :: 停止默认端口上的 X-Relay 服务
```

也可以传端口给 CLI：

```bash
npm start -- 9000
node index.js 4173
```

打开 `http://localhost:8081`。

> **加密需要安全上下文**：浏览器只在 `https://` 或 `http://localhost` 下提供 `crypto.subtle`。通过 `http://192.168.x.x` 访问时仍可使用公开房间，但密码加密房间会被禁用。请使用内置 TLS 或反向代理 HTTPS。

## 功能特性

- **统一 SPA 界面**：暖色浅色 / 深松绿暗色主题，桌面双栏、移动端抽屉，`zh-CN` / `en` 即时切换，键盘可达与 `prefers-reduced-motion` 支持。
- **房间**：公开（明文）或密码保护（端到端加密）；大厅可见性、分享链接、删除密码、公共频道（由配置开放）、名称筛选与自动刷新。
- **加密（v2）**：新加密房间使用 PBKDF2-SHA-256 600,000 次派生认证密钥与 AES-256-GCM 加密密钥；消息密文绑定房间 AAD；密码验证使用一次性 nonce 挑战-响应；密码验证值不出现在 URL、日志或本地存储中。
- **消息**：回复（刷新后保留引用）、编辑（“已编辑”标记）、删除后 5 秒内撤销、日期分隔、Markdown 安全渲染（粗体/斜体/删除线/代码块/链接）、表情选择器、输入状态提示、搜索高亮与跳转、导出纯文本。
- **实时体验**：断线自动重连并复用会话（10 分钟内 resume token 保持 uid），重连后历史整体替换不重复；连接状态横幅与“立即重连”；未读计数与标题提示。
- **P2P 文件传输**：可靠有序 DataChannel，32KB 分块、背压控制、传输 ID、多目标队列、进度/速度、取消当前传输不关闭通道；文件名消毒、256MB 上限、逐块长度校验；接收文件仅存于当前页面内存，可下载/预览图片。
- **浏览器通知与提示音**：在设置中显式开启通知；提示音开关状态正确显示。
- **安全基线**：CSP 与常用安全响应头、同源校验、CSRF/CSWSH 防护、按路由/连接/消息类型限流、恒定时间比较、物理删除清空、删除消息 60 秒后清除正文、7 天后清理墓碑。
- **运维配置**：环境变量配置、内置 HTTPS/WSS、可配置 ICE/TURN、`/healthz` 健康检查、清晰启动日志与优雅关闭。

## 运行方式

| 命令 | 说明 |
|---|---|
| `npm start` | 启动服务，默认端口 `8081` |
| `npm start -- 9000` | 指定端口启动 |
| `start.bat [port]` | Windows：在独立可见控制台窗口启动，健康检查通过后打开浏览器 |
| `stop.bat [port]` | Windows：停止对应端口的 X-Relay 进程并关闭其控制台窗口 |
| `node scripts/hash-room-verifier.js <roomId>` | 生成 `room_pwd.json` 使用的 v2 密码验证值 |
| `node scripts/hash-room-verifier.js <roomId> --legacy` | 生成旧版 v1 密码验证值 |
| `node scripts/print-default-port.js` | 输出 `www/js/protocol.js` 中的默认端口 |

Windows 脚本支持以下环境变量（仅脚本使用，不影响服务端协议）：

| 变量 | 说明 |
|---|---|
| `XRELAY_NO_NEW_WINDOW=1` | 在当前控制台直接运行，不另开新窗口（CI/自动化使用） |
| `XRELAY_NO_BROWSER=1` | 启动后不自动打开浏览器 |
| `XRELAY_NO_PAUSE=1` | 退出或失败时不执行 `pause`，便于脚本等待退出码 |

服务启动后可用健康检查确认：

```bash
curl http://localhost:8081/healthz
# {"ok":true}
```

停止方式：

- Windows：双击 `stop.bat`，或切换到 `X-Relay Server :8081` 窗口按 `Ctrl+C` / 关闭窗口。
- CLI：`Ctrl+C`，服务会关闭 WebSocket 客户端、定时器并 checkpoint 数据库后退出。

## 配置

所有服务端环境变量集中在 `src/server/config.js`，默认值如下：

| 变量 | 默认 | 说明 |
|---|---|---|
| `XRELAY_PORT`（或第一个命令行参数） | `8081` | 监听端口 |
| `XRELAY_HOST` | `0.0.0.0` | 监听地址 |
| `XRELAY_DB_PATH` | `<项目根>/xrelay.db` | SQLite 路径；`XRELAY_DB_PATH=:memory:` 用于内存临时运行/测试，不落盘 |
| `XRELAY_ROOM_CONFIG` | `<项目根>/room_pwd.json` | 预设房间与 TURN 配置文件 |
| `XRELAY_PUBLIC_CHANNEL` | `local` | 公共频道策略：`off` 关闭；`local` 仅内网 IP 且非未信任代理转发；`on` 任何来源可访问 |
| `XRELAY_TRUST_PROXY` | 未开启 | 设为 `1`（或 `true`）时信任来自本机回环反向代理的 `X-Forwarded-For`（取最右项） |
| `XRELAY_TLS_CERT` / `XRELAY_TLS_KEY` | 无 | 成对提供 PEM 文件路径时启用内置 HTTPS/WSS；相对路径按项目根解析，缺一或读取失败会启动失败 |
| `XRELAY_HSTS` | 未开启 | 设为 `1`（或 `true`）时发送 HSTS；启用内置 TLS 时默认开启 |
| `XRELAY_ICE_SERVERS` | 内置公共 STUN 列表 | JSON 数组，格式同 `RTCIceServer`；每项 `urls` 必须为 `stun:/stuns:/turn:/turns:`，最多 20 项，可选 `username`/`credential` |

补充说明：

- `XRELAY_PUBLIC_CHANNEL=local` 下，如果请求带有 `X-Forwarded-For` 但服务端未信任代理，会 fail-closed 拒绝公共频道；使用 Nginx/Tunnel 后必须设置 `XRELAY_TRUST_PROXY=1`。
- `XRELAY_ICE_SERVERS` 会下发给浏览器作为 WebRTC ICE 配置；TURN 的 `username`/`credential` 会到达客户端，请使用短期或受限凭据，不要复用高权限账号。
- `room_pwd.json` 中的 `turns` 会与全局 ICE 配置合并去重。

### 内置 HTTPS 示例

```bash
XRELAY_TLS_CERT=certs/cert.pem \
XRELAY_TLS_KEY=certs/key.pem \
npm start
```

启用后浏览器访问 `https://localhost:8081`，加密房间可用；若同时设置 `XRELAY_HSTS=1` 会发送 HSTS（TLS 启用时默认开启）。证书与私钥不要提交到仓库。

### 预设房间与 TURN：`room_pwd.json`

该文件被 `.gitignore` 忽略，不应提交；空数组 `[]` 表示未配置预设房间。格式为数组，每项：

```json
{
  "roomId": "ops-room",
  "pwd": "<64 位小写 hex 验证值>",
  "cryptoVersion": 2,
  "kdfIterations": 600000,
  "remark": "运维房间",
  "turns": [
    { "urls": ["turn:turn.example.com:3478"], "username": "user", "credential": "pass" }
  ]
}
```

- `cryptoVersion` 省略时为 `1`（旧版：`pwd = HMAC-SHA256(roomId, SHA-256_HEX(password))`，KDF 100,000 次）；推荐使用 `2`（`pwd = HEX(PBKDF2-SHA256(password, "x-relay:auth:" + roomId, 600000, 32))`）。
- 生成条目（密码从标准输入读取，不打印密码）：

```bash
node scripts/hash-room-verifier.js ops-room < password.txt
# 旧版 v1：
node scripts/hash-room-verifier.js legacy-room --legacy < password.txt
```

把输出的 `roomId`/`pwd`/`cryptoVersion`/`kdfIterations` 与 `remark`/`turns` 合并为一个数组元素写入即可。热重载会监听文件变更；无效条目会记录 `[auth] invalid config entry ...` 并跳过，解析失败保留上一份有效配置。

## 数据与备份

| 数据 | 位置 | 说明 |
|---|---|---|
| 房间和消息数据库 | `<项目根>/xrelay.db` 以及 `xrelay.db-wal` / `xrelay.db-shm` | SQLite WAL；路径可由 `XRELAY_DB_PATH` 覆盖 |
| 预设加密房间 / TURN 配置 | `<项目根>/room_pwd.json` | 可选；保存房间验证值和 TURN 配置 |
| 浏览器本地设置 | 浏览器 `localStorage` 的 `xrelay.*` | 主题、语言、声音、通知开关、昵称偏好 |
| 密码和密钥 | 仅当前页面内存 | 不写入 `localStorage`、数据库或日志 |
| 聊天文件 | 不保存到服务端 | 浏览器间 WebRTC P2P 传输；接收方只持有当前页面的 blob URL |

数据保留与兼容规则：

- 数据库为 SQLite（WAL），启动时按 `user_version` 做只增列迁移；旧版 v1 加密房间和旧消息密文继续可解密，新房间使用 v2。
- 公开房间消息明文存储；加密房间只存密文与验证值。**服务端不保存任何房间密码或解密密钥**。
- 每房间最多保留最近 500 条消息，加入房间时加载最近 100 条；服务端每分钟清理过期已删除数据。
- 删除消息后 5 秒内可撤销；已删除正文最多保留 60 秒（`DELETE_RETENTION_MS`），之后清空正文与昵称；墓碑 7 天后物理删除。
- 删除密码：新房间使用原始输入计算 HMAC；旧房间兼容旧的去引号/trim 归一化方式。
- 旧 `/lobby.html` 重定向到 `/`；不提供无鉴权的 `/api/rooms/:key/export` 与 `/api/stats`。客户端导出基于本地已解密消息生成文本文件。
- 接收到的文件不会保存到服务端或浏览器持久存储，刷新页面后不可再下载。

### 备份与恢复

1. 先运行 `stop.bat`（或 `Ctrl+C`）停止服务，确保 WAL 已 checkpoint。
2. 复制 `xrelay.db`、`xrelay.db-wal`、`xrelay.db-shm` 到备份位置（服务已停止时三者一起复制最稳妥）。
3. 需要恢复时，停止服务后把这三个文件放回项目根目录（或 `XRELAY_DB_PATH` 指向的位置）。
4. `XRELAY_DB_PATH=:memory:` 的数据在进程退出后丢失，不需要备份。

## 部署

详细步骤见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)，包括：

- 本机 / 局域网运行与 Windows 脚本
- 内置 HTTPS/WSS
- Nginx HTTPS + WSS 反向代理与 `XRELAY_TRUST_PROXY`
- Cloudflare Tunnel 暴露本机服务
- Cloudflare Workers / Pages 的限制与迁移方向
- 防火墙、健康检查、故障排查

快速 Nginx 示例：

```nginx
server {
    listen 443 ssl;
    server_name relay.example.com;
    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:8081;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

反代后请以 `XRELAY_TRUST_PROXY=1 XRELAY_HOST=127.0.0.1 npm start` 启动服务端。公共频道默认 `local`（仅内网来源）；如果公网也需要，请显式设置 `XRELAY_PUBLIC_CHANNEL=on` 或使用 Cloudflare Access 等访问控制。

## 常见问题

**双击 `start.bat` 后没有窗口？**  
脚本会强制打开独立的 `X-Relay Server :<端口>` 控制台窗口。若使用 Arke 等 GUI 管理器，它可能先以隐藏控制台启动批处理，新的可见窗口仍会出现；如果浏览器遮挡了窗口，请在任务栏切换。

**怎么停止服务？**  
双击 `stop.bat`，或切换到 `X-Relay Server :8081` 窗口按 `Ctrl+C` / 关闭窗口。`stop.bat` 会核对占用端口的进程路径，避免误杀其他 Node 项目。

**加密房间不可用 / 无法创建密码房间？**  
浏览器只在安全上下文提供 `crypto.subtle`。请使用 `https://` 或 `http://localhost`；局域网纯 HTTP 下只能使用公开房间。

**端口被占用？**  
使用 `start.bat 9000`、`npm start -- 9000` 或 `XRELAY_PORT=9000`，或先运行 `stop.bat`。

**文件传输失败或一直连不上？**  
文件传输需要双方都在线且浏览器已建立 WebRTC DataChannel。跨 NAT / 严格网络时请配置可用的 TURN（`XRELAY_ICE_SERVERS` 或 `room_pwd.json` 的 `turns`）；默认 STUN 为 Google 公共列表，在部分网络可能不可达。

**启动时提示 `[auth] invalid config entry ...`？**  
`room_pwd.json` 中有无效条目（例如 `pwd` 不是 64 位小写 hex）。用 `node scripts/hash-room-verifier.js <roomId>` 重新生成，或把文件改为 `[]`。

**如何清空本地数据？**  
停止服务后删除 `xrelay.db`、`xrelay.db-wal`、`xrelay.db-shm`；如需重置浏览器偏好，清除站点的 `localStorage` 中 `xrelay.*` 键。

**能否直接部署到 Cloudflare？**  
不能直接把当前 Node 服务部署到 Workers/Pages：当前依赖 Node HTTP 服务、`ws` 的 `WebSocketServer`、本地 SQLite 文件（Workers 中 `node:sqlite` 只是非功能性 stub）以及 `fs.watch`。可选方案见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#cloudflare)。

## 测试

```bash
npm test            # node --test
```

测试覆盖：

- 数据库迁移、消息历史/编辑/删除/撤销/清理与房间删除事务
- 认证向量、配置房间热重载、v1/v2 KDF 与独立 Node crypto 对比
- HTTP 安全头、API 错误、同源校验、代理/公共频道策略、限流
- WebSocket 挑战认证、身份绑定、畸形帧防护、重连 resume token
- RTC 纯函数与模拟 DataChannel 端到端文件传输/取消
- 静态 UI 门禁：无内联脚本/样式、无 HTML sink、i18n 键一致、AA 对比度、包体预算
- 文档门禁：文档相对链接/锚点、配置变量覆盖、默认端口与版本一致性

临时运行（不写数据库）：

```bash
XRELAY_DB_PATH=:memory: XRELAY_PUBLIC_CHANNEL=on npm start -- 4173
curl http://localhost:4173/healthz
```

更多开发约定见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 项目结构

```text
X-Relay/
├── index.js                  # 启动入口（配置 → createApp → listen/优雅关闭）
├── start.bat / stop.bat      # Windows 可见窗口启动 / 精确停止脚本
├── docs/                     # 部署、架构、安全、开发文档
├── src/server/
│   ├── config.js             # 环境变量/默认配置与校验
│   ├── app.js                # 组装 HTTP/WS/DB/定时清理
│   ├── db.js                 # node:sqlite 仓储与迁移
│   ├── auth.js               # 配置房间、认证/删除密码验证
│   ├── rooms.js              # 在线用户、会话与房间内存状态
│   ├── net.js                # 客户端 IP/代理判断与输入消毒
│   ├── http.js               # 静态资源/SPA、API、安全头、限流
│   ├── ws.js                 # WebSocket 挑战认证与消息协议
│   └── rate-limit.js         # 内存滑动窗口限流器
├── www/
│   ├── index.html            # 唯一 SPA 壳（无内联脚本/样式）
│   ├── js/                   # protocol/crypto/socket/rtc/ui/i18n/router/views...
│   └── styles/               # tokens/base/layout/components
├── scripts/
│   ├── hash-room-verifier.js # 生成 room_pwd.json 验证值
│   └── print-default-port.js # 输出共享默认端口给批处理脚本
├── test/                     # node:test 测试（内存 DB，不触碰真实数据）
└── package.json
```

## 文档

- [部署与运维](docs/DEPLOYMENT.md)
- [架构与协议](docs/ARCHITECTURE.md)
- [安全模型](docs/SECURITY.md)
- [开发与测试](docs/DEVELOPMENT.md)

## 许可

本项目采用 [MIT License](LICENSE) 许可。
