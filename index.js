import { loadConfig } from './src/server/config.js';
import { createApp } from './src/server/app.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

let app;
try {
  app = await createApp(config);
} catch (err) {
  console.error('[startup] failed:', err.message);
  process.exit(1);
}

const { server } = app;
let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('正在关闭服务器...');
  try {
    await app.close();
  } catch (err) {
    console.error('[shutdown] error:', err.message);
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', err => {
  console.error('[server] error:', err.message);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const scheme = config.tls ? 'https' : 'http';
  console.log(`已加载 ${app.ctx.auth.count()} 个配置加密房间`);
  console.log(`X-Relay 已启动 → ${scheme}://localhost:${port}`);
});
