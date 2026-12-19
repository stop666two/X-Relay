# X-Relay

基于 WebRTC 的局域网 P2P 文字/文件传输工具。房间消息可选端到端加密，文件直接在浏览器之间传输；服务端只负责房间、信令、限流与（加密房间的）密文存储。

## 环境要求

- **Node.js ≥ 22.5**（使用内置 `node:sqlite` 与 ESM；不再需要原生编译的 SQLite 依赖）
- 依赖只有 `ws`

```bash
npm install
npm start            # 默认 8081，可传端口：npm start -- 9000
```

打开 `http://localhost:8081`。

> **加密需要安全上下文**：浏览器只在 `https://` 或 `http://localhost` 下提供 `crypto.subtle`。局域网通过 `http://192.168.x.x` 访问时仍可使用公开房间，但加密房间会被禁用；请用内置 TLS 或反代 HTTPS 部署。
>
> 升级自旧版本后请执行一次 `npm install --package-lock-only`（或 `npm install`）以同步锁文件；`better-sqlite3` 已移除。

## 功能

- **统一 SPA 界面**：暖色浅色 / 深松绿暗色两套主题，桌面双栏、移动端抽屉，`zh-CN` / `en` 即时切换，键盘可达与 `prefers-reduced-motion` 支持。
- **房间**：公开（明文）或密码保护（端到端加密）；支持大厅可见性、分享链接、删除密码、公共频道（由配置开放）、带名称筛选的大厅与 15 秒自动刷新。
- **加密（v2）**：新加密房间使用 PBKDF2-SHA-256 600,000 次派生认证密钥与 AES-256-GCM 加密密钥；消息密文绑定房间 AAD；密码验证使用一次性 nonce 挑战-响应，密码验证值不出现在 URL、日志或本地存储中。
- **消息**：回复（刷新后仍保留引用）、编辑（“已编辑”标记）、删除后 5 秒内可撤销、日期分隔、Markdown 安全渲染（粗体/斜体/删除线/代码块/链接）、表情选择器、输入状态提示、搜索并高亮/跳转、导出为纯文本。
- **实时体验**：断线自动重连并复用会话（10 分钟内 resume token 保持 uid），重连后历史整体替换不重复；连接状态横幅与“立即重连”；未读计数与标题提示。
- **P2P 文件传输**：可靠有序 DataChannel，32KB 分块、背压控制、传输 ID、多目标队列、进度/速度、取消当前传输不关闭通道；文件名消毒、256MB 上限、逐块长度校验；接收文件仅存于当前页面内存，可下载/预览图片。
- **浏览器通知与提示音**：在设置中显式开启通知（不再加载页面就请求权限）；提示音开关状态正确显示。
- **安全基线**：CSP 与常用安全响应头、同源校验、CSRF/CSWSH 防护、按路由/连接/消息类型限流、恒定时间比较、物理删除清空、删除消息 60 秒后清除正文、7 天后清理墓碑。
- **运维配置**：环境变量配置、内置 HTTPS/WSS、可配置 ICE/TURN、`/healthz` 健康检查、结构化启动日志与优雅关闭。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `XRELAY_PORT`（或第一个命令行参数） | `8081` | 监听端口 |
| `XRELAY_HOST` | `0.0.0.0` | 监听地址 |
| `XRELAY_DB_PATH` | `<项目根>/xrelay.db` | SQLite 路径；`XRELAY_DB_PATH=:memory:` 可用于内存临时运行/测试 |
| `XRELAY_ROOM_CONFIG` | `<项目根>/room_pwd.json` | 预设房间与 TURN 配置文件 |
| `XRELAY_PUBLIC_CHANNEL` | `local` | 公共频道策略：`off` 关闭；`local` 仅内网 IP 且非未信任代理转发；`on` 任何来源可访问 |
| `XRELAY_TRUST_PROXY` | 未开启 | 设为 `1` 时信任来自本机回环反代的 `X-Forwarded-For`（取最右项） |
| `XRELAY_TLS_CERT` / `XRELAY_TLS_KEY` | 无 | 成对提供 PEM 文件路径时启用 HTTPS/WSS |
| `XRELAY_HSTS` | 未开启 | 设为 `1` 时发送 HSTS（启用 TLS 时默认开启） |
| `XRELAY_ICE_SERVERS` | 内置公共 STUN 列表 | JSON 数组，格式同 `RTCIceServer`（`urls`、可选 `username`/`credential`） |

