// Kick Verify System: bot exclusivo que envia os códigos de login do painel por WhatsApp.
// Não entra em grupos, não tem comandos e não responde mensagens.
import fs from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import * as baileys from 'baileys';
import { createPainelClient } from './painel-client.js';
import { createVerifyHandlers } from './handlers.js';

const makeWASocket = baileys.makeWASocket ?? baileys.default;
const { useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = baileys;

const { PAINEL_URL, BOT_ID, BOT_SECRET } = process.env;
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth');
const PHONE = String(process.env.VERIFY_PHONE || '').replace(/\D/g, '');
if (!PAINEL_URL || !BOT_ID || !BOT_SECRET) { console.error('❌ Defina PAINEL_URL, BOT_ID e BOT_SECRET (veja o README).'); process.exit(1); }

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
let sock = null; let open = false; let waVersion = null; let badSession = 0; let me = '';
const MAX_BAD_SESSION = 4;

// Versão do WhatsApp Web (um 405 ao conectar quase sempre é versão velha)
const FALLBACK = [2, 3000, 1044006379];
async function getWAVersion() {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
    const r = await fetch('https://web.whatsapp.com/sw.js', { signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' } });
    clearTimeout(t);
    const m = (await r.text()).match(/\\?"client_revision\\?":\s*(\d+)/);
    if (m) return [2, 3000, Number(m[1])];
  } catch { /* tenta o Baileys */ }
  for (const f of [baileys.fetchLatestWaWebVersion, baileys.fetchLatestBaileysVersion]) {
    try { const r = await f?.(); if (r?.isLatest && Array.isArray(r.version)) return r.version; } catch { /* próxima */ }
  }
  console.warn('⚠️ Não consegui buscar a versão do WhatsApp; usando', FALLBACK.join('.'));
  return FALLBACK;
}

const client = createPainelClient({
  url: PAINEL_URL, botId: BOT_ID, secret: BOT_SECRET, version: 'verify-1.0.0',
  getInfo: () => ({ wa_version: waVersion ? waVersion.join('.') : '', number: me }),
});
const handlers = createVerifyHandlers({ getSock: () => sock, isOpen: () => open });

async function connect() {
  await fs.mkdir(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  waVersion = await getWAVersion();
  console.log(`📱 Usando versão do WhatsApp: ${waVersion.join('.')}`);
  sock = makeWASocket({
    version: waVersion, auth: { creds: state.creds, keys: makeCacheableSignalKeyStore ? makeCacheableSignalKeyStore(state.keys, logger) : state.keys },
    logger, markOnlineOnConnect: false, syncFullHistory: false, shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false, connectTimeoutMs: 120000, keepAliveIntervalMs: 30000, defaultQueryTimeoutMs: 60000,
  });
  open = false;
  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered) {
    if (!/^\d{10,15}$/.test(PHONE)) { console.error('❌ Número ainda não pareado: defina VERIFY_PHONE (com DDI, só dígitos) para gerar o código de pareamento.'); process.exit(1); }
    let code = null;
    for (let i = 1; i <= 4 && !code; i++) {
      try { await new Promise((r) => setTimeout(r, i === 1 ? 3000 : 4000)); code = await sock.requestPairingCode(PHONE); }
      catch (e) { console.log(`⚠️ Não consegui gerar o código (tentativa ${i}/4): ${e.message}`); }
    }
    if (!code) { console.error('❌ Falha ao gerar o código de pareamento. Confira VERIFY_PHONE e reinicie.'); process.exit(1); }
    console.log(`\n🔑 CÓDIGO DE PAREAMENTO: ${code.match(/.{1,4}/g)?.join('-') || code}\nNo WhatsApp do número ${PHONE}: Aparelhos conectados > Conectar com número de telefone.\n`);
  }

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'open') { open = true; badSession = 0; me = String(sock.user?.id || '').split(':')[0].split('@')[0]; console.log(`✅ Kick Verify System conectado (${me}).`); }
    if (connection !== 'close') return;
    open = false;
    const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
    console.log(`❌ Conexão fechada. Código: ${reason} | ${lastDisconnect?.error?.message || 'sem mensagem'}`);
    client.setLastError(`conexão fechada (${reason})`);
    if (reason === DisconnectReason.connectionReplaced) { console.error('⚠️ Sessão aberta em outro lugar (440). Desligue a outra cópia deste bot.'); process.exit(1); }
    if (reason === DisconnectReason.loggedOut) { await fs.rm(AUTH_DIR, { recursive: true, force: true }); console.log('🔄 Deslogado: será preciso parear de novo.'); }
    else if (reason === DisconnectReason.badSession) {
      // 500 costuma ser passageiro: só apaga a sessão depois de várias falhas seguidas
      if (++badSession >= MAX_BAD_SESSION) { badSession = 0; await fs.rm(AUTH_DIR, { recursive: true, force: true }); console.log('🔄 Sessão inválida várias vezes: será preciso parear de novo.'); }
      else console.log(`⚠️ Sessão inválida (tentativa ${badSession}/${MAX_BAD_SESSION}). Mantendo a sessão e reconectando…`);
    } else badSession = 0;
    setTimeout(() => connect().catch((e) => { console.error('❌ Erro ao reconectar:', e.message); setTimeout(() => process.exit(1), 2000); }), 5000);
  });
}

client.start({ handlers, ready: () => open, pollMs: 4000 });
connect().catch((e) => { console.error('❌ Erro ao iniciar:', e.message); process.exit(1); });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { client.stop(); try { sock?.end?.(undefined); } catch { /* já fechado */ } process.exit(0); });
