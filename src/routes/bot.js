import { HttpError } from '../http.js';

export function botRoutes(router, { db }, svc, auth) {
  const { add } = router;
  const touch = (bot, extra = {}) => {
    const info = { ...svc.parse(bot.info), ...extra };
    db.run('UPDATE bots SET last_seen = ?, info = ? WHERE id = ?', svc.now(), JSON.stringify(info), bot.id);
  };
  const pick = (b) => ({
    version: String(b.version ?? '').slice(0, 40), wa_version: String(b.wa_version ?? '').slice(0, 40),
    number: String(b.number ?? '').replace(/\D/g, '').slice(0, 20),
    uptime: Number.isFinite(Number(b.uptime)) ? Number(b.uptime) : undefined,
    groups: Number.isFinite(Number(b.groups)) ? Number(b.groups) : undefined,
    last_error: b.last_error ? String(b.last_error).slice(0, 300) : null,
  });

  add('POST', '/bot/handshake', (ctx) => {
    const bot = auth.authBot(ctx);
    touch(bot, { ...pick(ctx.body), connected_at: svc.now() });
    db.audit(`bot:${bot.id}`, 'handshake', { version: ctx.body.version });
    const st = svc.settings();
    return { ok: true, bot: { id: bot.id, name: bot.name, kind: bot.kind, paused: !!bot.paused }, server_time: svc.now(),
      config: { poll_interval_ms: 5000, heartbeat_interval_ms: 30000, min_members: st.min_members } };
  });

  add('POST', '/bot/heartbeat', (ctx) => {
    const bot = auth.authBot(ctx);
    touch(bot, pick(ctx.body));
    return { ok: true, server_time: svc.now(), paused: !!bot.paused };
  });

  add('GET', '/bot/orders', (ctx) => {
    const bot = auth.authBot(ctx);
    touch(bot);
    return { ok: true, orders: svc.pullOrders(bot, ctx.query.limit) };
  });

  add('POST', '/bot/orders/:id/result', (ctx) => {
    const bot = auth.authBot(ctx);
    const order = db.get('SELECT * FROM orders WHERE id = ? AND bot_id = ?', Number(ctx.params.id), bot.id);
    if (!order) throw new HttpError(404, 'order_not_found', 'Ordem não encontrada');
    if (['done', 'failed'].includes(order.status)) return { ok: true, duplicate: true };
    const ok = ctx.body.ok === true;
    const data = ctx.body.data && typeof ctx.body.data === 'object' ? ctx.body.data : {};
    db.tx(() => svc.handleResult(bot, order, { ok, data, error: ok ? null : String(ctx.body.error || 'unknown').slice(0, 60) }));
    return { ok: true };
  });

  add('POST', '/bot/events', (ctx) => {
    const bot = auth.authBot(ctx);
    const r = db.tx(() => svc.handleEvent(bot, ctx.body));
    return { ok: true, ...r };
  });

  // lista usada pelo bot como cache local ("grupo ativo?")
  add('GET', '/bot/active-groups', (ctx) => {
    const bot = auth.authBot(ctx);
    touch(bot);
    const rows = db.all("SELECT jid, status, expires_at FROM groups WHERE bot_id = ? AND jid IS NOT NULL AND status IN ('active','suspended','pending')", bot.id);
    return { ok: true, active: rows.filter(r => r.status === 'active').map(r => r.jid), suspended: rows.filter(r => r.status === 'suspended').map(r => r.jid), server_time: svc.now() };
  });
}
