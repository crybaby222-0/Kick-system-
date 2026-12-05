import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, bootVerify, FakeBot } from './helpers.js';

test('HMAC: assinatura correta, errada, relógio velho e repetição', async () => {
  const app = await startApp(); const vb = await bootVerify(app);
  assert.equal((await vb.heartbeat()).status, 200);
  assert.equal((await vb.call('POST', '/bot/heartbeat', {}, { badSig: true })).json.error, 'bad_signature');
  assert.equal((await vb.call('POST', '/bot/heartbeat', {}, { ts: Date.now() - 120000 })).json.error, 'stale_timestamp');
  // repetir exatamente a mesma requisição é bloqueado
  const ts = Date.now(); const body = { x: 1 };
  assert.equal((await vb.call('POST', '/bot/heartbeat', body, { ts })).status, 200);
  assert.equal((await vb.call('POST', '/bot/heartbeat', body, { ts })).json.error, 'replay');
  // outro bot com segredo errado
  const imp = new FakeBot(app, { BOT_ID: vb.id, BOT_SECRET: 'ksec_errado' });
  assert.equal((await imp.heartbeat()).json.error, 'bad_signature');
  assert.equal((await new FakeBot(app, { BOT_ID: 'bot_inexistente', BOT_SECRET: 'x' }).heartbeat()).json.error, 'bad_signature');
  await app.close();
});

test('handshake, heartbeat e detecção de offline', async () => {
  const app = await startApp(); const vb = await bootVerify(app);
  const h = await vb.call('POST', '/bot/handshake', { version: '9.9', wa_version: '2.3000.123', number: '+1 709 985 2548' });
  assert.equal(h.status, 200); assert.equal(h.json.bot.kind, 'verify');
  let st = (await fetch(app.base + '/api/status').then(r => r.json()));
  assert.equal(st.verify_online, true);
  assert.ok(!JSON.stringify(st).includes('709')); // status público não vaza número
  app.clock.offset += 100000;
  st = await fetch(app.base + '/api/status').then(r => r.json());
  assert.equal(st.verify_online, false);
  await vb.heartbeat();
  app.clock.offset += 0;
  await app.close();
});

test('ordens: entrega, reentrega após 60 s e limite de 3 tentativas', async () => {
  const app = await startApp(); const vb = await bootVerify(app);
  const id = app.svc.createOrder(vb.id, 'send_code', { phone: '5585999990001', code: '123456', text: 'x' });
  assert.equal((await vb.orders()).length, 1);
  assert.equal((await vb.orders()).length, 0);        // já enviada
  app.clock.offset += 61000; assert.equal((await vb.orders()).length, 1); // reentrega 2
  app.clock.offset += 61000; assert.equal((await vb.orders()).length, 1); // reentrega 3
  app.clock.offset += 61000; assert.equal((await vb.orders()).length, 0);
  assert.equal(app.db.get('SELECT status FROM orders WHERE id = ?', id).status, 'failed');
  await app.close();
});