示例（局域网内启用加密房间的 HTTPS 启动）：

```bash
XRELAY_TLS_CERT=certs/cert.pem XRELAY_TLS_KEY=certs/key.pem npm start
```

## 部署到 Nginx（HTTPS + WSS）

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

反代后请以 `XRELAY_TRUST_PROXY=1` 启动服务端，否则所有请求都会被当作回环地址，公共频道策略与按 IP 限流都会失真。公共频道默认 `local`（仅内网来源）；如果公网也需要，请显式设置 `XRELAY_PUBLIC_CHANNEL=on`。

## 预设房间与 TURN：`room_pwd.json`

该文件被 `.gitignore` 忽略，不应提交。格式为数组，每项：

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

把输出的 `roomId`/`pwd`/`cryptoVersion`/`kdfIterations` 与 `remark`/`turns` 合并为一个数组元素写入即可。热重载会读取文件变更；无效条目会记录 `[auth] invalid config entry ...` 并跳过，解析失败保留上一份有效配置。

## 数据与兼容

- 数据库为 SQLite（WAL），启动时以只增列方式迁移旧表；旧版 v1 加密房间和旧消息密文继续可解密；新房间使用 v2。
- 公开房间消息明文存储；加密房间只存密文与验证值。**服务端不保存任何房间密码或解密密钥**。
- 每房间最多保留最近 500 条消息，加入房间时加载最近 100 条；服务端每分钟清理过期已删除数据。
- 删除密码：新房间使用原始输入计算 HMAC；旧房间兼容旧的去引号/trim 归一化方式。
- 旧 `/lobby.html` 重定向到 `/`；不再提供无鉴权的 `/api/rooms/:key/export` 与 `/api/stats`，客户端导出直接基于本地已解密消息生成文本文件。
- 接收到的文件不会保存到服务端或浏览器持久存储，刷新页面后不可再下载。

## 测试与冒烟

```bash
npm test            # node --test：数据库、认证、加密、HTTP、WebSocket、RTC 协议与静态 UI 门禁
```

临时运行（不写数据库）：

```bash
XRELAY_DB_PATH=:memory: XRELAY_PUBLIC_CHANNEL=on npm start -- 4173
```

健康检查：`curl http://localhost:4173/healthz`。

## 项目结构

```text
X-Relay/
├── index.js                  # 启动入口（配置 → createApp → listen/优雅关闭）
├── src/server/
│   ├── config.js             # 环境变量/默认配置与校验
│   ├── app.js                # 组装 HTTP/WS/DB/定时清理
│   ├── db.js                 # node:sqlite 仓储与迁移
│   ├── auth.js               # 配置房间、认证/删除密码验证
│   ├── rooms.js              # 在线用户、会话与房间内存状态
│   ├── net.js                # 客户端 IP/代理判断与输入消毒
│   ├── http.js               # 静态资源/SPA、API、安全头、限流
│   ├── ws.js                 # WebSocket 挑战认证与消息协议
│   └── rate-limit.js
├── www/
│   ├── index.html            # 唯一 SPA 壳（无内联脚本/样式）
│   ├── js/                   # protocol/crypto/socket/rtc/ui/i18n/router/views...
│   └── styles/               # tokens/base/layout/components
├── scripts/hash-room-verifier.js
└── test/                     # node:test 测试（内存 DB，不触碰真实数据）
```

## 许可

MIT
