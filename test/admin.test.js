import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, Client, bootVerify, userLogin, adminLogin, FakeBot, ADMIN, INVITE } from './helpers.js';
import { totpAt } from '../src/util.js';

const DAY = 86400000;

async function setup() {
  const app = await startApp(); const inbox = {}; const vb = await bootVerify(app);
  const admin = await adminLogin(app, inbox, vb);
  return { app, inbox, vb, admin };
}
async function newGroupBot(app, admin, name = 'KiCk V1') {
  const r = await admin.post('/api/admin/bots', { name, kind: 'group' });
  const b = new FakeBot(app, r.json.credentials); b.dbId = r.json.bot.id; await b.heartbeat(); return { b, r };
}
async function activeGroup(app, inbox, vb, b, phone, jid, code = 'A') {
  const { client } = await userLogin(app, inbox, vb, phone);
  await client.post('/api/groups', { link: INVITE(code), bot: b.dbId });
  for (let i = 0; i < 2; i++) for (const o of await b.orders()) await b.result(o.id, true, o.type === 'invite_info' ? { jid, name: 'G ' + code, size: 30 } : { jid, name: 'G ' + code });
  return { client, gid: (await client.get('/api/groups')).json.groups[0].id };
}

test('login do dono: cadastra o TOTP no 1º acesso e exige TOTP nos seguintes', async () => {
  const app = await startApp(); const inbox = {}; const vb = await bootVerify(app);
  const c1 = await adminLogin(app, inbox, vb);
  assert.equal(c1.loginResult.status, 200); assert.ok(c1.totpSecret);
  assert.equal((await c1.get('/api/admin/me')).json.phone, ADMIN);
  // 2º acesso: pede TOTP
  const c2 = new Client(app); const stop = vb.autoServe(inbox);
  app.clock.offset += 31000;
  await c2.post('/api/admin/auth/request-code', { phone: ADMIN });
  const code = inbox[ADMIN];
  const sem = await c2.post('/api/admin/auth/verify', { phone: ADMIN, code });
  assert.equal(sem.status, 401);
  const errado = await c2.post('/api/admin/auth/verify', { phone: ADMIN, code, totp: '000000' });
  assert.equal(errado.status, 401);
  const ok = await c2.post('/api/admin/auth/verify', { phone: ADMIN, code, totp: totpAt(c1.totpSecret, Date.now()) });
  assert.equal(ok.status, 200);
  stop(); await app.close();
});

test('número que não é admin recebe a mesma resposta, sem código e sem acesso', async () => {
  const app = await startApp(); const inbox = {}; const vb = await bootVerify(app);
  const c = new Client(app); const stop = vb.autoServe(inbox);
  const r = await c.post('/api/admin/auth/request-code', { phone: '85911112222' });
  assert.equal(r.status, 200); assert.equal(r.json.delivered, true);
  assert.equal(inbox['5585911112222'], undefined);                  // nenhum código foi enviado
  assert.equal((await c.post('/api/admin/auth/verify', { phone: '85911112222', code: '123456' })).status, 401);
  stop();
  // sessão de usuário comum não abre o painel do dono
  const { client } = await userLogin(app, inbox, vb, '85911113333');
  assert.equal((await client.get('/api/admin/overview')).status, 401);
  assert.equal((await new Client(app).get('/api/admin/bots')).status, 401);
  await app.close();
});

