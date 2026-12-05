// Uso (no servidor do painel):
//   node --disable-warning=ExperimentalWarning src/cli.js create-bot "Kick Verify System" verify
//   node --disable-warning=ExperimentalWarning src/cli.js create-bot "KiCk V1" group
//   node --disable-warning=ExperimentalWarning src/cli.js list-bots
// Serve para criar o primeiro bot (o de verificação), já que o login do dono depende dele.
import { createApp } from './server.js';

const [cmd, name, kind] = process.argv.slice(2);
const app = createApp();
try {
  if (cmd === 'create-bot') {
    if (!name || !['group', 'verify'].includes(kind)) {
      console.error('Uso: create-bot "<nome>" <group|verify>'); process.exitCode = 1;
    } else if (app.db.get('SELECT 1 AS x FROM bots WHERE name = ?', name)) {
      console.error('Já existe um bot com esse nome.'); process.exitCode = 1;
    } else {
      const { bot, secret } = app.svc.createBot({ name, kind });
      app.db.audit('cli', 'bot_create', { id: bot.id, name, kind });
      console.log('\nBot criado. Configure no bot estas variáveis (o segredo NÃO será mostrado de novo):\n');
      console.log(`PAINEL_URL=${app.config.publicUrl}\nBOT_ID=${bot.id}\nBOT_SECRET=${secret}\n`);
    }
  } else if (cmd === 'list-bots') {
    for (const b of app.svc.listBots()) console.log(`${b.id}  ${b.kind.padEnd(6)}  ${b.name}  ${b.online ? 'online' : 'offline'}  grupos=${b.groups}`);
  } else {
    console.log('Comandos: create-bot "<nome>" <group|verify> | list-bots');
  }
} finally { await app.close(); }
