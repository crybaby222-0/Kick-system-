import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createRouter } from './http.js';
import { makeServices } from './services.js';
import { makeAuth } from './auth.js';
import { RateLimiter } from './util.js';
import { userRoutes } from './routes/user.js';
import { botRoutes } from './routes/bot.js';
import { adminRoutes } from './routes/admin.js';

export function createApp(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  if (!config.masterKey) throw new Error('PANEL_MASTER_KEY não configurada (veja .env.example).');
  const db = openDb(config.dbPath);
  const clock = { offset: 0 };
  const deps = { config, db, limiter: new RateLimiter(), now: () => Date.now() + clock.offset };
  const svc = makeServices(deps);
  const auth = makeAuth(deps, svc);
  const router = createRouter({ config });
  userRoutes(router, deps, svc, auth);
  botRoutes(router, deps, svc, auth);
  adminRoutes(router, deps, svc, auth);
  const server = http.createServer((req, res) => { router.handle(req, res); });
  let timer = null;
  return {
    config, db, svc, auth, server, clock, limiter: deps.limiter,
    listen: (port = config.port, host = '0.0.0.0') => new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port))),
    startScheduler: (ms = 60000) => { timer = setInterval(() => { try { svc.tick(); } catch (e) { console.error('[agendador]', e); } }, ms); timer.unref(); },
    close: () => new Promise((resolve) => { if (timer) clearInterval(timer); server.close(() => { db.close(); resolve(); }); server.closeAllConnections?.(); }),
  };
}

// execução direta: node src/server.js
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createApp();
  app.listen().then((port) => { console.log(`✅ Painel KiCk rodando na porta ${port}`); app.startScheduler(); });
  if (app.config.adminPhones.length === 0) console.warn('⚠️ ADMIN_PHONES vazio: ninguém conseguirá entrar no painel do dono.');
}
