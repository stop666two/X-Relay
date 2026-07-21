# X-Relay

> 基于 WebRTC 的局域网 P2P 文字/文件传输工具 · Telegram 风格聊天界面

[![Version](https://img.shields.io/badge/version-1.0.3-blue)](./package.json)
[![GitHub](https://img.shields.io/badge/GitHub-stop666two%2FX--Relay-blue?logo=github)](https://github.com/stop666two/X-Relay)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

## ✨ 特性

- 🚀 **零安装** — 打开浏览器即可使用
- 🔐 **端到端加密** — AES-256-GCM，消息文本加密传输+存储，服务端不可读
- 🏠 **动态房间** — 创建房间，可选密码保护、可见性控制、删除密码
- 💬 **实时消息** — 文字消息经 WebSocket 持久化广播
- 📁 **P2P 文件传输** — 大文件直接点对点，支持批量发送、进度显示、取消传输
- 💬 **Telegram 风格** — 自己消息靠右+绿底，对方消息靠左+白/灰底，隐藏自身昵称
- 🎨 **明暗主题** — 聊天室/大厅均支持手动切换，跟随系统偏好
- ✏️ **消息编辑/删除** — 发送后可编辑或撤回
- ↩️ **可视化引用回复** — 点击消息直接引用回复
- 📝 **Markdown 渲染** — 粗体/斜体/代码块/链接
- 😊 **Emoji 快捷** — `:)` → 😊 `:fire:` → 🔥（加边界检查，不破坏 URL）
- 😊 **Emoji 选择器** — 输入框旁一键插入表情
- 🔍 **消息搜索** — Ctrl+K 快速搜索，高亮定位
- 📅 **日期分隔线** — 今天/昨天/日期自动分隔
- 🔔 **浏览器通知** — 后台时显示未读提示
- 📥 **文件类型图标** — 30+ 文件类型自动识别
- 📤 **导出聊天记录** — 一键导出为文本文件
- ⌨️ **快捷键** — Ctrl+L 清屏, Ctrl+K 搜索, Enter 发送, Esc 关闭弹窗
- 📱 **移动端适配** — 底部导航栏 + 侧滑面板 + 拖拽上传
- ⚡ **速率限制** — 服务端 10 条/秒/IP 防刷，API 20 次/10 秒/IP
- 🔗 **分享链接** — 一键复制房间链接
- 🗑️ **删除房间** — 删除密码保护，完全清除数据
- 🔒 **安全** — HMAC-SHA256 加盐哈希，crypto 安全随机 key
- 🌐 **国际化** — 中/English 双语切换，自动检测浏览器语言

## 🚀 快速开始

```bash
npm install
npm run start [端口]    # 默认 8081
```

打开浏览器访问 `http://localhost:8081`

> ⚠️ **加密要求**：密码/加密房间需通过 `localhost` 或 HTTPS 访问，纯 HTTP LAN IP 下 `crypto.subtle` 不可用，加密自动降级为明文。

## 🖥 部署

### 局域网

内网机器启动服务端，其他设备通过 IP 访问：

```bash
npm install && npm run start 8081
# 其他设备访问 http://192.168.1.100:8081
# 加密功能需要 localhost 或 HTTPS 反代
```

### 公网服务器（推荐加 HTTPS）

```bash
# 上传项目
scp -r . user@server:/opt/x-relay
# 启动
ssh user@server "cd /opt/x-relay && npm install && npm run start 8081"
```

### Nginx 反代 (HTTPS + WSS)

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
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

## 📖 使用方式

### 大厅 `/`
- **创建房间** — 设置名称、密码、删除密码、大厅可见性
- **房间卡片** — 点击进入 / 🔗 分享 / 🗑️ 删除
- **公共频道** — 无需密码，所有人可加入
- **明暗切换** — 工具栏 ☾ 按钮手动切换

### 房间 `/<roomKey>`
- 公开房间：直接进入
- 加密房间：输入密码
- 房间头部：🏠 返回大厅 / 🔗 分享 / 🗑️ 删除
- 自己的消息：右对齐 + 绿色气泡，不显示昵称
- 对方消息：左对齐 + 灰色气泡，显示昵称和头像

### 文件传输
- 点击 📎 选择文件或拖拽到页面
- 选择目标用户，支持多选批量发送
- 进度条显示传输速度和剩余时间
- 点击取消按钮可终止传输

## 🔐 安全

| 措施 | 说明 |
|------|------|
| 密码 | `HMAC-SHA256(SHA256, roomKey)` 每房间独立盐 |
| 删除密码 | HMAC-SHA256 加密存储 |
| 消息 | AES-256-GCM 端到端加密（需 `crypto.subtle`） |
| API | 20 次/10 秒/IP 限流 |
| WS 消息 | 10 条/秒/IP+客户端指纹 联合限流 |
| WS 连接 | 最大 200 并发连接 |
| 输入 | 剥离 `<>"'` 特殊字符 |
| 路径 | 阻止敏感文件/目录遍历 |
| 数据 | 已删除消息 7 天后自动清除 |
| 配置房间 | 修复 HMAC 验证不匹配 bug |
| 心跳 | `ws.ping()` 异常时自动 `terminate()` |

## 🛠 技术栈

- **服务端**: Node.js 18+ / ws / better-sqlite3
- **前端**: Vanilla JS / WebRTC / CSS Custom Properties
- **安全**: Web Crypto API (AES-256-GCM, PBKDF2, HMAC-SHA256)

## 📂 项目结构

```
X-Relay/
├── index.js          # 入口 (HTTP 路由 + WebSocket 信令 + 速率限制)
├── auth.js           # 房间认证 (HMAC-SHA256 / 配置房间加载)
├── data.js           # 数据访问层 (SQLite 桥接 + 内存 sockets)
├── db.js             # SQLite 持久化 (better-sqlite3 + WAL + 自动清理)
├── package.json      # 依赖: ws / better-sqlite3
├── room_pwd.json     # 预设加密房间 + TURN 配置（可选）
├── start.bat         # Windows 启动脚本
├── AGENTS.md         # AI 辅助开发约定
└── www/
    ├── i18n.js        # 国际化 (zh-CN / en)
    ├── index.html     # 聊天室 UI (Telegram 风格布局)
    ├── lobby.html     # 大厅 UI (明暗切换 + 房间列表)
    ├── index.js       # 客户端逻辑 (WebSocket + 加密 + 消息渲染 + 文件传输)
    ├── xchatuser.js   # WebRTC 数据通道核心
    └── style.css      # Material Design 3 + 明暗主题变量
```

## 🐛 已修复的问题 (v1.0.3)

| 问题 | 修复 |
|------|------|
| 配置房间密码验证路径与 DB 房间不一致 | `verifyAccess` 改用直接比较，与 `makeRoomPassword` 统一 |
| `room_pwd.json` 修改需重启 | 添加 `fs.watch` 热重载 |
| WS 速率限制仅按 IP，NAT 下误伤 | 改用 IP + 客户端指纹联合 key |
| `deleteRoom` 内存清理与 DB 删除有竞态 | 添加 `deletingRooms` 锁，先封锁再清理 |
| `sanitizePath` 路径 `/` 返回 403 | 空路径提前返回 `lobby.html` |
| 多 SIGINT 信号叠加 `close` 监听器 | `shuttingDown` 锁 + `setMaxListeners(64)` |
| 编辑/删除用本地负数 msgId 找不到服务端记录 | 服务端回传 `CHAT_MSG_ACK(1015)` 真实 msgId |
| 刷新后消息显示 UID 而非昵称 | `addMsg` 接受 `senderNickname` 参数做兜底 |
| 昵称/设备变更后发送者本地不更新 | `NICKNAME`/`DEVICE` 广播包含发送者 |
| 前端发送空白消息无反馈 | 添加 snackbar 提示 |
| `send` 发送错误被静默吞掉 | 添加 `sendStats` 计数 + 日志 |

## 🐛 已修复的问题 (v1.0.2)

| 问题 | 修复 |
|------|------|
| `decodeURIComponent` 无 try-catch 可致崩溃 | 所有调用点加捕获 |
| `/api/rooms/:key/clear` 无鉴权 | 增加删除密码验证 |
| `deleteRoom` 遍历 socket 时并发修改数组 | 改用 `[...copy]` |
| Cookie 正则误匹配 | `/(?:\|\;\s*)nickname=/` |
| 使用 ws 库私有属性 `socket._socket` | 改用 `request.socket` |
| 配置房间密码验证永远不匹配 | 补上 HMAC 计算步骤 |
| Zombie user 内存泄漏 | `registerUser` 移到鉴权后 |
| 首次连接昵称被丢弃 | 延迟到 `handleREG` 后发送 |
| 文件传输崩溃 UI 不恢复 | 加 `try-catch` 恢复 |
| `msgId` 本地/服务端碰撞 | 本地消息用负数 ID |
| 在线时长始终显示 `0s` | 定时器移到 `init()` 公共路径 |
| WebRTC 双 offer 竞态 | 已有活跃连接时跳过 |
| Emoji 替换破坏 URL | 加边界检查正则 |
| `localStorage` 隐私模式崩溃 | 所有读写加 `try-catch` |

## 📄 免责声明

本项目仅用于学习交流，请勿用于非法用途。
