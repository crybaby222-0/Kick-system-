import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, bootVerify, userLogin, INVITE } from './helpers.js';

const DAY = 86400000;

async function setup(extra) {
  const app = await startApp(extra); const inbox = {};
  const vb = await bootVerify(app);
  const mk = async (name, capacity) => {
    const { bot, secret } = app.svc.createBot({ name, kind: 'group', capacity });
    const { FakeBot } = await import('./helpers.js');
    const fb = new FakeBot(app, { BOT_ID: bot.id, BOT_SECRET: secret }); fb.dbId = bot.id; await fb.heartbeat(); return fb;
  };
  return { app, inbox, vb, mk };
}

// o bot de grupo atende invite_info e join como o bot real faria
async function serveGroups(bot, { size = 25, jid = '120363000000000001@g.us', name = 'Meu Grupo', pending = false, inviteError = null } = {}) {
  const done = [];
  for (const o of await bot.orders()) {
    if (o.type === 'invite_info') done.push(await bot.result(o.id, !inviteError, inviteError ? {} : { jid, name, size }, inviteError));
    else if (o.type === 'join') done.push(await bot.result(o.id, true, { jid, name, pending }));
    else done.push(await bot.result(o.id, true, {}));
  }
  return done;
}

test('registrar grupo: valida, entra e ativa por 15 dias', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  const { client } = await userLogin(app, inbox, vb, '85988880001');
  const r = await client.post('/api/groups', { link: INVITE('A'), bot: b1.dbId });
  assert.equal(r.status, 200); assert.equal(r.json.group.status, 'validating');
  await serveGroups(b1);                         // invite_info -> cria ordem join
  assert.equal((await client.get('/api/groups')).json.groups[0].status, 'joining');
  await serveGroups(b1);                         // join -> ativo
  const g = (await client.get('/api/groups')).json.groups[0];
  assert.equal(g.status, 'active'); assert.equal(g.name, 'Meu Grupo'); assert.equal(g.days_left, 15); assert.equal(g.can_renew, false);
  const act = (await b1.call('GET', '/bot/active-groups')).json;
  assert.deepEqual(act.active, ['120363000000000001@g.us']);
  await app.close();
});

test('rejeita grupo com menos de 10 participantes, link inválido e grupo repetido', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  const { client } = await userLogin(app, inbox, vb, '85988880002');
  assert.equal((await client.post('/api/groups', { link: 'https://exemplo.com/x', bot: 'auto' })).json.error, 'invalid_link');
  await client.post('/api/groups', { link: INVITE('B'), bot: 'auto' });
  await serveGroups(b1, { size: 7 });
  const g = (await client.get('/api/groups')).json.groups[0];
  assert.equal(g.status, 'rejected'); assert.match(g.reason, /pelo menos 10 participantes \(tem 7\)/);
  assert.equal(app.db.all("SELECT * FROM orders WHERE type='join'").length, 0); // nunca tentou entrar
  // mesmo grupo (jid) registrado duas vezes
  await client.post('/api/groups', { link: INVITE('C'), bot: 'auto' }); await serveGroups(b1, { jid: 'dup@g.us' }); await serveGroups(b1, { jid: 'dup@g.us' });
  await client.post('/api/groups', { link: INVITE('D'), bot: 'auto' }); await serveGroups(b1, { jid: 'dup@g.us' });
  const list = (await client.get('/api/groups')).json.groups;
  assert.equal(list[0].status, 'rejected'); assert.match(list[0].reason, /já está registrado/);
  assert.equal((await client.post('/api/groups', { link: INVITE('C'), bot: 'auto' })).json.error, 'already_registered');
  await app.close();
});

test('seleção de bot: automático, offline, pausado e lotado', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1', 1); const b2 = await mk('KiCk V2', 1);
  const { client } = await userLogin(app, inbox, vb, '85988880003');
  const a = await client.post('/api/groups', { link: INVITE('E'), bot: 'auto' });
  assert.equal(a.status, 200);
  const first = a.json.group.bot.name;
  const b = await client.post('/api/groups', { link: INVITE('F'), bot: 'auto' });
  assert.notEqual(b.json.group.bot.name, first);                     // escolheu o outro (menos grupos)
  assert.equal((await client.post('/api/groups', { link: INVITE('G'), bot: 'auto' })).json.error, 'no_bot_available'); // ambos lotados
  assert.equal((await client.post('/api/groups', { link: INVITE('G'), bot: b1.dbId })).json.error, 'bot_full');
  app.db.run('UPDATE bots SET capacity = 5'); app.db.run('UPDATE bots SET paused = 1 WHERE id = ?', b1.dbId);
  assert.equal((await client.post('/api/groups', { link: INVITE('G'), bot: b1.dbId })).json.error, 'bot_paused');
  app.clock.offset += 100000; await b2.heartbeat();                  // b1 e vb ficam offline, b2 volta
  app.db.run('UPDATE bots SET paused = 0');
  assert.equal((await client.post('/api/groups', { link: INVITE('G'), bot: b1.dbId })).json.error, 'bot_offline');
  assert.equal((await client.get('/api/bots')).json.bots.find(x => x.id === b1.dbId).available, false);
  await app.close();
});

test('renovação: janela de 3 dias, soma 15 dias a partir do vencimento', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  const { client } = await userLogin(app, inbox, vb, '85988880004');
  await client.post('/api/groups', { link: INVITE('H'), bot: 'auto' }); await serveGroups(b1); await serveGroups(b1);
  const id = (await client.get('/api/groups')).json.groups[0].id;
  assert.equal((await client.post(`/api/groups/${id}/renew`)).json.error, 'too_early');
  app.clock.offset += 12.5 * DAY;                                    // faltam 2,5 dias
  const r = await client.post(`/api/groups/${id}/renew`);
  assert.equal(r.status, 200); assert.equal(r.json.group.days_left, 18); // 2,5 + 15 = 17,5 -> 18
  assert.equal((await client.post(`/api/groups/${id}/renew`)).json.error, 'too_early'); // não acumula
  await app.close();
});

