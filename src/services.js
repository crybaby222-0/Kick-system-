import { DAY, sha256, randomToken, encrypt } from './util.js';
import { HttpError } from './http.js';

export const LIVE_STATES = ['validating', 'joining', 'pending', 'active', 'suspended'];
export const INVITE_RE = /^(?:https?:\/\/)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]{18,30})(?:[/?#].*)?$/i;

export function makeServices(deps) {
  const { db, config } = deps;
  const now = () => deps.now();
  const settings = () => db.getSettings();
  const parse = (s, d = {}) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

  // ---------- bots ----------
  const getBot = (id) => db.get('SELECT * FROM bots WHERE id = ?', id);
  const isOnline = (bot) => !!bot?.last_seen && now() - bot.last_seen < config.botOfflineMs;
  const capacityOf = (bot) => bot.capacity ?? settings().bot_capacity_default;
  const groupCount = (botId) =>
    db.get(`SELECT COUNT(*) AS n FROM groups WHERE bot_id = ? AND status IN (${LIVE_STATES.map(() => '?').join(',')})`, botId, ...LIVE_STATES).n;

  function botView(bot, { admin = false } = {}) {
    const info = parse(bot.info);
    const used = bot.kind === 'group' ? groupCount(bot.id) : 0;
    const cap = bot.kind === 'group' ? capacityOf(bot) : null;
    const online = isOnline(bot);
    const v = {
      id: bot.id, name: bot.name, kind: bot.kind, online, paused: !!bot.paused,
      groups: used, capacity: cap,
      available: bot.kind === 'group' && online && !bot.paused && used < cap,
      last_seen: bot.last_seen,
    };
    if (admin) Object.assign(v, { phone: bot.phone, info, created_at: bot.created_at });
    return v;
  }
  const listBots = (opts) => db.all('SELECT * FROM bots ORDER BY kind, name').map(b => botView(b, opts));

  function chooseBot(requested) {
    if (!requested || requested === 'auto') {
      const c = db.all("SELECT * FROM bots WHERE kind = 'group'").map(b => botView(b)).filter(b => b.available)
        .sort((a, b) => a.groups - b.groups || a.name.localeCompare(b.name));
      if (!c.length) throw new HttpError(503, 'no_bot_available', 'Nenhum bot disponível no momento. Tente novamente mais tarde.');
      return getBot(c[0].id);
    }
    const bot = getBot(requested);
    if (!bot || bot.kind !== 'group') throw new HttpError(404, 'bot_not_found', 'Bot não encontrado');
    const v = botView(bot);
    if (bot.paused) throw new HttpError(409, 'bot_paused', 'Este bot não está aceitando novos grupos');
    if (!v.online) throw new HttpError(409, 'bot_offline', 'Este bot está offline no momento');
    if (v.groups >= v.capacity) throw new HttpError(409, 'bot_full', 'Este bot está lotado');
    return bot;
  }
  const verifyBot = () => {
    const bots = db.all("SELECT * FROM bots WHERE kind = 'verify' AND paused = 0");
    return bots.filter(isOnline).sort((a, b) => b.last_seen - a.last_seen)[0] || null;
  };

  function createBot({ name, kind, phone = null, capacity = null }) {
    if (!config.masterKey) throw new HttpError(500, 'no_master_key', 'PANEL_MASTER_KEY não configurada');
    const id = 'bot_' + randomToken(6).replace(/[^A-Za-z0-9]/g, 'x');
    const secret = 'ksec_' + randomToken(32);
    db.run('INSERT INTO bots(id,name,phone,kind,secret_enc,capacity,created_at) VALUES(?,?,?,?,?,?,?)', id, name, phone, kind, encrypt(config.masterKey, secret), capacity, now());
    return { bot: getBot(id), secret };
  }

  // ---------- ordens ----------
  function createOrder(botId, type, payload, { groupId = null, ttlMs = null } = {}) {
    const t = now();
    const r = db.run(
      'INSERT INTO orders(bot_id,type,payload,group_id,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
      botId, type, JSON.stringify(payload), groupId, 'pending', t, ttlMs ? t + ttlMs : null);
    return Number(r.lastInsertRowid);
  }

  // Entrega ordens pendentes (e reentrega as "enviadas" sem resposta após 60 s, até 3 tentativas)
  function pullOrders(bot, limit = 20) {
    const t = now();
    db.run("UPDATE orders SET status='failed', result=?, done_at=? WHERE bot_id=? AND status IN ('pending','sent') AND expires_at IS NOT NULL AND expires_at < ?",
      JSON.stringify({ error: 'expired' }), t, bot.id, t);
    db.run("UPDATE orders SET status='failed', result=?, done_at=? WHERE bot_id=? AND status='sent' AND attempts >= 3 AND sent_at < ?",
      JSON.stringify({ error: 'no_response' }), t, bot.id, t - 60000);
    const rows = db.all(
      `SELECT * FROM orders WHERE bot_id = ? AND (status = 'pending' OR (status = 'sent' AND sent_at < ? AND attempts < 3))
       ORDER BY id LIMIT ?`, bot.id, t - 60000, Math.min(Math.max(Number(limit) || 20, 1), 50));
    for (const o of rows) db.run("UPDATE orders SET status='sent', sent_at=?, attempts=attempts+1 WHERE id=?", t, o.id);
    return rows.map(o => ({ id: o.id, type: o.type, payload: parse(o.payload), group_id: o.group_id, attempts: o.attempts + 1 }));
  }

  // ---------- grupos ----------
  const getGroup = (id) => db.get('SELECT * FROM groups WHERE id = ?', id);

  function groupView(g) {
    const bot = getBot(g.bot_id);
    const t = now(); const st = settings();
    const daysLeft = g.expires_at ? Math.ceil((g.expires_at - t) / DAY) : null;
    const canRenew = ['active', 'suspended'].includes(g.status) && !!g.expires_at &&
      (t >= g.expires_at - st.renew_window_days * DAY);
    return {
      id: g.id, name: g.name, size: g.size, status: g.status, reason: g.reason,
      bot: bot ? { id: bot.id, name: bot.name, online: isOnline(bot) } : null,
      created_at: g.created_at, activated_at: g.activated_at, expires_at: g.expires_at,
      days_left: daysLeft, can_renew: canRenew,
      renew_from: g.expires_at ? g.expires_at - st.renew_window_days * DAY : null,
      grace_until: g.status === 'suspended' && g.expires_at ? g.expires_at + st.grace_days * DAY : null,
    };
  }

  const donationBlock = (kind) => {
    const d = settings().donation || {};
    if (!d.enabled || !d.text) return '';
    const show = { warning: d.show_warning, renew: d.show_renew, panel: d.show_panel }[kind];
    if (!show) return '';
    return `\n\n💜 ${d.text}${d.link ? `\n${d.link}` : ''}`;
  };
  const fmtDate = (ms) => new Date(ms).toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' });
  function noticeText(kind, g) {
    const st = settings(); const url = config.publicUrl;
    if (kind === 'warning') return `⏰ *KiCk Bot*\nO prazo do bot neste grupo vence amanhã (${fmtDate(g.expires_at)}). Renovar é grátis: ${url}${donationBlock('warning')}`;
    if (kind === 'expired') return `⛔ *KiCk Bot*\nO prazo deste grupo expirou e os comandos foram pausados. Renove (é grátis) em até ${st.grace_days} dias para voltar sem novo convite: ${url}`;
    if (kind === 'renewed') return `✅ *KiCk Bot*\nPrazo renovado! O bot segue ativo neste grupo até ${fmtDate(g.expires_at)}.${donationBlock('renew')}`;
    return '';
  }
  const sendNotice = (g, kind) => g.jid && createOrder(g.bot_id, 'notice', { jid: g.jid, text: noticeText(kind, g) }, { groupId: g.id });

  function activate(g, jid, name) {
    const t = now(); const st = settings();
    db.run("UPDATE groups SET status='active', jid=COALESCE(?,jid), name=COALESCE(?,name), activated_at=?, expires_at=?, reason=NULL, warned_for=NULL WHERE id=?",
      jid || null, name || null, t, t + st.duration_days * DAY, g.id);
    db.run('INSERT INTO renewals(group_id,at,actor,days) VALUES(?,?,?,?)', g.id, t, 'ativação', st.duration_days);
  }

  function renewGroup(g, actor) {
    const st = settings(); const t = now();
    if (!['active', 'suspended'].includes(g.status) || !g.expires_at) throw new HttpError(409, 'not_renewable', 'Este grupo não pode ser renovado agora');
    if (actor.startsWith('user') && t < g.expires_at - st.renew_window_days * DAY)
      throw new HttpError(409, 'too_early', `A renovação abre ${st.renew_window_days} dias antes do vencimento`);
    return extend(g, st.duration_days, actor);
  }

  function extend(g, days, actor) {
    const t = now();
    const base = Math.max(t, g.expires_at || t);
    const exp = base + days * DAY;
    const wasSuspended = g.status === 'suspended';
    db.run("UPDATE groups SET expires_at=?, status=CASE WHEN status='suspended' THEN 'active' ELSE status END, suspended_at=NULL, warned_for=NULL, reason=NULL WHERE id=?", exp, g.id);
    db.run('INSERT INTO renewals(group_id,at,actor,days) VALUES(?,?,?,?)', g.id, t, actor, days);
    const g2 = getGroup(g.id);
    if (wasSuspended && g2.jid) createOrder(g2.bot_id, 'resume', { jid: g2.jid }, { groupId: g2.id });
    sendNotice(g2, 'renewed');
    return g2;
  }

  function suspend(g, reason) {
    if (g.status !== 'active') throw new HttpError(409, 'invalid_state', 'Só grupos ativos podem ser suspensos');
    db.run("UPDATE groups SET status='suspended', suspended_at=?, reason=? WHERE id=?", now(), reason || null, g.id);
    if (g.jid) createOrder(g.bot_id, 'suspend', { jid: g.jid }, { groupId: g.id });
  }

  function removeGroup(g, reason) {
    if (!LIVE_STATES.includes(g.status)) throw new HttpError(409, 'invalid_state', 'Grupo já removido');
    db.run("UPDATE groups SET status='removed', removed_at=?, reason=? WHERE id=?", now(), reason || null, g.id);
    if (g.jid && ['active', 'suspended', 'pending'].includes(g.status)) createOrder(g.bot_id, 'leave', { jid: g.jid }, { groupId: g.id });
  }

  // ---------- resultado de ordens ----------
  function handleResult(bot, order, { ok, data = {}, error = null }) {
    const t = now();
    db.run('UPDATE orders SET status=?, result=?, done_at=? WHERE id=?', ok ? 'done' : 'failed', JSON.stringify({ data, error }), t, order.id);
    const payload = parse(order.payload);
    if (order.type === 'send_code') {
      // o código em texto puro não deve ficar guardado depois de entregue
      db.run('UPDATE orders SET payload=? WHERE id=?', JSON.stringify({ phone: payload.phone }), order.id);
      return;
    }
    const g = order.group_id ? getGroup(order.group_id) : null;
    if (!g) return;

    if (order.type === 'invite_info' && g.status === 'validating') {
      if (!ok) return fail(g, 'rejected', mapError(error));
      const size = Number(data.size);
      if (!Number.isFinite(size)) return fail(g, 'failed', 'Não foi possível ler os dados do grupo');
      db.run('UPDATE groups SET name=?, size=?, jid=? WHERE id=?', String(data.name || '').slice(0, 120), size, data.jid || null, g.id);
      const min = settings().min_members;
      if (size < min) return fail(g, 'rejected', `O grupo precisa ter pelo menos ${min} participantes (tem ${size}).`);
      if (data.jid) {
        if (db.get('SELECT 1 AS x FROM banned_groups WHERE jid = ?', data.jid)) return fail(g, 'rejected', 'Este grupo não pode ser registrado.');
        const dup = db.get(`SELECT id FROM groups WHERE jid = ? AND id <> ? AND status IN (${LIVE_STATES.map(() => '?').join(',')})`, data.jid, g.id, ...LIVE_STATES);
        if (dup) return fail(g, 'rejected', 'Este grupo já está registrado.');
      }
      db.run("UPDATE groups SET status='joining' WHERE id=?", g.id);
      createOrder(g.bot_id, 'join', { code: g.invite_code }, { groupId: g.id });
      return;
    }
    if (order.type === 'join' && g.status === 'joining') {
      if (!ok) return fail(g, 'failed', mapError(error));
      if (data.pending) { db.run("UPDATE groups SET status='pending', jid=COALESCE(?,jid) WHERE id=?", data.jid || null, g.id); return; }
      activate(g, data.jid, data.name);
      return;
    }
    if (order.type === 'leave' && !ok) { db.run('UPDATE groups SET reason=? WHERE id=?', 'Falha ao sair: ' + mapError(error), g.id); }
  }
  function fail(g, status, reason) { db.run('UPDATE groups SET status=?, reason=? WHERE id=?', status, reason, g.id); }
  const ERRORS = {
    invalid_link: 'Link de convite inválido.', expired_link: 'O link de convite expirou ou foi revogado.',
    already_in: 'O bot já está neste grupo.', not_allowed: 'O grupo não permite a entrada do bot.',
    group_full: 'O grupo está cheio.', timeout: 'O bot demorou para responder. Tente novamente.',
  };
  const mapError = (e) => ERRORS[e] || 'Não foi possível concluir. Tente novamente.';

  // eventos enviados espontaneamente pelo bot
  function handleEvent(bot, ev) {
    const jid = String(ev.jid || '');
    if (!jid) throw new HttpError(400, 'invalid_event', 'jid obrigatório');
    const g = db.get(`SELECT * FROM groups WHERE bot_id = ? AND jid = ? AND status IN (${LIVE_STATES.map(() => '?').join(',')}) ORDER BY id DESC`, bot.id, jid, ...LIVE_STATES);
    if (!g) return { matched: false };
    if (ev.type === 'joined' && g.status === 'pending') { activate(g, jid, ev.name); return { matched: true }; }
    if (ev.type === 'removed' || ev.type === 'left') {
      db.run("UPDATE groups SET status='removed', removed_at=?, reason=? WHERE id=?", now(), 'O bot saiu ou foi removido do grupo', g.id);
      return { matched: true };
    }
    return { matched: false };
  }

  // ---------- agendador ----------
  function tick() {
    const t = now(); const st = settings(); const out = { warned: 0, suspended: 0, left: 0, purged: 0 };
    db.tx(() => {
      // aviso de 1 dia antes
      const warn = db.all("SELECT * FROM groups WHERE status='active' AND expires_at IS NOT NULL AND expires_at > ? AND expires_at <= ? AND (warned_for IS NULL OR warned_for <> expires_at)",
        t, t + st.warn_before_hours * 3600000);
      for (const g of warn) { sendNotice(g, 'warning'); db.run('UPDATE groups SET warned_for = expires_at WHERE id=?', g.id); out.warned++; }
      // vencidos -> suspensos
      const exp = db.all("SELECT * FROM groups WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= ?", t);
      for (const g of exp) { suspend(g, 'Prazo expirado'); sendNotice(getGroup(g.id), 'expired'); out.suspended++; }
      // tolerância esgotada -> sair
      const gone = db.all("SELECT * FROM groups WHERE status='suspended' AND expires_at IS NOT NULL AND expires_at + ? <= ?", st.grace_days * DAY, t);
      for (const g of gone) { removeGroup(g, 'Prazo expirado sem renovação'); out.left++; }
      // limpeza
      out.purged += Number(db.run('DELETE FROM codes WHERE expires_at < ?', t - DAY).changes);
      out.purged += Number(db.run('DELETE FROM sessions WHERE expires_at < ?', t).changes);
      out.purged += Number(db.run("DELETE FROM orders WHERE status IN ('done','failed') AND done_at < ?", t - 7 * DAY).changes);
    });
    return out;
  }

  return {
    createBot, settings, parse, getBot, isOnline, capacityOf, groupCount, botView, listBots, chooseBot, verifyBot,
    createOrder, pullOrders, getGroup, groupView, noticeText, donationBlock, sendNotice, activate, renewGroup, extend,
    suspend, removeGroup, handleResult, handleEvent, tick, now,
  };
}
