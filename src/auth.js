import crypto from 'node:crypto';
import { HttpError, cookieString } from './http.js';
import { sha256, randomToken, randomCode, safeEqual, decrypt, DAY } from './util.js';

export const COOKIE = { user: 'kick_sess', admin: 'kick_admin', csrf: 'kick_csrf', adminCsrf: 'kick_acsrf' };

export function makeAuth(deps, svc) {
  const { db, config, limiter } = deps;
  const now = () => deps.now();

  const codeHash = (phone, code) => sha256(`${phone}:${code}:${config.masterKey}`);

  // Exige cabeçalho personalizado nos endpoints de login: bloqueia formulários de outros sites.
  function requireXhr(ctx) {
    if (ctx.req.headers['x-requested-with'] !== 'kick') throw new HttpError(400, 'bad_request', 'Requisição inválida');
  }

  // ---------- códigos por WhatsApp ----------
  async function requestCode({ phone, purpose, ip }) {
    const st = svc.settings(); const t = now();
    const last = db.get('SELECT created_at FROM codes WHERE phone = ? AND purpose = ? ORDER BY id DESC LIMIT 1', phone, purpose);
    if (last && t - last.created_at < 30000) throw new HttpError(429, 'too_soon', 'Aguarde 30 segundos para pedir outro código.');

    if (!limiter.hit(`code:ip:${ip}`, st.code_limit_per_ip_hour, 3600000, t))
      throw new HttpError(429, 'rate_limited', 'Muitas tentativas. Tente novamente mais tarde.');
    if (!limiter.hit(`code:phone:${purpose}:${phone}`, st.code_limit_per_phone_hour, 3600000, t))
      throw new HttpError(429, 'rate_limited', 'Limite de códigos atingido para este número. Tente novamente em 1 hora.');
    const bot = svc.verifyBot();
    if (!bot) throw new HttpError(503, 'verify_offline', 'O login por celular está indisponível no momento. Tente em alguns minutos.');

    const code = randomCode();
    db.run('UPDATE codes SET used = 1 WHERE phone = ? AND purpose = ? AND used = 0', phone, purpose);
    const r = db.run('INSERT INTO codes(phone,purpose,hash,created_at,expires_at) VALUES(?,?,?,?,?)',
      phone, purpose, codeHash(phone, code), t, t + st.code_ttl_seconds * 1000);
    const codeId = Number(r.lastInsertRowid);
    const text = `🔐 *KiCk* — seu código de acesso: *${code}*\nVálido por ${Math.round(st.code_ttl_seconds / 60)} minutos. Não compartilhe com ninguém.`;
    const orderId = svc.createOrder(bot.id, 'send_code', { phone, code, text }, { ttlMs: st.code_ttl_seconds * 1000 });

    // aguarda a confirmação de envio para dar uma resposta real ao usuário
    const deadline = Date.now() + config.codeWaitMs;
    while (Date.now() < deadline) {
      const o = db.get('SELECT status, result FROM orders WHERE id = ?', orderId);
      if (o.status === 'done') return { delivered: true, expires_in: st.code_ttl_seconds };
      if (o.status === 'failed') {
        db.run('UPDATE codes SET used = 1 WHERE id = ?', codeId);
        const err = svc.parse(o.result).error;
        if (err === 'no_whatsapp') throw new HttpError(422, 'no_whatsapp', 'Este número não tem WhatsApp.');
        throw new HttpError(502, 'send_failed', 'Não foi possível enviar o código. Tente novamente.');
      }
      await new Promise(r2 => setTimeout(r2, 50));
    }
    return { delivered: false, expires_in: st.code_ttl_seconds };
  }

  function checkCode(phone, purpose, code) {
    const st = svc.settings(); const t = now();
    const row = db.get('SELECT * FROM codes WHERE phone = ? AND purpose = ? AND used = 0 AND expires_at > ? ORDER BY id DESC LIMIT 1', phone, purpose, t);
    const invalid = () => new HttpError(401, 'invalid_code', 'Código inválido ou expirado.');
    if (!row) throw invalid();
    const attempts = row.attempts + 1;
    db.run('UPDATE codes SET attempts = ? WHERE id = ?', attempts, row.id);
    if (attempts > st.code_max_attempts) { db.run('UPDATE codes SET used = 1 WHERE id = ?', row.id); throw invalid(); }
    if (!safeEqual(row.hash, codeHash(phone, String(code ?? '').replace(/\D/g, '')))) throw invalid();
    return row;
  }
  const consumeCode = (row) => db.run('UPDATE codes SET used = 1 WHERE id = ?', row.id);

  // ---------- sessões ----------
  function createSession(ctx, { kind, userId = null, adminPhone = null, days }) {
    const token = randomToken(32); const csrf = randomToken(18); const t = now();
    db.run('INSERT INTO sessions(token_hash,kind,user_id,admin_phone,csrf,created_at,expires_at,ip) VALUES(?,?,?,?,?,?,?,?)',
      sha256(token), kind, userId, adminPhone, csrf, t, t + days * DAY, ctx.ip);
    const [sc, cc] = kind === 'admin' ? [COOKIE.admin, COOKIE.adminCsrf] : [COOKIE.user, COOKIE.csrf];
    const sameSite = kind === 'admin' ? 'Strict' : 'Lax';
    const maxAgeSec = Math.round(days * DAY / 1000);
    ctx.setCookie(cookieString(sc, token, { maxAgeSec, httpOnly: true, sameSite, secure: config.cookieSecure }));
    ctx.setCookie(cookieString(cc, csrf, { maxAgeSec, httpOnly: false, sameSite, secure: config.cookieSecure }));
    return { csrf };
  }

  function readSession(ctx, kind) {
    const name = kind === 'admin' ? COOKIE.admin : COOKIE.user;
    const token = ctx.cookies[name];
    if (!token) throw new HttpError(401, 'unauthorized', 'Faça login para continuar.');
    const s = db.get('SELECT * FROM sessions WHERE token_hash = ? AND kind = ?', sha256(token), kind);
    if (!s || s.expires_at < now()) throw new HttpError(401, 'unauthorized', 'Sessão expirada. Faça login novamente.');
    if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') {
      const h = ctx.req.headers['x-csrf-token'];
      if (!h || !safeEqual(h, s.csrf)) throw new HttpError(403, 'csrf', 'Requisição bloqueada (CSRF).');
    }
    return s;
  }

  function requireUser(ctx) {
    const s = readSession(ctx, 'user');
    const user = db.get('SELECT * FROM users WHERE id = ?', s.user_id);
    if (!user) throw new HttpError(401, 'unauthorized', 'Faça login para continuar.');
    if (user.banned) throw new HttpError(403, 'banned', 'Esta conta está bloqueada. Fale com o suporte.');
    ctx.session = s; ctx.user = user;
    return user;
  }
  function requireAdmin(ctx) {
    const s = readSession(ctx, 'admin');
    if (!config.adminPhones.includes(s.admin_phone)) throw new HttpError(403, 'forbidden', 'Acesso negado.');
    ctx.session = s; ctx.adminPhone = s.admin_phone;
    return s.admin_phone;
  }
  function destroySession(ctx, kind) {
    const name = kind === 'admin' ? COOKIE.admin : COOKIE.user;
    const cname = kind === 'admin' ? COOKIE.adminCsrf : COOKIE.csrf;
    if (ctx.cookies[name]) db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(ctx.cookies[name]));
    for (const n of [name, cname]) ctx.setCookie(cookieString(n, '', { maxAgeSec: 0, httpOnly: n === name, secure: config.cookieSecure }));
  }

  // ---------- autenticação dos bots (HMAC) ----------
  const seen = new Map(); // anti-replay
  function botSecret(bot) { return decrypt(config.masterKey, bot.secret_enc); }
  function signBot(secret, { ts, method, pathWithQuery, rawBody }) {
    return crypto.createHmac('sha256', secret).update(`${ts}\n${method}\n${pathWithQuery}\n${sha256(rawBody)}`).digest('hex');
  }
  function authBot(ctx) {
    const h = ctx.req.headers;
    const id = String(h['x-bot-id'] || ''); const ts = Number(h['x-ts']); const sig = String(h['x-sig'] || '');
    const bad = () => new HttpError(401, 'bad_signature', 'Assinatura inválida');
    if (!id || !Number.isFinite(ts) || !/^[0-9a-f]{64}$/.test(sig)) throw bad();
    const t = Date.now();
    if (Math.abs(t - ts) > 60000) throw new HttpError(401, 'stale_timestamp', 'Relógio fora de sincronia ou requisição antiga', { server_time: t });
    if (!limiter.hit(`bot:${id}:${ctx.ip}`, 600, 60000)) throw new HttpError(429, 'rate_limited', 'Muitas requisições');
    const bot = svc.getBot(id);
    if (!bot) throw bad();
    const expected = signBot(botSecret(bot), { ts, method: ctx.req.method, pathWithQuery: ctx.pathWithQuery, rawBody: ctx.rawBody });
    if (!safeEqual(expected, sig)) throw bad();
    if (seen.has(sig)) throw new HttpError(401, 'replay', 'Requisição repetida');
    seen.set(sig, t);
    if (seen.size > 5000) for (const [k, v] of seen) if (t - v > 120000) seen.delete(k);
    ctx.bot = bot;
    return bot;
  }

  return { requestCode, checkCode, consumeCode, createSession, requireUser, requireAdmin, destroySession, requireXhr, authBot, signBot, botSecret, codeHash };
}
