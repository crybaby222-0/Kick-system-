// Integração do KiCk Bot (bot de GRUPO) com o painel.
// Liga sozinho quando PAINEL_URL, BOT_ID e BOT_SECRET estão definidos; sem isso, o bot funciona como sempre.
import path from 'node:path';
import { createPainelClient, OrderError } from './painel-client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bare = (jid) => String(jid?.id ?? jid ?? '').split('@')[0].split(':')[0];

// Traduz erros do Baileys para os códigos que o painel entende
export function mapGroupError(e) {
  const m = `${e?.message || ''} ${e?.data || ''} ${e?.output?.statusCode || ''}`.toLowerCase();
  if (/gone|item-not-found|expired|revoked|\b410\b|\b404\b/.test(m)) return new OrderError('expired_link');
  if (/conflict|already/.test(m) || /\b409\b/.test(m)) return new OrderError('already_in');
  if (/not-authorized|forbidden|\b401\b|\b403\b/.test(m)) return new OrderError('not_allowed');
  if (/resource-limit|full|not-acceptable|\b406\b/.test(m)) return new OrderError('group_full');
  if (/bad-request|invalid|\b400\b/.test(m)) return new OrderError('invalid_link');
  if (/time|timed out|timeout/.test(m)) return new OrderError('timeout');
  return new OrderError('failed', e?.message);
}

export function createGroupPanel({ client, log = console, ownerNumbers = [], strict = true, sendGapMs = 3000 } = {}) {
  let sock = null; let open = false; let lastSend = 0; let chain = Promise.resolve();
  const owners = new Set(ownerNumbers.map(bare));
  const need = () => { if (!sock || !open) throw new OrderError('timeout', 'bot desconectado do WhatsApp'); return sock; };

  // fila com intervalo entre mensagens, para não parecer envio em massa
  const paced = (fn) => {
    const run = chain.then(async () => {
      const wait = lastSend + sendGapMs - Date.now(); if (wait > 0) await sleep(wait);
      try { return await fn(); } finally { lastSend = Date.now(); }
    });
    chain = run.catch(() => {});
    return run;
  };

  const handlers = {
    async invite_info({ code }) {
      const s = need();
      try {
        const info = await s.groupGetInviteInfo(code);
        return { jid: info.id, name: String(info.subject || '').slice(0, 120), size: Number(info.size ?? info.participants?.length) };
      } catch (e) { throw mapGroupError(e); }
    },
    async join({ code }) {
      const s = need();
      let info; try { info = await s.groupGetInviteInfo(code); } catch (e) { throw mapGroupError(e); }
      const name = String(info.subject || '').slice(0, 120);
      let jid;
      try { jid = await s.groupAcceptInvite(code); }
      catch (e) { const m = mapGroupError(e); if (m.code === 'already_in') return { jid: info.id, name }; throw m; }
      if (typeof jid === 'string' && jid.endsWith('@g.us')) return { jid, name };
      return { jid: info.id, name, pending: true };      // grupo com aprovação de admin: vira "ativo" pelo evento "joined"
    },
    async leave({ jid }) {
      const s = need();
      try { await s.groupLeave(jid); } catch (e) { const m = mapGroupError(e); if (m.code !== 'not_allowed') throw m; }
      client.forget(jid);
    },
    async suspend({ jid }) { client.markSuspended(jid, true); },
    async resume({ jid }) { client.markSuspended(jid, false); },
    async notice({ jid, text }) {
      const s = need();
      await paced(() => s.sendMessage(jid, { text: String(text || '').slice(0, 1500) }));
    },
  };

  const botNumbers = () => new Set([bare(sock?.user?.id), bare(sock?.user?.lid)].filter(Boolean));

  return {
    handlers,
    // chame com o socket novo a cada (re)conexão
    attachSocket(s) {
      sock = s; open = false;
      s.ev.on('connection.update', ({ connection }) => { if (connection === 'open') open = true; if (connection === 'close') open = false; });
      s.ev.on('group-participants.update', async (u) => {
        try {
          const mine = botNumbers();
          const hit = (u.participants || []).some((p) => mine.has(bare(p?.phoneNumber ?? p)) || mine.has(bare(p)));
          if (!hit) return;
          if (u.action === 'remove') { client.forget(u.id); await client.sendEvent('removed', u.id); }
          else if (u.action === 'add') await client.sendEvent('joined', u.id);
        } catch (e) { log.warn?.('[painel] evento de grupo não enviado:', e.message); }
      });
    },
    setOpen(v) { open = !!v; },
    ready: () => !!sock && open,
    // Decide se uma mensagem recebida deve ser processada pelo bot
    shouldProcess(info) {
      const jid = info?.key?.remoteJid;
      if (!jid || !jid.endsWith('@g.us')) return true;           // conversa privada: sempre
      if (info.key.fromMe) return true;
      const sender = bare(info.key.participant || info.participant);
      if (sender && owners.has(sender)) return true;               // o dono usa em qualquer grupo
      if (!strict) return true;
      if (client.isActive(jid)) return true;
      if (!client.state.hasCache) return true;                      // painel nunca respondeu: não derruba o bot
      return false;                                                  // grupo suspenso ou não registrado
    },
  };
}

// Inicia a integração se as variáveis estiverem definidas. Devolve null quando desligada.
export function initPainel({ config = {}, env = process.env, databaseDir = './database', ownerNumbers = [], log = console, getInfo = () => ({}) } = {}) {
  const url = env.PAINEL_URL || config.painel_url;
  const botId = env.BOT_ID || config.painel_bot_id;
  const secret = env.BOT_SECRET || config.painel_bot_secret;
  if (!url || !botId || !secret) { log.log?.('ℹ️ Painel desligado (PAINEL_URL, BOT_ID e BOT_SECRET não definidos).'); return null; }
  const client = createPainelClient({ url, botId, secret, version: env.BOT_VERSION || 'kick-bot', log, getInfo, cacheFile: path.join(databaseDir, 'painel-cache.json') });
  const strict = String(env.PAINEL_MODO_ESTRITO ?? 'true') !== 'false';
  const panel = createGroupPanel({ client, log, ownerNumbers, strict });
  let started = false;
  panel.client = client;
  panel.start = () => {
    if (started) return; started = true;
    client.start({ handlers: panel.handlers, ready: panel.ready, wantsGroups: true });
    log.log?.(`🔗 Painel conectado: ${url} (bot ${botId}, modo ${strict ? 'estrito: só grupos ativos' : 'livre'})`);
  };
  return panel;
}
