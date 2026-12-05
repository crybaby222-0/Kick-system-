import { HttpError } from '../http.js';
import { normalizePhone, randomToken, encrypt, totpVerify, newTotpSecret, cleanText, DAY } from '../util.js';
import { LIVE_STATES } from '../services.js';

const int = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, 'invalid_setting', `${name} deve ser um número inteiro entre ${min} e ${max}`);
  return n;
};
const page = (q) => ({ limit: Math.min(Math.max(Number(q.limit) || 50, 1), 200), offset: Math.max(Number(q.offset) || 0, 0) });
const like = (q) => `%${String(q || '').replace(/[%_\\]/g, '').slice(0, 60)}%`;

export function adminRoutes(router, { db, config, limiter }, svc, auth) {
  const { add } = router;
  const actor = (ctx) => `admin:${ctx.adminPhone}`;

  // ---------- login do dono: código no WhatsApp + TOTP ----------
  add('POST', '/api/admin/auth/request-code', async (ctx) => {
    auth.requireXhr(ctx);
    const phone = normalizePhone(ctx.body.phone);
    if (!limiter.hit(`adm:req:${ctx.ip}`, 10, 3600000)) throw new HttpError(429, 'rate_limited', 'Muitas tentativas.');
    // resposta idêntica para quem não é admin (não revela quais números são administradores)
    if (!phone || !config.adminPhones.includes(phone)) return { ok: true, delivered: true, expires_in: svc.settings().code_ttl_seconds };
    const r = await auth.requestCode({ phone, purpose: 'admin', ip: ctx.ip });
    return { ok: true, ...r };
  });

  add('POST', '/api/admin/auth/verify', (ctx) => {
    auth.requireXhr(ctx);
    const phone = normalizePhone(ctx.body.phone);
    const denied = () => new HttpError(401, 'invalid_credentials', 'Código ou verificação inválidos.');
    if (!limiter.hit(`adm:ver:${ctx.ip}`, 15, 600000)) throw new HttpError(429, 'rate_limited', 'Muitas tentativas. Aguarde alguns minutos.');
    if (!phone || !config.adminPhones.includes(phone)) throw denied();
    const row = auth.checkCode(phone, 'admin', ctx.body.code);
    let adm = db.get('SELECT * FROM admins WHERE phone = ?', phone);
    if (!adm) { db.run('INSERT INTO admins(phone,created_at) VALUES(?,?)', phone, svc.now()); adm = db.get('SELECT * FROM admins WHERE phone = ?', phone); }

    // primeiro acesso: cadastro do aplicativo autenticador (TOTP)
    if (!adm.totp_confirmed) {
      if (!adm.totp_secret) { db.run('UPDATE admins SET totp_secret = ? WHERE phone = ?', newTotpSecret(), phone); adm = db.get('SELECT * FROM admins WHERE phone = ?', phone); }
      if (!ctx.body.totp) {
        return { ok: true, setup_required: true, secret: adm.totp_secret,
          otpauth: `otpauth://totp/KiCk%20Painel:${phone}?secret=${adm.totp_secret}&issuer=KiCk%20Painel` };
      }
      if (!totpVerify(adm.totp_secret, ctx.body.totp, Date.now())) throw denied();
      db.run('UPDATE admins SET totp_confirmed = 1 WHERE phone = ?', phone);
    } else if (!totpVerify(adm.totp_secret, ctx.body.totp, Date.now())) throw denied();

    auth.consumeCode(row);
    const { csrf } = auth.createSession(ctx, { kind: 'admin', adminPhone: phone, days: 0.5 });
    db.audit(`admin:${phone}`, 'login', { ip: ctx.ip });
    return { ok: true, csrf };
  });

  add('POST', '/api/admin/auth/logout', (ctx) => { auth.destroySession(ctx, 'admin'); return { ok: true }; });
  add('GET', '/api/admin/me', (ctx) => { auth.requireAdmin(ctx); return { ok: true, phone: ctx.adminPhone, csrf: ctx.session.csrf }; });

  // ---------- visão geral ----------
  add('GET', '/api/admin/overview', (ctx) => {
    auth.requireAdmin(ctx);
    const byStatus = {};
    for (const r of db.all('SELECT status, COUNT(*) AS n FROM groups GROUP BY status')) byStatus[r.status] = r.n;
    return {
      ok: true,
      users: db.get('SELECT COUNT(*) AS n FROM users').n,
      groups: byStatus,
      bots: svc.listBots({ admin: true }),
      orders_pending: db.get("SELECT COUNT(*) AS n FROM orders WHERE status IN ('pending','sent')").n,
      expiring_24h: db.get("SELECT COUNT(*) AS n FROM groups WHERE status='active' AND expires_at <= ?", svc.now() + DAY).n,
    };
  });

  // ---------- bots ----------
  const credentials = (bot, secret) => ({ PAINEL_URL: config.publicUrl, BOT_ID: bot.id, BOT_SECRET: secret });
  const newSecret = () => 'ksec_' + randomToken(32);

  add('GET', '/api/admin/bots', (ctx) => { auth.requireAdmin(ctx); return { ok: true, bots: svc.listBots({ admin: true }) }; });

  add('POST', '/api/admin/bots', (ctx) => {
    auth.requireAdmin(ctx);
    const name = cleanText(ctx.body.name, 40); const kind = ctx.body.kind;
    if (!name) throw new HttpError(400, 'invalid_name', 'Informe o nome do bot');
    if (!['group', 'verify'].includes(kind)) throw new HttpError(400, 'invalid_kind', 'Tipo deve ser "group" ou "verify"');
    if (db.get('SELECT 1 AS x FROM bots WHERE name = ?', name)) throw new HttpError(409, 'name_taken', 'Já existe um bot com esse nome');
    const phone = ctx.body.phone ? normalizePhone(ctx.body.phone) : null;
    const capacity = ctx.body.capacity != null && kind === 'group' ? int(ctx.body.capacity, 1, 1000, 'capacity') : null;
    const { bot, secret } = svc.createBot({ name, kind, phone, capacity });
    const id = bot.id;
    db.audit(actor(ctx), 'bot_create', { id, name, kind });
    // o segredo só é mostrado agora
    return { ok: true, bot: svc.botView(svc.getBot(id), { admin: true }), credentials: credentials({ id }, secret), note: 'Guarde o BOT_SECRET agora: ele não será mostrado novamente.' };
  });

  const botOr404 = (id) => { const b = svc.getBot(id); if (!b) throw new HttpError(404, 'bot_not_found', 'Bot não encontrado'); return b; };

  add('PATCH', '/api/admin/bots/:id', (ctx) => {
    auth.requireAdmin(ctx);
    const bot = botOr404(ctx.params.id); const b = ctx.body;
    const name = b.name !== undefined ? cleanText(b.name, 40) : bot.name;
    if (!name) throw new HttpError(400, 'invalid_name', 'Nome inválido');
    const clash = db.get('SELECT 1 AS x FROM bots WHERE name = ? AND id <> ?', name, bot.id);
    if (clash) throw new HttpError(409, 'name_taken', 'Já existe um bot com esse nome');
    const phone = b.phone !== undefined ? (b.phone ? normalizePhone(b.phone) : null) : bot.phone;
    const paused = b.paused !== undefined ? (b.paused ? 1 : 0) : bot.paused;
    const capacity = b.capacity !== undefined ? (b.capacity === null ? null : int(b.capacity, 1, 1000, 'capacity')) : bot.capacity;
    db.run('UPDATE bots SET name=?, phone=?, paused=?, capacity=? WHERE id=?', name, phone, paused, capacity, bot.id);
    db.audit(actor(ctx), 'bot_update', { id: bot.id, name, paused, capacity });
    return { ok: true, bot: svc.botView(svc.getBot(bot.id), { admin: true }) };
  });

  add('POST', '/api/admin/bots/:id/rotate', (ctx) => {
    auth.requireAdmin(ctx);
    const bot = botOr404(ctx.params.id); const secret = newSecret();
    db.run('UPDATE bots SET secret_enc = ?, last_seen = NULL WHERE id = ?', encrypt(config.masterKey, secret), bot.id);
    db.audit(actor(ctx), 'bot_rotate', { id: bot.id });
    return { ok: true, credentials: credentials(bot, secret), note: 'A chave anterior foi revogada. Atualize o bot com a nova.' };
  });

  add('DELETE', '/api/admin/bots/:id', (ctx) => {
    auth.requireAdmin(ctx);
    const bot = botOr404(ctx.params.id);
    if (svc.groupCount(bot.id) > 0) throw new HttpError(409, 'bot_has_groups', 'Remova ou mova os grupos deste bot antes de excluí-lo');
    db.run('DELETE FROM orders WHERE bot_id = ?', bot.id);
    db.run('DELETE FROM bots WHERE id = ?', bot.id);
    db.audit(actor(ctx), 'bot_delete', { id: bot.id, name: bot.name });
    return { ok: true };
  });

  // ---------- usuários ----------
  add('GET', '/api/admin/users', (ctx) => {
    auth.requireAdmin(ctx);
    const { limit, offset } = page(ctx.query);
    const rows = ctx.query.q
      ? db.all('SELECT * FROM users WHERE phone LIKE ? ORDER BY id DESC LIMIT ? OFFSET ?', like(ctx.query.q), limit, offset)
      : db.all('SELECT * FROM users ORDER BY id DESC LIMIT ? OFFSET ?', limit, offset);
    return { ok: true, users: rows.map(u => ({ ...u, groups: db.get(`SELECT COUNT(*) AS n FROM groups WHERE user_id = ? AND status IN (${LIVE_STATES.map(() => '?').join(',')})`, u.id, ...LIVE_STATES).n })) };
  });

  add('POST', '/api/admin/users/:id/ban', (ctx) => {
    auth.requireAdmin(ctx);
    const u = db.get('SELECT * FROM users WHERE id = ?', Number(ctx.params.id));
    if (!u) throw new HttpError(404, 'not_found', 'Usuário não encontrado');
    const banned = ctx.body.banned === false ? 0 : 1;
    db.run('UPDATE users SET banned = ?, ban_reason = ? WHERE id = ?', banned, banned ? cleanText(ctx.body.reason, 200) : null, u.id);
    if (banned) db.run("DELETE FROM sessions WHERE kind='user' AND user_id = ?", u.id);
    db.audit(actor(ctx), banned ? 'user_ban' : 'user_unban', { id: u.id, phone: u.phone });
    return { ok: true };
  });

  // banir um número que ainda não tem conta
  add('POST', '/api/admin/ban-phone', (ctx) => {
    auth.requireAdmin(ctx);
    const phone = normalizePhone(ctx.body.phone);
    if (!phone) throw new HttpError(400, 'invalid_phone', 'Número inválido');
    const u = db.get('SELECT id FROM users WHERE phone = ?', phone);
    if (u) db.run('UPDATE users SET banned = 1, ban_reason = ? WHERE id = ?', cleanText(ctx.body.reason, 200), u.id);
    else db.run('INSERT INTO users(phone,created_at,banned,ban_reason) VALUES(?,?,1,?)', phone, svc.now(), cleanText(ctx.body.reason, 200));
    db.run("DELETE FROM sessions WHERE kind='user' AND user_id = (SELECT id FROM users WHERE phone = ?)", phone);
    db.audit(actor(ctx), 'phone_ban', { phone });
    return { ok: true };
  });

  // recuperação de conta: trocar o número
  add('POST', '/api/admin/users/:id/phone', (ctx) => {
    auth.requireAdmin(ctx);
    const u = db.get('SELECT * FROM users WHERE id = ?', Number(ctx.params.id));
    if (!u) throw new HttpError(404, 'not_found', 'Usuário não encontrado');
    const phone = normalizePhone(ctx.body.phone);
    if (!phone) throw new HttpError(400, 'invalid_phone', 'Número inválido');
    if (db.get('SELECT 1 AS x FROM users WHERE phone = ? AND id <> ?', phone, u.id)) throw new HttpError(409, 'phone_taken', 'Esse número já tem outra conta');
    db.tx(() => {
      db.run('UPDATE users SET phone = ? WHERE id = ?', phone, u.id);
      db.run("DELETE FROM sessions WHERE kind='user' AND user_id = ?", u.id);
    });
    db.audit(actor(ctx), 'user_change_phone', { id: u.id, from: u.phone, to: phone });
    return { ok: true };
  });

  // ---------- grupos ----------
  add('GET', '/api/admin/groups', (ctx) => {
    auth.requireAdmin(ctx);
    const { limit, offset } = page(ctx.query);
    const where = []; const p = [];
    if (ctx.query.status) { where.push('g.status = ?'); p.push(String(ctx.query.status)); }
    if (ctx.query.bot) { where.push('g.bot_id = ?'); p.push(String(ctx.query.bot)); }
    if (ctx.query.q) { where.push('(g.name LIKE ? OR g.jid LIKE ? OR u.phone LIKE ?)'); const l = like(ctx.query.q); p.push(l, l, l); }
    const rows = db.all(`SELECT g.*, u.phone AS user_phone FROM groups g JOIN users u ON u.id = g.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY g.id DESC LIMIT ? OFFSET ?`, ...p, limit, offset);
    return { ok: true, groups: rows.map(g => ({ ...svc.groupView(g), user_phone: g.user_phone, jid: g.jid, link: g.link })) };
  });

  const groupOr404 = (id) => { const g = svc.getGroup(Number(id)); if (!g) throw new HttpError(404, 'not_found', 'Grupo não encontrado'); return g; };

  add('POST', '/api/admin/groups/:id/extend', (ctx) => {
    auth.requireAdmin(ctx);
    const g = groupOr404(ctx.params.id);
    if (!['active', 'suspended'].includes(g.status)) throw new HttpError(409, 'invalid_state', 'Só grupos ativos ou suspensos podem ser estendidos');
    const days = int(ctx.body.days ?? svc.settings().duration_days, 1, 365, 'days');
    const g2 = db.tx(() => svc.extend(g, days, actor(ctx)));
    db.audit(actor(ctx), 'group_extend', { id: g.id, days });
    return { ok: true, group: svc.groupView(g2) };
  });
  add('POST', '/api/admin/groups/:id/suspend', (ctx) => {
    auth.requireAdmin(ctx);
    db.tx(() => svc.suspend(groupOr404(ctx.params.id), 'Suspenso pelo administrador'));
    db.audit(actor(ctx), 'group_suspend', { id: Number(ctx.params.id) });
    return { ok: true };
  });
  add('POST', '/api/admin/groups/:id/remove', (ctx) => {
    auth.requireAdmin(ctx);
    db.tx(() => svc.removeGroup(groupOr404(ctx.params.id), 'Removido pelo administrador'));
    db.audit(actor(ctx), 'group_remove', { id: Number(ctx.params.id) });
    return { ok: true };
  });
  add('POST', '/api/admin/groups/:id/ban', (ctx) => {
    auth.requireAdmin(ctx);
    const g = groupOr404(ctx.params.id);
    db.tx(() => {
      if (LIVE_STATES.includes(g.status)) svc.removeGroup(g, 'Grupo banido');
      if (g.jid) db.run('INSERT OR REPLACE INTO banned_groups(jid,reason,at) VALUES(?,?,?)', g.jid, cleanText(ctx.body.reason, 200), svc.now());
    });
    db.audit(actor(ctx), 'group_ban', { id: g.id, jid: g.jid });
    return { ok: true, banned_jid: g.jid || null };
  });

  // ---------- configurações ----------
  add('GET', '/api/admin/settings', (ctx) => { auth.requireAdmin(ctx); return { ok: true, settings: svc.settings() }; });

  add('PUT', '/api/admin/settings', (ctx) => {
    auth.requireAdmin(ctx);
    const b = ctx.body; const upd = {};
    const nums = {
      min_members: [1, 1000], duration_days: [1, 365], grace_days: [0, 60], renew_window_days: [0, 60], warn_before_hours: [1, 240],
      bot_capacity_default: [1, 1000], max_groups_per_user: [1, 100], code_ttl_seconds: [60, 1800], code_max_attempts: [1, 20],
      code_limit_per_phone_hour: [1, 50], code_limit_per_ip_hour: [1, 200], session_days: [1, 90],
    };
    for (const [k, [lo, hi]] of Object.entries(nums)) if (b[k] !== undefined) upd[k] = int(b[k], lo, hi, k);
    if (b.donation !== undefined) {
      const d = b.donation || {};
      const link = cleanText(d.link, 300);
      if (link && !/^https?:\/\/\S+$/i.test(link) && /\s/.test(link)) throw new HttpError(400, 'invalid_link', 'O link ou a chave Pix não pode ter espaços.');
      upd.donation = { enabled: !!d.enabled, text: cleanText(d.text, 400), link, show_panel: d.show_panel !== false, show_warning: d.show_warning !== false, show_renew: !!d.show_renew };
      if (upd.donation.enabled && !upd.donation.text) throw new HttpError(400, 'invalid_donation', 'Escreva o texto da mensagem de doação.');
    }
    db.tx(() => { for (const [k, v] of Object.entries(upd)) db.setSetting(k, v); });
    db.audit(actor(ctx), 'settings_update', upd);
    return { ok: true, settings: svc.settings() };
  });

  // pré-visualização da mensagem de doação
  add('POST', '/api/admin/donation/preview', (ctx) => {
    auth.requireAdmin(ctx);
    const d = ctx.body || {};
    const text = cleanText(d.text, 400); const link = cleanText(d.link, 300);
    return { ok: true, preview: text ? `💜 ${text}${link ? `\n${link}` : ''}` : '' };
  });

  // ---------- aviso geral, auditoria ----------
  add('POST', '/api/admin/broadcast', (ctx) => {
    auth.requireAdmin(ctx);
    const text = cleanText(ctx.body.text, 700);
    if (!text) throw new HttpError(400, 'invalid_text', 'Escreva a mensagem');
    const groups = db.all("SELECT * FROM groups WHERE status = 'active' AND jid IS NOT NULL");
    db.tx(() => { for (const g of groups) svc.createOrder(g.bot_id, 'notice', { jid: g.jid, text: `📢 *KiCk Bot*\n${text}` }, { groupId: g.id }); });
    db.audit(actor(ctx), 'broadcast', { groups: groups.length });
    return { ok: true, queued: groups.length };
  });

  add('GET', '/api/admin/audit', (ctx) => {
    auth.requireAdmin(ctx);
    const { limit, offset } = page(ctx.query);
    return { ok: true, entries: db.all('SELECT * FROM audit ORDER BY id DESC LIMIT ? OFFSET ?', limit, offset).map(r => ({ ...r, detail: svc.parse(r.detail) })) };
  });

  add('GET', '/api/admin/orders', (ctx) => {
    auth.requireAdmin(ctx);
    const { limit, offset } = page(ctx.query);
    const rows = db.all("SELECT id,bot_id,type,group_id,status,attempts,result,created_at,done_at FROM orders ORDER BY id DESC LIMIT ? OFFSET ?", limit, offset);
    return { ok: true, orders: rows.map(o => ({ ...o, result: svc.parse(o.result, null) })) };
  });

  // execução manual do agendador
  add('POST', '/api/admin/tick', (ctx) => { auth.requireAdmin(ctx); return { ok: true, ...svc.tick() }; });
}