test('agendador: aviso 1 dia antes (uma vez), suspensão, retorno e saída após tolerância', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  app.db.setSetting('session_days', 90);                             // o teste avança mais de 30 dias
  const { client } = await userLogin(app, inbox, vb, '85988880005');
  await client.post('/api/groups', { link: INVITE('I'), bot: 'auto' }); await serveGroups(b1); await serveGroups(b1);
  const id = (await client.get('/api/groups')).json.groups[0].id;

  app.clock.offset += 14.2 * DAY;                                    // falta menos de 1 dia
  assert.equal(app.svc.tick().warned, 1);
  assert.equal(app.svc.tick().warned, 0);                            // não repete
  const pulled = await b1.orders();
  for (const o of pulled) await b1.result(o.id, true, {});          // o bot confirma a entrega
  const notices = pulled.filter(o => o.type === 'notice');
  assert.equal(notices.length, 1); assert.match(notices[0].payload.text, /vence amanhã/); assert.match(notices[0].payload.text, /painel\.teste/);

  app.clock.offset += 1 * DAY;                                       // venceu
  assert.equal(app.svc.tick().suspended, 1);
  let g = (await client.get('/api/groups')).json.groups[0];
  assert.equal(g.status, 'suspended');
  const pulled2 = await b1.orders(); for (const o of pulled2) await b1.result(o.id, true, {});
  assert.deepEqual(pulled2.map(o => o.type).sort(), ['notice', 'suspend']);
  assert.deepEqual((await b1.call('GET', '/bot/active-groups')).json.suspended, ['120363000000000001@g.us']);

  // renovou dentro da tolerância: volta sem novo convite
  app.clock.offset += 1 * DAY;
  const rn = await client.post(`/api/groups/${id}/renew`);
  assert.equal(rn.json.group.status, 'active');
  const pulled3 = await b1.orders(); for (const o of pulled3) await b1.result(o.id, true, {});
  assert.ok(pulled3.map(o => o.type).includes('resume'));

  // outro ciclo sem renovar: suspende e, após 3 dias, o bot sai
  app.clock.offset += 16 * DAY; app.svc.tick();
  assert.equal((await client.get('/api/groups')).json.groups[0].status, 'suspended');
  app.clock.offset += 3.1 * DAY; assert.equal(app.svc.tick().left, 1);
  assert.equal((await client.get('/api/groups')).json.groups.length, 0);   // removido some da lista
  assert.ok((await b1.orders()).map(o => o.type).includes('leave'));
  await app.close();
});

test('grupo com aprovação de admin fica pendente e ativa pelo evento "joined"', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  const { client } = await userLogin(app, inbox, vb, '85988880006');
  await client.post('/api/groups', { link: INVITE('J'), bot: 'auto' }); await serveGroups(b1); await serveGroups(b1, { pending: true });
  assert.equal((await client.get('/api/groups')).json.groups[0].status, 'pending');
  await b1.event({ type: 'joined', jid: '120363000000000001@g.us', name: 'Grupo Aprovado' });
  const g = (await client.get('/api/groups')).json.groups[0];
  assert.equal(g.status, 'active'); assert.equal(g.name, 'Grupo Aprovado');
  await b1.event({ type: 'removed', jid: '120363000000000001@g.us' });
  assert.equal((await client.get('/api/groups')).json.groups.length, 0);
  await app.close();
});

test('erros do bot viram mensagens claras; usuário só vê os próprios grupos', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  const u1 = (await userLogin(app, inbox, vb, '85988880007')).client;
  const u2 = (await userLogin(app, inbox, vb, '85988880008')).client;
  await u1.post('/api/groups', { link: INVITE('K'), bot: 'auto' }); await serveGroups(b1, { inviteError: 'expired_link' });
  const g = (await u1.get('/api/groups')).json.groups[0];
  assert.equal(g.status, 'rejected'); assert.match(g.reason, /expirou ou foi revogado/);
  assert.equal((await u2.get(`/api/groups/${g.id}`)).status, 404);
  assert.equal((await u2.post(`/api/groups/${g.id}/renew`)).status, 404);
  assert.equal((await u2.get('/api/groups')).json.groups.length, 0);
  await app.close();
});

test('remover bot do grupo manda ordem de saída; limite de grupos por conta', async () => {
  const { app, inbox, vb, mk } = await setup();
  const b1 = await mk('KiCk V1');
  const { client } = await userLogin(app, inbox, vb, '85988880009');
  app.db.setSetting('max_groups_per_user', 2);
  await client.post('/api/groups', { link: INVITE('L'), bot: 'auto' }); await serveGroups(b1, { jid: 'l@g.us' }); await serveGroups(b1, { jid: 'l@g.us' });
  const id = (await client.get('/api/groups')).json.groups[0].id;
  assert.equal((await client.del(`/api/groups/${id}`)).status, 200);
  assert.deepEqual((await b1.orders()).map(o => o.type), ['leave']);
  await client.post('/api/groups', { link: INVITE('M'), bot: 'auto' }); await client.post('/api/groups', { link: INVITE('N'), bot: 'auto' });
  assert.equal((await client.post('/api/groups', { link: INVITE('O'), bot: 'auto' })).json.error, 'limit_reached');
  await app.close();
});
