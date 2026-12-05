# Painel KiCk Bot

Painel de usuários do KiCk Bot (grátis): login por número de celular (código no WhatsApp), registro de grupo por link de convite, escolha do bot (V1, V2 ou automático), renovação gratuita a cada 15 dias com aviso 1 dia antes, status dos bots e painel exclusivo do dono em `/kct-owner`.

Sem dependências para instalar: usa só o Node.js (>= 22.13, por causa do SQLite embutido).

## Estrutura

| Pasta | O que é |
|---|---|
| `src/` | Servidor (API, regras de negócio, agendador, banco SQLite) |
| `public/` | Telas (HTML/JS puros) no tema do site kickbotinfo.netlify.app |
| `test/` | 30 testes automatizados (`npm test`) |
| `bots/shared/` | Cliente do painel usado pelos dois bots |
| `bots/verify-system/` | **Kick Verify System**: bot que só envia os códigos de login |
| `bots/kick-bot/` | Arquivos para colocar no **KiCk Bot** (módulo do painel + `connect.js`) |
| `docs/IMPLANTACAO.md` | Passo a passo de instalação (leia este primeiro) |

## Rodar

```bash
cp .env.example .env      # preencha PANEL_MASTER_KEY, ADMIN_PHONES, PANEL_PUBLIC_URL
npm start
npm test
```

## Segurança (resumo)

- Segredos dos bots ficam cifrados no banco (AES-256-GCM); o segredo só aparece uma vez, na criação.
- Os bots assinam cada requisição (HMAC-SHA256 + horário) e o painel bloqueia repetições.
- Códigos de login: 6 dígitos, 5 minutos, 5 tentativas, guardados só como hash, limites por número e por IP.
- Painel do dono: código no WhatsApp + app autenticador (TOTP).
- Nunca envie o `.env` ao GitHub.
