import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, Client, bootVerify, userLogin } from './helpers.js';

test('login por celular: código pelo bot de verificação, sessão e /api/me', async () => {
  const app = await startApp(); const inbox = {};
  const vb = await bootVerify(app);
  const { client, rc, verify } = await userLogin(app, inbox, vb, '(85) 99999-1111');
  assert.equal(rc.status, 200); assert.equal(rc.json.delivered, true);
  assert.equal(verify.status, 200); assert.equal(verify.json.user.phone, '5585999991111');
  const me = await client.get('/api/me');
  assert.equal(me.status, 200); assert.equal(me.json.user.phone, '5585999991111');
  // o código em texto puro não fica guardado depois de entregue
  const o = app.db.get("SELECT payload FROM orders WHERE type='send_code'");
  assert.ok(!o.payload.includes(inbox['5585999991111']));
  await app.close();
});

test('código errado, tentativas esgotadas e código usado só uma vez', async () => {
  const app = await startApp(); const inbox = {};
  const vb = await bootVerify(app); const stop = vb.autoServe(inbox);
  const c = new Client(app);
  await c.post('/api/auth/request-code', { phone: '85999992222' });
  const phone = '5585999992222';
  for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/auth/verify', { phone, code: '000000' })).status, 401);
  // depois de 5 erros nem o código certo funciona
  assert.equal((await c.post('/api/auth/verify', { phone, code: inbox[phone] })).status, 401);
  c.ip = '10.9.9.9';
  app.clock.offset += 31000; // passa o intervalo mínimo entre códigos
  await c.post('/api/auth/request-code', { phone: '85999992222' });
  const ok = await c.post('/api/auth/verify', { phone, code: inbox[phone] });
  assert.equal(ok.status, 200);
  const again = await new Client(app).post('/api/auth/verify', { phone, code: inbox[phone] });
  assert.equal(again.status, 401);
  stop(); await app.close();
});

test('número sem WhatsApp, bot de verificação offline e número inválido', async () => {
  const app = await startApp();
  const c = new Client(app);
  assert.equal((await c.post('/api/auth/request-code', { phone: '85999993333' })).json.error, 'verify_offline');
  const vb = await bootVerify(app); const stop = vb.autoServe({}, { noWhatsapp: ['5585999993333'] });
  assert.equal((await c.post('/api/auth/request-code', { phone: '85999993333' })).json.error, 'no_whatsapp');
  assert.equal((await c.post('/api/auth/request-code', { phone: '123' })).json.error, 'invalid_phone');
  stop();
  app.clock.offset += 10 * 60000; // sem batimento há 10 min -> offline
  assert.equal((await c.post('/api/auth/request-code', { phone: '85999993334' })).json.error, 'verify_offline');
  await app.close();
});

test('limites: intervalo de 30 s e 3 códigos por hora por número', async () => {
  const app = await startApp(); const vb = await bootVerify(app); const stop = vb.autoServe({});
  const c = new Client(app);
  assert.equal((await c.post('/api/auth/request-code', { phone: '85999994444' })).status, 200);
  assert.equal((await c.post('/api/auth/request-code', { phone: '85999994444' })).json.error, 'too_soon');
  for (let i = 0; i < 2; i++) { app.clock.offset += 31000; assert.equal((await c.post('/api/auth/request-code', { phone: '85999994444' })).status, 200); }
  app.clock.offset += 31000;
  // o limitador usa o relógio real; o 4º pedido na mesma hora é bloqueado
  assert.equal((await c.post('/api/auth/request-code', { phone: '85999994444' })).json.error, 'rate_limited');
  stop(); await app.close();
});

test('CSRF, cabeçalho x-requested-with e logout', async () => {
  const app = await startApp(); const inbox = {}; const vb = await bootVerify(app);
  const { client } = await userLogin(app, inbox, vb, '85999995555');
  const noCsrf = await client.post('/api/auth/logout-all', {}, { 'x-csrf-token': 'errado' });
  assert.equal(noCsrf.status, 403); assert.equal(noCsrf.json.error, 'csrf');
  const bare = new Client(app);
  const r = await fetch(app.base + '/api/auth/request-code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '85999995556' }) });
  assert.equal(r.status, 400);
  assert.equal((await client.post('/api/auth/logout')).status, 200);
  assert.equal((await client.get('/api/me')).status, 401);
  assert.equal((await bare.get('/api/groups')).status, 401);
  await app.close();
});

test('usuário banido não entra e perde a sessão', async () => {
  const app = await startApp(); const inbox = {}; const vb = await bootVerify(app);
  const { client } = await userLogin(app, inbox, vb, '85999996666');
  const u = app.db.get('SELECT id FROM users WHERE phone = ?', '5585999996666');
  app.db.run('UPDATE users SET banned = 1 WHERE id = ?', u.id);
  assert.equal((await client.get('/api/me')).json.error, 'banned');
  assert.equal((await new Client(app).post('/api/auth/request-code', { phone: '85999996666' })).json.error, 'banned');
  await app.close();
});
