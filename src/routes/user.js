import { HttpError } from '../http.js';
import { normalizePhone } from '../util.js';
import { INVITE_RE, LIVE_STATES } from '../services.js';

export function userRoutes(router, { db, config, limiter }, svc, auth) {
  const { add } = router;

  // ---------- público ----------
  add('GET', '/api/status', () => ({
    ok: true,
    time: svc.now(),
    bots: svc.listBots().map(b => ({ id: b.id, name: b.name, kind: b.kind, online: b.online, paused: b.paused, groups: b.groups, capacity: b.capacity, available: b.available })),
    verify_online: !!svc.verifyBot(),
  }));

  add('GET', '/api/config', () => {
    const st = svc.settings(); const d = st.donation || {};
    return {
      ok: true, min_members: st.min_members, duration_days: st.duration_days, grace_days: st.grace_days, renew_window_days: st.renew_window_days,
      donation: d.enabled && d.text && d.show_panel ? { text: d.text, link: d.link || '' } : null,
    };
  });

  // ---------- login por número ----------
  add('POST', '/api/auth/request-code', async (ctx) => {
    auth.requireXhr(ctx);
    const phone = normalizePhone(ctx.body.phone);
    if (!phone) throw new HttpError(400, 'invalid_phone', 'Número inválido. Use DDI + DDD + número.');
    const u = db.get('SELECT banned FROM users WHERE phone = ?', phone);
    if (u?.banned) throw new HttpError(403, 'banned', 'Este número está bloqueado. Fale com o suporte.');
    const r = await auth.requestCode({ phone, purpose: 'user', ip: ctx.ip });
    return { ok: true, ...r };
  });

  add('POST', '/api/auth/verify', (ctx) => {
    auth.requireXhr(ctx);
    const phone = normalizePhone(ctx.body.phone);
    if (!phone) throw new HttpError(400, 'invalid_phone', 'Número inválido.');
    if (!limiter.hit(`verify:ip:${ctx.ip}`, 20, 600000)) throw new HttpError(429, 'rate_limited', 'Muitas tentativas. Aguarde alguns minutos.');
    const row = auth.checkCode(phone, 'user', ctx.body.code);
    const t = svc.now();
    let user = db.get('SELECT * FROM users WHERE phone = ?', phone);
    if (user?.banned) throw new HttpError(403, 'banned', 'Este número está bloqueado. Fale com o suporte.');
    auth.consumeCode(row);
    if (!user) {
      const r = db.run('INSERT INTO users(phone,created_at,last_login) VALUES(?,?,?)', phone, t, t);
      user = db.get('SELECT * FROM users WHERE id = ?', Number(r.lastInsertRowid));
    } else db.run('UPDATE users SET last_login = ? WHERE id = ?', t, user.id);
    const { csrf } = auth.createSession(ctx, { kind: 'user', userId: user.id, days: svc.settings().session_days });
    return { ok: true, csrf, user: { id: user.id, phone: user.phone } };
  });

  add('POST', '/api/auth/logout', (ctx) => { auth.destroySession(ctx, 'user'); return { ok: true }; });
  add('POST', '/api/auth/logout-all', (ctx) => {
    const user = auth.requireUser(ctx);
    db.run("DELETE FROM sessions WHERE kind = 'user' AND user_id = ?", user.id);
    auth.destroySession(ctx, 'user');
    return { ok: true };
  });

  add('GET', '/api/me', (ctx) => {
    const user = auth.requireUser(ctx);
    const n = db.get(`SELECT COUNT(*) AS n FROM groups WHERE user_id = ? AND status IN (${LIVE_STATES.map(() => '?').join(',')})`, user.id, ...LIVE_STATES).n;
    return { ok: true, user: { id: user.id, phone: user.phone, created_at: user.created_at }, groups: n, csrf: ctx.session.csrf };
  });

  // ---------- grupos ----------
  add('GET', '/api/bots', (ctx) => {
    auth.requireUser(ctx);
    return { ok: true, bots: svc.listBots().filter(b => b.kind === 'group').map(({ id, name, online, paused, groups, capacity, available }) => ({ id, name, online, paused, groups, capacity, available })) };
  });

  add('GET', '/api/groups', (ctx) => {
    const user = auth.requireUser(ctx);
    const rows = db.all("SELECT * FROM groups WHERE user_id = ? AND status <> 'removed' ORDER BY id DESC", user.id);
    return { ok: true, groups: rows.map(svc.groupView) };
  });

  add('GET', '/api/groups/:id', (ctx) => {
    const user = auth.requireUser(ctx);
    const g = svc.getGroup(Number(ctx.params.id));
    if (!g || g.user_id !== user.id) throw new HttpError(404, 'not_found', 'Grupo não encontrado');
    return { ok: true, group: svc.groupView(g) };
  });

  add('POST', '/api/groups', (ctx) => {
    const user = auth.requireUser(ctx);
    const st = svc.settings();
    if (!limiter.hit(`grp:${user.id}`, 10, 3600000)) throw new HttpError(429, 'rate_limited', 'Muitas tentativas de registro. Aguarde um pouco.');
    const m = INVITE_RE.exec(String(ctx.body.link || '').trim());
    if (!m) throw new HttpError(400, 'invalid_link', 'Cole um link de convite válido (chat.whatsapp.com/...).');
    const code = m[1];
    const mine = db.get(`SELECT COUNT(*) AS n FROM groups WHERE user_id = ? AND status IN (${LIVE_STATES.map(() => '?').join(',')})`, user.id, ...LIVE_STATES).n;
    if (mine >= st.max_groups_per_user) throw new HttpError(409, 'limit_reached', `Limite de ${st.max_groups_per_user} grupos por conta atingido.`);
    const dup = db.get(`SELECT id FROM groups WHERE invite_code = ? AND status IN (${LIVE_STATES.map(() => '?').join(',')})`, code, ...LIVE_STATES);
    if (dup) throw new HttpError(409, 'already_registered', 'Este grupo já está registrado.');
    const bot = svc.chooseBot(ctx.body.bot);
    const id = db.tx(() => {
      const r = db.run("INSERT INTO groups(user_id,link,invite_code,bot_id,status,created_at) VALUES(?,?,?,?,'validating',?)",
        user.id, `https://chat.whatsapp.com/${code}`, code, bot.id, svc.now());
      const gid = Number(r.lastInsertRowid);
      svc.createOrder(bot.id, 'invite_info', { code }, { groupId: gid, ttlMs: 10 * 60000 });
      return gid;
    });
    return { ok: true, group: svc.groupView(svc.getGroup(id)) };
  });

  add('POST', '/api/groups/:id/renew', (ctx) => {
    const user = auth.requireUser(ctx);
    const g = svc.getGroup(Number(ctx.params.id));
    if (!g || g.user_id !== user.id) throw new HttpError(404, 'not_found', 'Grupo não encontrado');
    const g2 = db.tx(() => svc.renewGroup(g, `user:${user.id}`));
    return { ok: true, group: svc.groupView(g2) };
  });

  add('DELETE', '/api/groups/:id', (ctx) => {
    const user = auth.requireUser(ctx);
    const g = svc.getGroup(Number(ctx.params.id));
    if (!g || g.user_id !== user.id) throw new HttpError(404, 'not_found', 'Grupo não encontrado');
    db.tx(() => svc.removeGroup(g, 'Removido pelo usuário'));
    return { ok: true };
  });
}
