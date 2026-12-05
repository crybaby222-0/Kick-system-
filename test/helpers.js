import crypto from 'node:crypto';
import { createApp } from '../src/server.js';
import { totpAt } from '../src/util.js';

export const ADMIN = '5585999990000';
let ipCounter = 10;

export async function startApp(extra = {}) {
  const app = createApp({
    dbPath: ':memory:', masterKey: 'chave-mestra-de-teste', adminPhones: [ADMIN], cookieSecure: false,
    trustProxy: true, codeWaitMs: 4000, publicUrl: 'https://painel.teste', ...extra,
  });
  const port = await app.listen(0, '127.0.0.1');
  app.base = `http://127.0.0.1:${port}`;
  return app;
}

// cliente HTTP com "cookie jar"
export class Client {
  constructor(app) { this.app = app; this.cookies = {}; this.ip = `10.0.0.${ipCounter++}`; this.csrf = null; }
  async req(method, path, body, headers = {}) {
    const h = { 'x-forwarded-for': this.ip, 'x-requested-with': 'kick', ...headers };
    const ck = Object.entries(this.cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
    if (ck) h.cookie = ck;
    if (this.csrf && method !== 'GET' && !h['x-csrf-token']) h['x-csrf-token'] = this.csrf;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(this.app.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i); const v = decodeURIComponent(kv.slice(i + 1));
      if (/Max-Age=0/i.test(c)) delete this.cookies[k]; else this.cookies[k] = v;
    }
    const json = await r.json().catch(() => null);
    return { status: r.status, json, headers: r.headers };
  }
  get = (p, h) => this.req('GET', p, undefined, h);
  post = (p, b = {}, h) => this.req('POST', p, b, h);
  put = (p, b = {}, h) => this.req('PUT', p, b, h);
  patch = (p, b = {}, h) => this.req('PATCH', p, b, h);
  del = (p, h) => this.req('DELETE', p, undefined, h);
}

// bot simulado que assina as requisições como o bot real fará
export class FakeBot {
  constructor(app, creds) { this.app = app; this.id = creds.BOT_ID; this.secret = creds.BOT_SECRET; this.ip = '172.16.0.1'; }
  async call(method, path, body, { ts = Date.now(), badSig = false } = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    let sig = this.app.auth.signBot(this.secret, { ts, method, pathWithQuery: path, rawBody: Buffer.from(raw) });
    if (badSig) sig = sig.replace(/^./, c => (c === 'a' ? 'b' : 'a'));
    const r = await fetch(this.app.base + path, {
      method, body: raw || undefined,
      headers: { 'x-bot-id': this.id, 'x-ts': String(ts), 'x-sig': sig, 'content-type': 'application/json', 'x-forwarded-for': this.ip },
    });
    return { status: r.status, json: await r.json() };
  }
  heartbeat(extra = {}) { return this.call('POST', '/bot/heartbeat', { version: 't1', wa_version: '2.3000.1', groups: 0, uptime: 5, ...extra }); }
  async orders() { return (await this.call('GET', '/bot/orders')).json.orders; }
  result(id, ok, data, error) { return this.call('POST', `/bot/orders/${id}/result`, { ok, data, error }); }
  event(ev) { return this.call('POST', '/bot/events', ev); }

  // atende pedidos de código enviando-os para um "caixa de entrada" em memória
  async serveCodes(inbox, { noWhatsapp = [] } = {}) {
    for (const o of await this.orders()) {
      if (o.type !== 'send_code') continue;
      if (noWhatsapp.includes(o.payload.phone)) { await this.result(o.id, false, {}, 'no_whatsapp'); continue; }
      inbox[o.payload.phone] = o.payload.code; await this.result(o.id, true, {});
    }
  }
  // atendente em segundo plano para testes que esperam a resposta do bot de verificação
  autoServe(inbox, opts) {
    this.timer = setInterval(() => { this.serveCodes(inbox, opts).catch(() => {}); }, 40); this.timer.unref();
    return () => clearInterval(this.timer);
  }
}

export async function adminLogin(app, inbox, bot, { totpSecret } = {}) {
  const c = new Client(app);
  const stop = bot.autoServe(inbox);
  try {
    await c.post('/api/admin/auth/request-code', { phone: ADMIN });
    let r = await c.post('/api/admin/auth/verify', { phone: ADMIN, code: inbox[ADMIN] });
    if (r.json.setup_required) {
      const secret = r.json.secret;
      r = await c.post('/api/admin/auth/verify', { phone: ADMIN, code: inbox[ADMIN], totp: totpAt(secret, Date.now()) });
      c.totpSecret = secret;
    } else if (totpSecret) {
      r = await c.post('/api/admin/auth/verify', { phone: ADMIN, code: inbox[ADMIN], totp: totpAt(totpSecret, Date.now()) });
    }
    c.csrf = r.json.csrf;
    c.loginResult = r;
    return c;
  } finally { stop(); }
}

// cria um bot pelo painel (como o dono faria) e devolve o FakeBot
export async function makeBot(app, admin, { name, kind = 'group', capacity } = {}) {
  const r = await admin.post('/api/admin/bots', { name, kind, ...(capacity ? { capacity } : {}) });
  if (r.status !== 200) throw new Error('falha ao criar bot: ' + JSON.stringify(r.json));
  const bot = new FakeBot(app, r.json.credentials); bot.dbId = r.json.bot.id;
  await bot.heartbeat();
  return bot;
}

export async function userLogin(app, inbox, bot, phone) {
  const c = new Client(app);
  const stop = bot.autoServe(inbox);
  try {
    const rc = await c.post('/api/auth/request-code', { phone });
    if (rc.status !== 200) return { client: c, rc };
    const r = await c.post('/api/auth/verify', { phone, code: inbox[phone.replace(/\D/g, '').replace(/^(\d{10,11})$/, '55$1')] });
    c.csrf = r.json.csrf;
    return { client: c, rc, verify: r };
  } finally { stop(); }
}

export const INVITE = (n = 'A') => `https://chat.whatsapp.com/${n.repeat(22).slice(0, 22)}`;

// cria o bot de verificação direto no banco (como o comando de linha faz) e o deixa online
export async function bootVerify(app, name = 'Kick Verify System') {
  const { bot, secret } = app.svc.createBot({ name, kind: 'verify' });
  const fb = new FakeBot(app, { BOT_ID: bot.id, BOT_SECRET: secret });
  await fb.heartbeat();
  return fb;
}
