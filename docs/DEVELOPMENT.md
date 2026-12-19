# 开发与测试

本文档面向修改 X-Relay 代码的开发者，说明环境、测试、代码约定与发版检查。返回 [README](../README.md)。

## 环境

- Node.js ≥ 22.5（内置 `node:sqlite` 与 ESM）
- 依赖只有 `ws`
- 浏览器端零构建：原生 ES Modules + CSS；没有打包器、没有前端框架

```bash
npm install
npm test
npm start
```

Windows 启动/停止脚本：

```bat
start.bat 8081
stop.bat 8081
```

自动化或选择器测试可用：

```bat
set XRELAY_NO_NEW_WINDOW=1
set XRELAY_NO_BROWSER=1
set XRELAY_NO_PAUSE=1
start.bat 4173
```

## 脚本

| 命令 | 说明 |
|---|---|
| `npm start` | `node index.js` |
| `npm test` | `node --test` |
| `node scripts/hash-room-verifier.js <roomId>` | 从 stdin 密码生成 `room_pwd.json` 的 v2 验证值 |
| `node scripts/hash-room-verifier.js <roomId> --legacy` | 生成 v1 legacy 验证值 |
| `node scripts/print-default-port.js` | 打印共享默认端口 |

## 测试结构

测试位于 `test/`，全部使用 `:memory:` SQLite 或 `test/tmp/` 临时文件，不触碰真实 `xrelay.db` 与 `room_pwd.json`。

| 文件 | 覆盖 |
|---|---|
| `test/db.test.js` | 建库/迁移、消息历史/编辑/删除/撤销/清理、房间删除事务与持久化 |
| `test/auth.test.js` | legacy 认证向量、删除密码、proof 校验、配置房间加载/热重载/错误保留 |
| `test/crypto.test.js` | v1/v2 KDF 与独立 `node:crypto` 对比、加解密往返与 AAD 隔离 |
| `test/http.test.js` | 安全响应头、API 错误、同源校验、代理/公共频道策略、限流 |
| `test/ws.test.js` | 挑战认证、错误密码、v1/v2 房间、身份绑定、编辑/删除/撤销、畸形帧、resume token |
| `test/rtc.test.js` | 文件名消毒、分块计划、发起者判定、模拟 DataChannel 的完整传输/取消/错误路径 |
| `test/static-ui.test.js` | 无内联脚本/样式、无 `innerHTML`、模块可导入、i18n 键一致、AA 对比度、包体预算 |
| `test/docs.test.js` | README/docs 相对链接与锚点、配置变量文档覆盖、默认端口与版本一致性 |

### 手动冒烟

```bash
XRELAY_DB_PATH=:memory: XRELAY_PUBLIC_CHANNEL=on npm start -- 4173
curl http://127.0.0.1:4173/healthz
```

浏览器验证建议：

1. 打开 `http://localhost:4173`，确认大厅、主题切换与语言切换。
2. 创建中文名称加密房间（如 `研发-测试`），确认跳转 URL 为编码房间链接。
3. 在第二个浏览器上下文打开大厅并进入房间，输入错误密码查看内联错误，再用正确密码进入。
4. 测试消息、Markdown、XSS 文本、编辑、回复、删除/撤销、搜索、导出。
5. 两个上下文互发小文件，确认接收端可下载/预览图片，并测试取消后再次发送。
6. 重启服务（使用文件数据库）验证断线重连后历史不重复。
7. 移动端 390×844 视口检查抽屉、焦点与无横向滚动。

> 注意：受管 headless 浏览器环境可能无法获取 ICE 候选或缺少 `RTCPeerConnection`；完整 P2P 文件传输需在具有正常 WebRTC 能力的桌面浏览器中验证。

## 代码约定

### 共享常量与协议

- 协议事件码、限制、默认端口、内部房间 key、路径、加密参数与默认 STUN 都放在 `www/js/protocol.js`，浏览器与服务端共同导入。
- 不要在服务端或客户端重新写死 `600000`、`100000`、`'internal'`、`/api/rooms`、`/ws` 或 `8081`；使用 `CRYPTO`、`INTERNAL_ROOM_ID`、`ROUTES`、`DEFAULT_PORT`。
- 加密算法/盐前缀/AAD 变更属于破坏性协议变更：同步修改 `www/js/protocol.js`、`www/js/crypto.js`、`src/server/auth.js`、`scripts/hash-room-verifier.js`、测试与文档，并保留旧 v1 读取兼容。
- 客户端发送的消息字段不能用于身份判断；服务端只信任 `state.uid`。

