// Cliente do painel KiCk, compartilhado pelo KiCk Bot (grupos) e pelo Kick Verify System.
// Sem dependências: usa só fetch e crypto do Node 18+.
// O bot SEMPRE inicia a comunicação (nenhuma porta pública é aberta).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class OrderError extends Error {
  constructor(code, message) { super(message || code); this.code = code; this.name = 'OrderError'; }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createPainelClient({
  url, botId, secret, version = '1.0.0', log = console, fetchImpl = globalThis.fetch,
  cacheFile = null, getInfo = () => ({}), timeoutMs = 15000,
} = {}) {
  if (!url || !botId || !secret) throw new Error('PAINEL_URL, BOT_ID e BOT_SECRET são obrigatórios');
  const base = String(url).replace(/\/+$/, '');
  const st = {
    connected: false, offset: 0, active: new Set(), suspended: new Set(), cacheAt: 0, hasCache: false,
    stopped: false, timers: [], failing: false, lastError: null, handshakeDone: false,
  };

  // lê o cache local (usado se o painel estiver fora do ar ao iniciar)
  if (cacheFile) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      st.active = new Set(c.active || []); st.suspended = new Set(c.suspended || []); st.cacheAt = c.at || 0; st.hasCache = true;
    } catch { /* sem cache ainda */ }
  }
  const saveCache = () => {
    if (!cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), active: [...st.active], suspended: [...st.suspended] }));
    } catch (e) { log.warn?.('[painel] não consegui salvar o cache:', e.message); }
  };

  // Assinatura: HMAC-SHA256(secret, ts \n METHOD \n caminho+query \n sha256(corpo)), em hexadecimal
  function sign(method, pathWithQuery, rawBody) {
    const ts = Date.now() + st.offset;
    const sig = crypto.createHmac('sha256', secret).update(`${ts}\n${method}\n${pathWithQuery}\n${sha256(rawBody)}`).digest('hex');
    return { ts, sig };
  }

  async function request(method, pathWithQuery, body, retried = false) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const { ts, sig } = sign(method, pathWithQuery, Buffer.from(raw));
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(base + pathWithQuery, {
        method, body: raw || undefined, signal: ctl.signal,
        headers: { 'x-bot-id': botId, 'x-ts': String(ts), 'x-sig': sig, 'content-type': 'application/json' },
      });
    } catch (e) { const err = new Error(e.name === 'AbortError' ? 'tempo esgotado' : `sem conexão (${e.message})`); err.code = 'network'; throw err; }
    finally { clearTimeout(t); }
    let json = null; try { json = await res.json(); } catch { /* sem JSON */ }
    if (json?.server_time) st.offset = json.server_time - Date.now();   // corrige relógio fora de sincronia
    if (json?.error === 'stale_timestamp' && !retried) return request(method, pathWithQuery, body, true);   // refaz uma vez com a hora do painel
    if (!res.ok || !json || json.ok === false) {
      const err = new Error(json?.message || `HTTP ${res.status}`); err.status = res.status; err.code = json?.error || 'http_error'; throw err;
    }
    return json;
  }

  async function handshake(extra = {}) {
    const j = await request('POST', '/bot/handshake', { version, ...getInfo(), ...extra });
    st.connected = true; st.handshakeDone = true;
    if (Math.abs(st.offset) > 30000) log.warn?.(`[painel] relógio do bot difere ${Math.round(st.offset / 1000)} s do painel (corrigido nas assinaturas)`);
    return j;
  }
  const heartbeat = (extra = {}) => request('POST', '/bot/heartbeat', { version, uptime: Math.round(process.uptime()), groups: st.active.size, last_error: st.lastError, ...getInfo(), ...extra });
  const sendEvent = (type, jid, name) => request('POST', '/bot/events', { type, jid, name });

  async function refreshGroups() {
    const j = await request('GET', '/bot/active-groups');
    st.active = new Set(j.active); st.suspended = new Set(j.suspended); st.cacheAt = Date.now(); st.hasCache = true; saveCache();
    return j;
  }

  // Executa as ordens recebidas, uma de cada vez
  async function processOrders(handlers, ready) {
    if (ready && !ready()) return 0;
    const { orders } = await request('GET', '/bot/orders');
    for (const o of orders) {
      const h = handlers[o.type];
      let result;
      if (!h) result = { ok: false, error: 'unsupported' };
      else {
        try { result = { ok: true, data: (await h(o.payload, o)) || {} }; }
        catch (e) {
          const known = e?.name === 'OrderError';
          result = { ok: false, error: known ? e.code : 'failed' };
          if (!known) { st.lastError = `${o.type}: ${e.message}`.slice(0, 200); log.error?.(`[painel] ordem ${o.type} falhou:`, e.message); }
        }
      }
      try { await request('POST', `/bot/orders/${o.id}/result`, result); }
      catch (e) { log.warn?.('[painel] não consegui reportar o resultado da ordem', o.id, e.message); }
    }
    return orders.length;
  }

  // Laços de fundo: ordens, batimento e cache. Falhas de rede usam espera crescente.
  function start({ handlers = {}, ready = null, pollMs = 5000, heartbeatMs = 30000, cacheMs = 60000, wantsGroups = false } = {}) {
    st.stopped = false;
    const loop = (name, ms, fn) => {
      let delay = ms;
      const run = async () => {
        if (st.stopped) return;
        try {
          if (!st.handshakeDone) await handshake();
          await fn();
          if (st.failing) { st.failing = false; log.log?.('[painel] conexão com o painel restabelecida'); }
          delay = ms;
        } catch (e) {
          st.handshakeDone = false; st.connected = false;
          if (!st.failing) { st.failing = true; log.warn?.(`[painel] falha ao falar com o painel (${e.code || 'erro'}: ${e.message}). Tentando de novo…`); }
          if (e.code === 'bad_signature' || e.code === 'stale_timestamp') log.error?.('[painel] verifique PAINEL_URL, BOT_ID e BOT_SECRET (ou se a chave foi trocada no painel)');
          delay = Math.min(delay * 2, 60000);
        }
        if (!st.stopped) { const tm = setTimeout(run, delay); tm.unref?.(); st.timers.push(tm); }
      };
      const tm = setTimeout(run, 0); tm.unref?.(); st.timers.push(tm);
    };
    loop('orders', pollMs, () => processOrders(handlers, ready));
    loop('heartbeat', heartbeatMs, () => heartbeat());
    if (wantsGroups) loop('groups', cacheMs, () => refreshGroups());
  }
  function stop() { st.stopped = true; st.timers.forEach(clearTimeout); st.timers = []; }

  return {
    request, handshake, heartbeat, sendEvent, refreshGroups, processOrders, start, stop, sign,
    isActive: (jid) => st.active.has(jid), isSuspended: (jid) => st.suspended.has(jid),
    markSuspended: (jid, on) => { if (on) { st.active.delete(jid); st.suspended.add(jid); } else { st.suspended.delete(jid); st.active.add(jid); } saveCache(); },
    forget: (jid) => { st.active.delete(jid); st.suspended.delete(jid); saveCache(); },
    get state() { return st; },
    setLastError: (m) => { st.lastError = m ? String(m).slice(0, 200) : null; },
  };
}
