import http from 'node:http';
import https from 'node:https';
import { openDatabase } from './db.js';
import { createAuth } from './auth.js';
import { createRooms } from './rooms.js';
import { createHttpHandler } from './http.js';
import { attachWebSocket } from './ws.js';

export async function createApp(config, { logger = console } = {}) {
  const repo = openDatabase(config.dbPath);
  const auth = createAuth({
    configPath: config.roomConfigPath,
    watch: config.watchConfig !== false,
    logger,
  });
  const rooms = createRooms({ repo, auth, config, logger });
  const ctx = { config, repo, auth, rooms, logger };
  const handler = createHttpHandler(ctx);
  const server = config.tls
    ? https.createServer({ cert: config.tls.cert, key: config.tls.key }, handler)
    : http.createServer(handler);
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;

  const ws = attachWebSocket(server, ctx);

  try {
    repo.purgeDeleted(Date.now());
  } catch (err) {
    logger.error?.(`[app] startup purge failed: ${err.message}`);
  }
  rooms.pruneSessions(Date.now());

  const purgeTimer = setInterval(() => {
    try {
      repo.purgeDeleted(Date.now());
      rooms.pruneSessions(Date.now());
    } catch (err) {
      logger.error?.(`[app] periodic cleanup failed: ${err.message}`);
    }
  }, 60000);
  purgeTimer.unref?.();

  let closing = null;
  function close() {
    if (closing) return closing;
    closing = (async () => {
      clearInterval(purgeTimer);
      ws.close();
      auth.close();
      handler.dispose();
      rooms.closeAll();
      await new Promise(resolve => {
        if (!server.listening) return resolve();
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          server.close(done);
          server.closeAllConnections?.();
        } catch (_) {
          done();
        }
        const fallback = setTimeout(done, 1000);
        fallback.unref?.();
      });
      repo.close();
    })();
    return closing;
  }

  return { server, wss: ws.wss, ctx, close };
}
