// Painel real + clientes reais dos bots + WhatsApp simulado (sem Baileys).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startApp, Client, userLogin, adminLogin, ADMIN, INVITE } from './helpers.js';
import { createPainelClient, OrderError } from '../bots/shared/painel-client.js';
import { createVerifyHandlers } from '../bots/verify-system/src/handlers.js';
import { createGroupPanel, mapGroupError } from '../bots/kick-bot/dados/src/utils/painel.js';

const quiet = { log() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(25); } throw new Error('timeout esperando condição'); }

// WhatsApp simulado
function fakeSock({ groups = {}, noWhatsapp = [], me = '5585000000001:7@s.whatsapp.net' } = {}) {
  const s = new EventEmitter(); s.ev = new EventEmitter(); s.sent = []; s.left = []; s.presence = [];
  s.user = { id: me };
  s.onWhatsApp = async (jid) => { const n = jid.split('@')[0]; return noWhatsapp.includes(n) ? [{ exists: false, jid }] : [{ exists: true, jid: n.length === 12 ? n.slice(0, 4) + '9' + n.slice(4) + '@s.whatsapp.net' : jid }]; };
  s.sendMessage = async (jid, c) => { s.sent.push({ jid, ...c }); };
  s.sendPresenceUpdate = async (p, jid) => { s.presence.push(p); };
  s.groupGetInviteInfo = async (code) => { const g = groups[code]; if (!g) { const e = new Error('gone'); e.data = 410; throw e; } return { id: g.id, subject: g.name, size: g.size }; };
  s.groupAcceptInvite = async (code) => { const g = groups[code]; if (g.approval) return undefined; if (g.already) { throw new Error('conflict'); } return g.id; };
  s.groupLeave = async (jid) => { s.left.push(jid); };
  return s;
}

async function boot({ groups, noWhatsapp } = {}) {
  const app = await startApp(); const inbox = {};
  // bot de verificação (criado pela linha de comando, como no uso real)
  const v = app.svc.createBot({ name: 'Kick Verify System', kind: 'verify' });
  const vsock = fakeSock({ noWhatsapp });
  const vclient = createPainelClient({ url: app.base, botId: v.bot.id, secret: v.secret, log: quiet });
  vclient.start({ handlers: createVerifyHandlers({ getSock: () => vsock, gapMs: 0, humanDelay: false, log: quiet }), pollMs: 40, heartbeatMs: 200 });
  await until(() => app.svc.verifyBot());
  // bot de grupo
  const g = app.svc.createBot({ name: 'KiCk V1', kind: 'group' });
  const gsock = fakeSock({ groups });
  const gclient = createPainelClient({ url: app.base, botId: g.bot.id, secret: g.secret, log: quiet });
  const panel = createGroupPanel({ client: gclient, log: quiet, ownerNumbers: ['5585911110000'], sendGapMs: 0 });
  panel.attachSocket(gsock); gsock.ev.emit('connection.update', { connection: 'open' });
  gclient.start({ handlers: panel.handlers, ready: panel.ready, pollMs: 40, heartbeatMs: 200, cacheMs: 100, wantsGroups: true });
  await until(() => app.svc.botView(app.svc.getBot(g.bot.id)).online);
  const stop = () => { vclient.stop(); gclient.stop(); };
  return { app, inbox, vsock, gsock, vclient, gclient, panel, botId: g.bot.id, stop };
}

test('login por celular de ponta a ponta: painel → Verify System → WhatsApp → código válido', async () => {
  const { app, vsock, stop } = await boot();
  const c = new Client(app);
  const rc = await c.post('/api/auth/request-code', { phone: '85988887777' });
  assert.equal(rc.status, 200); assert.equal(rc.json.delivered, true);
  const msg = vsock.sent[0];
  assert.equal(msg.jid, '5585988887777@s.whatsapp.net');                // JID devolvido pelo WhatsApp
  const code = /\*(\d{6})\*/.exec(msg.text)[1];
  const ok = await c.post('/api/auth/verify', { phone: '85988887777', code });
  assert.equal(ok.status, 200);
  stop(); await app.close();
});

