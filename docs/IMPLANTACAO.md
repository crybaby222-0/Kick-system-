# Guia de implantação

Ordem: **1) painel no Hostless → 2) Kick Verify System → 3) KiCk Bot (V1 e V2) → 4) conferir no painel.**

## 1. Painel (Hostless)

1. Envie o conteúdo desta pasta para o repositório do painel no GitHub (veja "Enviar ao GitHub" abaixo) e crie o app no Hostless apontando para ele.
2. Comando de início: `npm start`. Versão do Node: **22.13 ou mais nova** (confira no Hostless; se for mais antiga, avise que o banco precisa ser trocado).
3. Variáveis de ambiente do app:

   | Variável | Valor |
   |---|---|
   | `PANEL_MASTER_KEY` | chave longa e secreta. Gere com `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. **Guarde: se perder, os segredos dos bots deixam de funcionar.** |
   | `ADMIN_PHONES` | seu número com DDI, só dígitos (ex.: `5585999990000`). Vários: separe por vírgula |
   | `PANEL_PUBLIC_URL` | endereço do painel (ex.: `https://seu-painel.hostless.app`) |
   | `DB_PATH` | caminho do banco **num volume que persiste** (ex.: `/data/painel.db`) |
   | `COOKIE_SECURE` | `true` |
   | `TRUST_PROXY` | `true` |

4. Sem volume persistente, o banco some a cada deploy. Confirme isso antes de usar de verdade.

## 2. Primeiro bot: Kick Verify System

O login (inclusive o seu) depende dele, então ele é criado por comando, no terminal do Hostless:

```bash
npm run create-bot -- "Kick Verify System" verify
```

Ele mostra `PAINEL_URL`, `BOT_ID` e `BOT_SECRET` (o segredo **não aparece de novo**). Depois:

1. Coloque a pasta `bots/verify-system/` numa hospedagem Node (Katabump, por exemplo) e rode `npm install`.
2. Variáveis: `PAINEL_URL`, `BOT_ID`, `BOT_SECRET`, `VERIFY_PHONE` (número do bot, com DDI) e `AUTH_DIR` (pasta que persiste).
3. `npm start`. No primeiro início aparece um **código de pareamento**: no WhatsApp desse número, vá em Aparelhos conectados → Conectar com número de telefone e digite o código.
4. Quando aparecer `✅ Kick Verify System conectado`, abra `/status` no painel: ele deve estar **online**.

Use um número só para isso, que não seja usado em grupos nem em outro bot.

## 3. Bots de grupo (KiCk V1 e V2)

1. Entre em `/kct-owner` → faça login com o seu número (chega um código no WhatsApp) → no primeiro acesso, cadastre o app autenticador com a chave mostrada (Google Authenticator, Authy etc.).
2. Aba **Bots** → criar bot "KiCk V1" (tipo "Bot de grupo") → copie as 3 variáveis. Repita para "KiCk V2".
3. Em cada bot (V1 e V2):
   - copie `bots/kick-bot/dados/src/utils/painel.js` e `painel-client.js` para `dados/src/utils/`;
   - substitua `dados/src/connect.js` por `bots/kick-bot/dados/src/connect.js` (se você tiver alterações próprias no seu `connect.js`, aplique só as linhas que contêm `painel`);
   - defina as variáveis `PAINEL_URL`, `BOT_ID`, `BOT_SECRET` (cada número com a sua);
   - reinicie. O console mostra `🔗 Painel conectado`.
4. **Modo estrito:** com o painel ligado, o bot só responde em grupos **ativos** no painel (conversas privadas e o dono continuam funcionando em qualquer lugar). Para desligar isso, `PAINEL_MODO_ESTRITO=false`. Grupos que já usam o bot hoje precisam ser registrados no painel (ou o modo estrito desligado) para continuar respondendo.
5. Sem as variáveis, o bot funciona exatamente como antes.

## 4. Conferir

- `/status`: Kick Verify System, KiCk V1 e KiCk V2 online.
- Faça login com outro número, registre um grupo de teste com 10+ pessoas e veja o bot entrar.
- Em `/kct-owner` → Configurações, ajuste regras e (opcional) a mensagem de doação.

## Enviar ao GitHub (Termux)

Para trocar o conteúdo do repositório antigo pelo novo:

```bash
git clone https://github.com/crybaby222-0/kick-streaming-hub
cd kick-streaming-hub
git rm -r -q .            # apaga os arquivos antigos (Lovable/Supabase)
# copie aqui todo o conteúdo da pasta nova (inclusive .gitignore e .env.example)
git add -A
git commit -m "Painel KiCk em Node (sem Lovable/Supabase)"
git push
```

O `.env` antigo do repositório tinha só chaves públicas do Supabase; o novo projeto não usa nada disso.

## Problemas comuns

- **"O login por celular está indisponível"**: o Kick Verify System está offline. Veja o console dele.
- **Bot aparece offline no painel**: confira `PAINEL_URL`, `BOT_ID` e `BOT_SECRET`; se girou a chave no painel, atualize o bot.
- **`bad_signature` no console do bot**: segredo errado ou trocado.
- **Erro 440 no Verify System**: o mesmo número está conectado em outro lugar; desligue a outra cópia.
- **Banco vazio depois de deploy**: `DB_PATH` não está num volume persistente.