test('bots: criar mostra o segredo uma vez, girar chave revoga a antiga, pausar e excluir', async () => {
  const { app, inbox, vb, admin } = await setup();
  const { b, r } = await newGroupBot(app, admin);
  assert.match(r.json.credentials.BOT_SECRET, /^ksec_/); assert.equal(r.json.credentials.PAINEL_URL, 'https://painel.teste');
  const lista = await admin.get('/api/admin/bots');
  assert.ok(!JSON.stringify(lista.json).includes(r.json.credentials.BOT_SECRET));   // nunca mais aparece
  assert.ok(!app.db.get('SELECT secret_enc FROM bots WHERE id = ?', b.dbId).secret_enc.includes(r.json.credentials.BOT_SECRET)); // cifrado no banco
  assert.equal((await admin.post('/api/admin/bots', { name: 'KiCk V1', kind: 'group' })).json.error, 'name_taken');
  assert.equal((await admin.post('/api/admin/bots', { name: 'X', kind: 'outro' })).json.error, 'invalid_kind');
  // girar a chave
  const rot = await admin.post(`/api/admin/bots/${b.dbId}/rotate`);
  assert.equal((await b.heartbeat()).json.error, 'bad_signature');
  const novo = new FakeBot(app, rot.json.credentials); assert.equal((await novo.heartbeat()).status, 200);
  // pausar
  await admin.patch(`/api/admin/bots/${b.dbId}`, { paused: true });
  const { client } = await userLogin(app, inbox, vb, '85911114444');
  assert.equal((await client.post('/api/groups', { link: INVITE('B'), bot: b.dbId })).json.error, 'bot_paused');
  await admin.patch(`/api/admin/bots/${b.dbId}`, { paused: false, capacity: 3 });
  // excluir com grupo é recusado
  await client.post('/api/groups', { link: INVITE('B'), bot: b.dbId });
  assert.equal((await admin.del(`/api/admin/bots/${b.dbId}`)).json.error, 'bot_has_groups');
  await app.close();
});

test('usuários: banir, banir número sem conta e trocar o número (recuperação)', async () => {
  const { app, inbox, vb, admin } = await setup();
  const { client } = await userLogin(app, inbox, vb, '85911115555');
  const uid = (await admin.get('/api/admin/users?q=5555')).json.users[0].id;
  // troca de número encerra as sessões do usuário
  assert.equal((await admin.post(`/api/admin/users/${uid}/phone`, { phone: '85922226666' })).status, 200);
  assert.equal((await client.get('/api/me')).status, 401);
  assert.equal((await admin.post(`/api/admin/users/${uid}/phone`, { phone: 'abc' })).json.error, 'invalid_phone');
  // banir
  await admin.post(`/api/admin/users/${uid}/ban`, { reason: 'abuso' });
  assert.equal((await new Client(app).post('/api/auth/request-code', { phone: '85922226666' })).json.error, 'banned');
  await admin.post('/api/admin/ban-phone', { phone: '85933337777' });
  assert.equal((await new Client(app).post('/api/auth/request-code', { phone: '85933337777' })).json.error, 'banned');
  await admin.post(`/api/admin/users/${uid}/ban`, { banned: false });
  assert.equal(app.db.get('SELECT banned FROM users WHERE id = ?', uid).banned, 0);
  await app.close();
});

test('grupos: estender, suspender, remover e banir grupo', async () => {
  const { app, inbox, vb, admin } = await setup();
  const { b } = await newGroupBot(app, admin);
  const { client, gid } = await activeGroup(app, inbox, vb, b, '85911116666', 'x1@g.us', 'C');
  const ex = await admin.post(`/api/admin/groups/${gid}/extend`, { days: 10 });
  assert.equal(ex.json.group.days_left, 25);
  assert.equal((await admin.post(`/api/admin/groups/${gid}/extend`, { days: 999 })).json.error, 'invalid_setting');
  await admin.post(`/api/admin/groups/${gid}/suspend`);
  assert.equal((await client.get('/api/groups')).json.groups[0].status, 'suspended');
  assert.equal((await admin.post(`/api/admin/groups/${gid}/extend`, {})).json.group.status, 'active');   // estender também retoma
  const lista = await admin.get('/api/admin/groups?q=666');
  assert.equal(lista.json.groups.length, 1); assert.equal(lista.json.groups[0].user_phone, '5585911116666');
  await admin.post(`/api/admin/groups/${gid}/ban`, { reason: 'spam' });
  // o grupo banido não consegue ser registrado de novo
  const u2 = (await userLogin(app, inbox, vb, '85911117777')).client;
  await u2.post('/api/groups', { link: INVITE('D'), bot: b.dbId });
  for (const o of await b.orders()) if (o.type === 'invite_info') await b.result(o.id, true, { jid: 'x1@g.us', name: 'G', size: 40 });
  assert.match((await u2.get('/api/groups')).json.groups[0].reason, /não pode ser registrado/);
  await app.close();
});