test('número sem WhatsApp: o usuário vê o erro certo', async () => {
  const { app, stop } = await boot({ noWhatsapp: ['5585911119999'] });
  const r = await new Client(app).post('/api/auth/request-code', { phone: '85911119999' });
  assert.equal(r.json.error, 'no_whatsapp');
  stop(); await app.close();
});

test('registrar grupo de ponta a ponta e o bot só responde em grupos ativos', async () => {
  const code = 'GRUPO' + 'x'.repeat(17);
  const { app, inbox, vsock, gsock, gclient, panel, botId, stop } = await boot({ groups: { [code]: { id: '120363111@g.us', name: 'Turma 3A', size: 31 } } });
  const { client } = await login(app, vsock, '85966665555');
  const r = await client.post('/api/groups', { link: `https://chat.whatsapp.com/${code}`, bot: botId });
  assert.equal(r.status, 200);
  const g = await until(async () => { const l = (await client.get('/api/groups')).json.groups[0]; return l.status === 'active' ? l : null; });
  assert.equal(g.name, 'Turma 3A');
  await gclient.refreshGroups();
  const msg = (jid, who = '5585922223333@s.whatsapp.net', fromMe = false) => ({ key: { remoteJid: jid, participant: who, fromMe } });
  assert.equal(panel.shouldProcess(msg('120363111@g.us')), true);       // grupo ativo
  assert.equal(panel.shouldProcess(msg('999@g.us')), false);            // grupo não registrado
  assert.equal(panel.shouldProcess(msg('5585922223333@s.whatsapp.net')), true); // conversa privada
  assert.equal(panel.shouldProcess(msg('999@g.us', '5585911110000@s.whatsapp.net')), true); // dono em qualquer grupo
  // vencimento: suspende → o bot para de responder; renovar → volta
  app.clock.offset += 16 * 86400000; app.svc.tick();
  await until(() => gclient.isSuspended('120363111@g.us'));
  assert.equal(panel.shouldProcess(msg('120363111@g.us')), false);
  assert.ok(gsock.sent.some(m => /expirou/.test(m.text)));               // aviso de expirado foi enviado no grupo
  app.clock.offset += 0;
  const id = (await client.get('/api/groups')).json.groups[0].id;
  // a sessão do usuário (30 dias) ainda vale: renova
  assert.equal((await client.post(`/api/groups/${id}/renew`)).status, 200);
  await until(() => gclient.isActive('120363111@g.us') && gsock.sent.some(m => /renovado/.test(m.text)));
  assert.equal(panel.shouldProcess(msg('120363111@g.us')), true);
  stop(); await app.close();
});

test('grupo pequeno é recusado, link revogado é explicado e grupo com aprovação fica pendente até o evento', async () => {
  const pequeno = 'PEQUENO' + 'p'.repeat(15), morto = 'MORTO' + 'm'.repeat(17), aprov = 'APROVA' + 'a'.repeat(16);
  const { app, vsock, gsock, botId, stop } = await boot({ groups: {
    [pequeno]: { id: '1@g.us', name: 'Pequeno', size: 4 }, [aprov]: { id: '3@g.us', name: 'Com aprovação', size: 50, approval: true } } });
  const { client } = await login(app, vsock, '85955554444');
  await client.post('/api/groups', { link: `https://chat.whatsapp.com/${pequeno}`, bot: botId });
  await client.post('/api/groups', { link: `https://chat.whatsapp.com/${morto}`, bot: botId });
  await client.post('/api/groups', { link: `https://chat.whatsapp.com/${aprov}`, bot: botId });
  const list = await until(async () => { const l = (await client.get('/api/groups')).json.groups; return l.length === 3 && !l.some(x => ['validating', 'joining'].includes(x.status)) ? l : null; });
  const by = Object.fromEntries(list.map(x => [x.name || 'sem-nome', x]));
  assert.match(by['Pequeno'].reason, /pelo menos 10/);
  assert.equal(list.find(x => !x.name).status, 'rejected'); assert.match(list.find(x => !x.name).reason, /expirou ou foi revogado/);
  assert.equal(by['Com aprovação'].status, 'pending');
  // o admin do grupo aprova: o bot entra e avisa o painel
  gsock.ev.emit('group-participants.update', { id: '3@g.us', action: 'add', participants: ['5585000000001@s.whatsapp.net'] });
  await until(async () => (await client.get('/api/groups')).json.groups.find(x => x.name === 'Com aprovação').status === 'active');
  // e se for removido do grupo, o painel é avisado
  gsock.ev.emit('group-participants.update', { id: '3@g.us', action: 'remove', participants: [{ id: '5585000000001@lid', phoneNumber: '5585000000001@s.whatsapp.net' }] });
  await until(async () => !(await client.get('/api/groups')).json.groups.some(x => x.name === 'Com aprovação'));
  stop(); await app.close();
});

