# 部署与运维

本文档覆盖 X-Relay 的运行模式、Windows 脚本、HTTPS 配置、Nginx 反向代理、Cloudflare 方案、数据备份和故障排查。返回 [README](../README.md)。

## 运行模式

| 模式 | 适用场景 | 关键点 |
|---|---|---|
| 本机 / 局域网 HTTP | 内网快速试用 | 仅公开房间可用；加密房间需要安全上下文 |
| 本机 HTTPS/WSS | 局域网内也需要端到端加密 | 设置 `XRELAY_TLS_CERT` / `XRELAY_TLS_KEY` |
| Nginx HTTPS 反向代理 | 有域名、证书和常驻服务器 | 设置 `XRELAY_TRUST_PROXY=1`，转发 `Host`、`Upgrade`、`X-Forwarded-For` |
| Cloudflare Tunnel | 暴露本机服务，不想改后端 | 数据仍在本机；设置 `XRELAY_TRUST_PROXY=1` |
| Cloudflare Workers / Pages | 需要完全托管到 Cloudflare | 当前后端不能直接部署，需要按 [Cloudflare](#cloudflare) 章节改造 |

## 本机 / 局域网运行

要求 Node.js **≥ 22.5**，依赖只有 `ws`：

```bash
npm install
npm start
# 或指定端口
npm start -- 9000
node index.js 9000
```

默认监听 `0.0.0.0:8081`。局域网其他设备通过 `http://<本机IP>:8081` 访问，需要放行防火墙 TCP 端口；如果只通过本机/反向代理访问，建议设置 `XRELAY_HOST=127.0.0.1`。

### Windows 一键脚本

- `start.bat [port]`：在独立的可见控制台窗口启动服务，端口解析优先级为：命令行参数 → `XRELAY_PORT` → `www/js/protocol.js` 中的 `DEFAULT_PORT`。服务健康检查通过后自动打开浏览器。
- `stop.bat [port]`：查找对应端口的监听进程，确认其命令行匹配当前项目的 `index.js` 后才结束进程，并关闭对应的 `start.bat` 控制台窗口；不会误杀同端口的其他 Node 项目。
- 停止也可以在控制台窗口按 `Ctrl+C` 或关闭 `X-Relay Server :<端口>` 窗口。

批处理脚本专用环境变量：

| 变量 | 作用 |
|---|---|
| `XRELAY_NO_NEW_WINDOW=1` | 在当前控制台直接运行，不重新打开可见窗口（自动化/测试） |
| `XRELAY_NO_BROWSER=1` | 启动后不自动打开浏览器 |
| `XRELAY_NO_PAUSE=1` | 脚本退出或失败时不暂停，便于 CI 获取退出码 |

例如无人值守启动：

```bat
set XRELAY_NO_BROWSER=1
set XRELAY_NO_PAUSE=1
start.bat 4173
```

### 局域网 HTTP 与加密限制

浏览器只在安全上下文（HTTPS 或 `http://localhost`）提供 `crypto.subtle`。通过 `http://192.168.x.x` 访问时：

- 公开房间可以正常使用；
- 加密房间的创建/进入会被禁用，并提示需要 HTTPS 或 localhost。

因此，局域网内也需要端到端加密时，请配置内置 TLS 或 HTTPS 反向代理。

## 内置 HTTPS/WSS

成对提供 PEM 文件路径即可启用 HTTPS/WSS：

```bash
XRELAY_TLS_CERT=certs/cert.pem XRELAY_TLS_KEY=certs/key.pem npm start
```

- 相对路径按项目根目录解析；缺一个或读取失败会在启动时 fail-fast 退出。
- 启用内置 TLS 后自动发送 HSTS（当前实现中 TLS 启用时 HSTS 默认开启，不能通过 `XRELAY_HSTS=0` 关闭）；未启用内置 TLS 时可通过 `XRELAY_HSTS=1` 显式开启，适合由反向代理终止 TLS 的部署。
- 证书与私钥属于敏感文件，不要提交到仓库；建议放在仓库外或已被忽略的目录。
- 客户端会使用 `wss://<host>/ws` 连接同源 WebSocket。

## Nginx 反向代理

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
        proxy_read_timeout 3600s;
    }
}
```

服务端启动：

```bash
XRELAY_HOST=127.0.0.1 XRELAY_TRUST_PROXY=1 npm start
```

要点：

- `Host` 必须是浏览器访问的外部域名，WebSocket/API 的同源校验会比对 `Origin` 的 host 与 `Host`。
- `Upgrade` 与 `Connection: upgrade` 必须透传，否则 `/ws` 无法建立。
- 设置 `XRELAY_TRUST_PROXY=1` 后，服务端只信任来自本机回环连接的最右侧 `X-Forwarded-For` 项，用于真实客户端 IP、按 IP 限流和公共频道判断。
- Nginx 终止 TLS 时，服务端自身没有 TLS，HSTS 需显式设置 `XRELAY_HSTS=1` 由应用发送，或在 Nginx 层配置。
- 公共频道默认 `XRELAY_PUBLIC_CHANNEL=local`（仅内网来源）。公网也要开放时显式设置 `XRELAY_PUBLIC_CHANNEL=on`，或改用 Cloudflare Access / 反向代理访问控制。

## Cloudflare

### 方案 A：Cloudflare Tunnel（保留本机后端）

适合只想通过公网域名访问本机服务、继续使用本机 `xrelay.db` 的场景：

1. 本机运行 X-Relay，建议仅监听回环：

   ```bash
   XRELAY_HOST=127.0.0.1 XRELAY_TRUST_PROXY=1 npm start
   ```

2. 用 `cloudflared` 将本机端口映射到公网 HTTPS 域名，例如快速验证：

   ```bash
   cloudflared tunnel --url http://127.0.0.1:8081
   ```

   生产环境使用已配置的命名 Tunnel 与 DNS 路由。

3. 检查传入的 `X-Forwarded-For` 与 `Host` 头；WebSocket 会随隧道转发。
4. 公共频道策略：`local` 仍只允许私网来源；公网访问公共频道时设置 `XRELAY_PUBLIC_CHANNEL=on`，并通过 Cloudflare Access 或其他访问控制限制入口。

特点：

- 数据（`xrelay.db`、`room_pwd.json`）仍在你的机器上，需要机器保持开机。
- 不需要改应用代码，但需确保本机端口不直接暴露到公网。
- 隧道终止 TLS 后，如需 HSTS 可设置 `XRELAY_HSTS=1`。

### 方案 B：Cloudflare Workers / Pages

**当前 Node 服务不能直接部署到 Cloudflare Workers 或 Pages：**

- 后端使用 Node `http`/`https` 服务器与 `ws` 的 `WebSocketServer` + 原始 `upgrade` 事件；Workers 使用 `fetch` 与 `WebSocketPair`/Durable Objects。
- 数据库使用本地文件 SQLite（`node:sqlite` + WAL）；Workers 中 `node:sqlite` 只是非功能性 stub，也没有可持久化的本地文件系统。
- 配置热重载依赖 `fs.watch`，TLS 依赖读取本地证书文件，清理依赖进程定时器。
- 只把 `www/` 放到 Pages/Static Assets 无法工作：前端依赖同源的 `/api/rooms` 和 `/ws` 后端。

如果必须完全托管到 Cloudflare，可将后端改造为：

- **Workers Static Assets**：托管 `www/` 静态 SPA；
- **SQLite-backed Durable Objects**：每个房间一个 Durable Object，保存消息与房间状态，并使用 WebSocket Hibernation API 处理 `/ws` 实时连接；
- **全局注册 Durable Object 或 D1**：负责房间列表、创建与删除；
- **Worker Secrets / 环境变量**：替代 `room_pwd.json`，存储 TURN 与房间验证配置；
- **Durable Object Alarms**：替代进程内定时清理；
- **Cloudflare 限流或 Durable Object 内计数**：替代内存限流器；
- 前端协议与加密可复用；文件仍然是浏览器间 WebRTC P2P，不经过 Cloudflare，必要时配置 TURN。

参考官方文档：

- <https://developers.cloudflare.com/workers/runtime-apis/nodejs/>
- <https://developers.cloudflare.com/durable-objects/>
- <https://developers.cloudflare.com/durable-objects/best-practices/websockets/>
- <https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/>
- <https://developers.cloudflare.com/workers/static-assets/>

## 数据目录、备份与升级

| 数据 | 默认位置 | 备注 |
|---|---|---|
| SQLite 数据库 | `<项目根>/xrelay.db` | 运行时伴随 `xrelay.db-wal`、`xrelay.db-shm`；可用 `XRELAY_DB_PATH` 覆盖 |
| 预设房间 / TURN | `<项目根>/room_pwd.json` | 可选，已被 `.gitignore` 忽略 |
| 浏览器设置 | `localStorage` 的 `xrelay.*` | 仅主题、语言、声音、通知、昵称偏好 |

备份步骤：

1. 停止服务：`stop.bat` 或 `Ctrl+C`（确保优雅退出并 checkpoint WAL）。
2. 复制 `xrelay.db`、`xrelay.db-wal`、`xrelay.db-shm`；如使用自定义 `XRELAY_DB_PATH`，复制对应路径的三类文件。
3. 单独备份 `room_pwd.json`（如存在）以及证书/环境变量配置。
4. 恢复时先停止服务，替换上述文件后重新启动。

升级与迁移要点：

- 数据库使用 `PRAGMA user_version` 做只增列迁移，旧版 v1 加密房间与旧密文保持兼容；升级前仍建议备份。
- 更新依赖后执行 `npm install`（或最低限度 `npm install --package-lock-only` 同步锁文件）。
- 升级后运行 `npm test`；启动时查看日志确认配置房间数量。
- `XRELAY_DB_PATH=:memory:` 仅用于测试/临时运行，退出即丢失。

## 健康检查与故障排查

- 健康检查：`GET /healthz` → `200 {"ok":true}`；响应带 `Cache-Control: no-store`。
- 启动日志会显示配置房间数量与监听地址；不打印密码、proof、resume token 或 TURN credential。

常见问题：

| 现象 | 排查方向 |
|---|---|
| `EADDRINUSE` | 端口被占用；运行 `stop.bat`、换端口或检查其他进程 |
| 浏览器提示加密不可用 | 当前不是 HTTPS/localhost，`crypto.subtle` 不可用 |
| WebSocket 403 / 频繁断开 | 反向代理未透传 `Host` / `Origin` 不一致；或触发连接限流 |
| 所有用户 IP 都是 `127.0.0.1` | Nginx/Tunnel 后未设置 `XRELAY_TRUST_PROXY=1` 或未传 `X-Forwarded-For` |
| 公网无法进入公共频道 | 默认策略为 `local`；设置 `XRELAY_PUBLIC_CHANNEL=on` 或从内网访问 |
| 启动提示 `invalid config entry` | `room_pwd.json` 中条目无效；用 `hash-room-verifier.js` 重新生成，或改为 `[]` |
| 文件传输连不上 | 双方需在线且 DataChannel 已连接；跨 NAT 配置 TURN；检查默认 STUN 是否可达 |
| 双击脚本无窗口 | 确认启动的是当前目录的 `start.bat`；脚本会打开 `X-Relay Server :<端口>` 独立窗口 |
| 忘记停止服务 | Windows 双击 `stop.bat`；或结束 `X-Relay Server` 控制台窗口 |
