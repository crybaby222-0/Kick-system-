// Ordens atendidas pelo Kick Verify System: só "send_code".
import { OrderError } from './painel-client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createVerifyHandlers({ getSock, isOpen = () => true, gapMs = 2500, humanDelay = true, log = console } = {}) {
  let lastSend = 0; let chain = Promise.resolve();
  const done = new Map();                       // ordens já entregues (evita código duplicado em reentrega)
  const paced = (fn) => {
    const run = chain.then(async () => {
      const wait = lastSend + gapMs - Date.now(); if (wait > 0) await sleep(wait);
      try { return await fn(); } finally { lastSend = Date.now(); }
    });
    chain = run.catch(() => {});
    return run;
  };

  return {
    async send_code({ phone, text }, order) {
      if (order?.id != null && done.has(order.id)) return {};
      const sock = getSock();
      if (!sock || !isOpen()) throw new OrderError('timeout', 'bot de verificação desconectado do WhatsApp');
      const digits = String(phone || '').replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) throw new OrderError('no_whatsapp');
      const msg = String(text || '').slice(0, 300);
      if (!msg) throw new OrderError('failed', 'mensagem vazia');

      // confirma que o número tem WhatsApp e usa o JID que o WhatsApp devolve (resolve o 9º dígito de números brasileiros)
      let jid;
      try {
        const r = await sock.onWhatsApp(`${digits}@s.whatsapp.net`);
        if (!r?.[0]?.exists) throw new OrderError('no_whatsapp');
        jid = r[0].jid;
      } catch (e) { if (e instanceof OrderError) throw e; throw new OrderError('timeout', e.message); }

      await paced(async () => {
        try {
          if (humanDelay) { await sock.sendPresenceUpdate('composing', jid); await sleep(700 + Math.random() * 900); }
          await sock.sendMessage(jid, { text: msg });
          if (humanDelay) await sock.sendPresenceUpdate('paused', jid);
        } catch (e) { throw new OrderError('failed', e.message); }
      });
      if (order?.id != null) { done.set(order.id, Date.now()); if (done.size > 500) for (const k of [...done.keys()].slice(0, 250)) done.delete(k); }
      log.log?.(`✉️ Código enviado para ${digits.slice(0, 4)}…${digits.slice(-2)}`);
      return {};
    },
  };
}