test('configurações: validação, efeito real e mensagem de doação nos avisos', async () => {
  const { app, inbox, vb, admin } = await setup();
  assert.equal((await admin.put('/api/admin/settings', { min_members: 0 })).json.error, 'invalid_setting');
  assert.equal((await admin.put('/api/admin/settings', { duration_days: 'abc' })).status, 400);
  assert.equal((await admin.put('/api/admin/settings', { donation: { enabled: true, text: '' } })).json.error, 'invalid_donation');
  // doação desligada por padrão: nada aparece
  assert.equal((await fetch(app.base + '/api/config').then(r => r.json())).donation, null);
  const { b } = await newGroupBot(app, admin);
  await admin.put('/api/admin/settings', { min_members: 30, duration_days: 7, donation: { enabled: true, text: 'Ajude com <b>R$ 5</b> 🙏', link: 'https://pix.exemplo/kick', show_warning: true, show_renew: false } });
  const { client, gid } = await activeGroup(app, inbox, vb, b, '85911118888', 'y1@g.us', 'E');
  assert.equal((await client.get('/api/groups')).json.groups[0].days_left, 7);
  const pub = await fetch(app.base + '/api/config').then(r => r.json());
  assert.equal(pub.donation.text, 'Ajude com R$ 5 🙏');             // HTML removido
  const prev = await admin.post('/api/admin/donation/preview', { text: '<i>Oi</i>', link: 'x' });
  assert.equal(prev.json.preview, '💜 Oi\nx');
  // aviso de 1 dia leva a doação; mensagem de renovação não (show_renew falso)
  app.clock.offset += 6.5 * DAY; app.svc.tick();
  const w = (await b.orders()).find(o => o.type === 'notice');
  assert.match(w.payload.text, /Ajude com R\$ 5/); assert.match(w.payload.text, /pix\.exemplo/);
  await client.post(`/api/groups/${gid}/renew`);
  const rn = (await b.orders()).find(o => o.type === 'notice' && /renovado/.test(o.payload.text));
  assert.ok(rn); assert.ok(!rn.payload.text.includes('Ajude'));
  await app.close();
});

test('aviso geral, auditoria e CSRF do admin', async () => {
  const { app, inbox, vb, admin } = await setup();
  const { b } = await newGroupBot(app, admin);
  await activeGroup(app, inbox, vb, b, '85911119999', 'z1@g.us', 'F');
  const bc = await admin.post('/api/admin/broadcast', { text: 'Manutenção hoje às 22h' });
  assert.equal(bc.json.queued, 1);
  assert.match((await b.orders()).find(o => o.type === 'notice').payload.text, /Manutenção hoje/);
  assert.equal((await admin.post('/api/admin/broadcast', { text: '' })).status, 400);
  const aud = await admin.get('/api/admin/audit');
  assert.ok(aud.json.entries.some(e => e.action === 'broadcast'));
  assert.ok(aud.json.entries.some(e => e.action === 'login'));
  const ov = await admin.get('/api/admin/overview');
  assert.equal(ov.json.groups.active, 1); assert.equal(ov.json.bots.length, 2);
  const noCsrf = await admin.post('/api/admin/broadcast', { text: 'x' }, { 'x-csrf-token': 'errado' });
  assert.equal(noCsrf.status, 403);
  assert.equal((await admin.post('/api/admin/auth/logout')).status, 200);
  assert.equal((await admin.get('/api/admin/overview')).status, 401);
  await app.close();
});