### 前端

- 不引入构建步骤或前端框架；新页面/组件仍使用 `ui.el()` 与 `textContent`，禁止 `innerHTML`/内联事件/内联 `<style>`。
- 所有用户可见文案、`aria-label`、`title`、空态/错误态必须进入 `www/js/i18n.js` 的 `zh-CN` 与 `en` 两套词典；`test/static-ui.test.js` 会检查 `t('...')` 键覆盖与词典键一致。
- 样式 token 集中在 `www/styles/tokens.css`；新增文字/背景组合需满足 WCAG AA（≥4.5:1），由静态 UI 测试校验关键组合。
- 交互使用原生 `<dialog>` 与 `openDialog()`/`confirmDialog()`；模态框内焦点循环、Esc 取消、关闭后恢复焦点。
- 移动端断点 `768px`；按钮与输入命中区不小于 44×44px。
- 页面切换由 `main.js` 负责销毁旧视图；新增资源/定时器/监听器必须在 `destroy()` 中释放。
- API 与 WebSocket 路径统一从 `protocol.js` 的 `ROUTES` 读取；不要新增绝对机器路径或硬编码主机名。

### 服务端

- 所有文件/数据库操作使用 `node:` 内置模块与参数化 SQL。
- HTTP/WS 入口统一处理异常；不要把未捕获异常留给进程。
- 认证/删除密码比较使用恒定时间比较；不记录密码、proof、resume token 或消息正文/密文。
- 新增环境变量必须在 `src/server/config.js` 解析并校验，同步更新 README 环境变量表与 `test/docs.test.js` 的覆盖检查。
- 端口、数据库路径与 TLS 文件路径均应支持相对项目根或绝对路径，不得写入本机路径。
- 数据库 schema 变更使用增量迁移（`PRAGMA table_info` / `user_version`），只增列不删旧数据；更新 `test/db.test.js`。

### 批处理脚本

- `*.bat` / `*.cmd` 必须纯 ASCII、CRLF 换行，`else` 必须写成 `) else (`，不要使用裸 `else`；`.gitattributes` 已固定 `*.bat text eol=crlf`。
- 输出中文时在 `@echo off` 后设置 `chcp 65001 >nul`；脚本自身不写非 ASCII 字符。
- 使用 `XRELAY_NO_NEW_WINDOW=1` 可在当前 console 直接运行，便于自动化测试时等待退出码；新增脚本错误路径必须支持 `XRELAY_NO_PAUSE=1`。
- 修改默认端口后同步修改 `start.bat`/`stop.bat` 的验证（它们通过 `scripts/print-default-port.js` 读取共享默认端口），并运行实际启动/停止冒烟。

## 文档维护

- 文档位置：`README.md`、`docs/DEPLOYMENT.md`、`docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/DEVELOPMENT.md`。
- 代码或配置变化时同步更新对应文档；新增文档需被 `test/docs.test.js` 的链接检查覆盖。
- `test/docs.test.js` 检查：
  - README 与 `docs/**/*.md` 的相对链接、页内锚点存在；
  - `src/server/config.js` 中所有 `XRELAY_*` 服务端环境变量在 README 中都有说明；
  - README 的默认端口与 `DEFAULT_PORT` 一致；
  - `package.json`、`package-lock.json` 版本一致。
- 文档中的默认端口、限制数值与配置说明应与 `www/js/protocol.js` / `src/server/config.js` 保持一致；不要写入每次测试的易变耗时或临时文件路径。
- 外部链接使用官方文档；内部链接使用相对路径，运行 `npm test` 即可验证。

## 发版 / 提交检查

1. `npm test` 全部通过。
2. 启动冒烟：`XRELAY_DB_PATH=:memory: XRELAY_PUBLIC_CHANNEL=on npm start -- 4173` + `/healthz`。
3. Windows 脚本改动：实际确认 `X-Relay Server :<port>` 可见窗口、健康检查 200、`stop.bat` 停止后窗口与监听消失。
4. 确认没有提交 `xrelay.db*`、`room_pwd.json`、`.env*`、证书私钥或测试临时目录。
5. 依赖/版本变化时同步 `package.json` 与 `package-lock.json`；版本号保持一致。
6. 更新 README/docs；按逻辑单元提交，提交信息使用 Conventional Commits。