test('remover bot do grupo faz o bot sair; chave errada nunca conecta; mapeamento de erros', async () => {
  const code = 'SAIR' + 's'.repeat(18);
  const { app, vsock, gsock, botId, stop } = await boot({ groups: { [code]: { id: '77@g.us', name: 'Sair', size: 20 } } });
  const { client } = await login(app, vsock, '85944443333');
  await client.post('/api/groups', { link: `https://chat.whatsapp.com/${code}`, bot: botId });
  const g = await until(async () => { const l = (await client.get('/api/groups')).json.groups[0]; return l?.status === 'active' ? l : null; });
  await client.del(`/api/groups/${g.id}`);
  await until(() => gsock.left.includes('77@g.us'));
  const ruim = createPainelClient({ url: app.base, botId, secret: 'ksec_errada', log: quiet });
  await assert.rejects(ruim.handshake(), (e) => e.code === 'bad_signature');
  for (const [msg, code2] of [['gone', 'expired_link'], ['conflict', 'already_in'], ['not-authorized', 'not_allowed'], ['resource-limit', 'group_full'], ['bad-request', 'invalid_link'], ['Timed Out', 'timeout'], ['xyz', 'failed']]) assert.equal(mapGroupError(new Error(msg)).code, code2);
  stop(); await app.close();
});

test('relógio do bot fora de sincronia é corrigido; cache local sobrevive ao painel fora do ar', async () => {
  const app = await startApp();
  const { bot, secret } = app.svc.createBot({ name: 'KiCk V9', kind: 'group' });
  const cache = '/tmp/kick-test-cache-' + process.pid + '.json';
  const c = createPainelClient({ url: app.base, botId: bot.id, secret, log: quiet, cacheFile: cache });
  c.state.offset = -5 * 60000;                                             // simula relógio do bot 5 min atrasado
  await c.handshake();                                                      // o painel informa a hora e o cliente corrige sozinho
  assert.ok(Math.abs(c.state.offset) < 5000, 'offset corrigido');
  const c2 = createPainelClient({ url: app.base, botId: bot.id, secret, log: quiet, cacheFile: cache });
  await c2.handshake(); await c2.refreshGroups();
  c2.markSuspended('abc@g.us', true);
  const c3 = createPainelClient({ url: 'http://127.0.0.1:1', botId: bot.id, secret, log: quiet, cacheFile: cache });
  assert.equal(c3.isSuspended('abc@g.us'), true); assert.equal(c3.state.hasCache, true);
  await app.close();
});

// login de usuário usando o Verify System real (do boot)
async function login(app, vsock, phone) {
  const client = new Client(app);
  await client.post('/api/auth/request-code', { phone });
  const msg = [...vsock.sent].reverse().find(m => m.text.includes('*'));
  const code = /\*(\d{6})\*/.exec(msg.text)[1];
  const r = await client.post('/api/auth/verify', { phone, code }); client.csrf = r.json.csrf;
  return { client };
}
