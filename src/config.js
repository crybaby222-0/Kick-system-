import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Lê o ambiente a cada chamada, para os testes poderem configurar antes de criar o app.
export function loadConfig(env = process.env) {
  const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
  return {
    root,
    port: num(env.PORT, 3000),
    masterKey: env.PANEL_MASTER_KEY || '',
    publicUrl: (env.PANEL_PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, ''),
    adminPhones: String(env.ADMIN_PHONES || '').split(',').map(s => s.replace(/\D/g, '')).filter(Boolean),
    dbPath: env.DB_PATH || path.join(root, 'data', 'painel.db'),
    trustProxy: String(env.TRUST_PROXY ?? 'true') !== 'false',
    cookieSecure: String(env.COOKIE_SECURE ?? 'true') !== 'false',
    // tempo que o painel espera o bot de verificação confirmar o envio do código
    codeWaitMs: num(env.CODE_WAIT_MS, 12000),
    botOfflineMs: num(env.BOT_OFFLINE_MS, 90000),
    publicDir: path.join(root, 'public'),
  };
}
