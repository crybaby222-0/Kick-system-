// Utilidades compartilhadas (sem dependências)
export const state = { csrf: { user: null, admin: null }, timers: [] };

// replaceChildren ignora valores vazios (null/false vindos de "cond && elemento"), em vez de escrever "null"/"false" na tela
const _replace = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function (...kids) { return _replace.apply(this, kids.flat(Infinity).filter(k => k != null && k !== false)); };

// Cria elementos sem innerHTML (evita XSS)
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export async function api(method, path, body, area = 'user') {
  const headers = { 'x-requested-with': 'kick' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const csrf = state.csrf[area];
  if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
  let r;
  try { r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' }); }
  catch { const e = new Error('Sem conexão com o servidor. Tente novamente.'); e.code = 'network'; throw e; }
  let j = null; try { j = await r.json(); } catch { /* resposta sem JSON */ }
  if (!r.ok || !j || j.ok === false) {
    const e = new Error(j?.message || 'Erro inesperado. Tente novamente.'); e.status = r.status; e.code = j?.error; throw e;
  }
  return j;
}

let toastTimer;
export function toast(msg) {
  const root = document.getElementById('toast-root');
  root.replaceChildren(h('div', { class: 'toast', role: 'status' }, msg));
  clearTimeout(toastTimer); toastTimer = setTimeout(() => root.replaceChildren(), 3500);
}

export const clearTimers = () => { state.timers.forEach(clearTimeout); state.timers = []; };
export const later = (fn, ms) => { const t = setTimeout(fn, ms); state.timers.push(t); return t; };

export const fmtDate = (ms) => ms ? new Date(ms).toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' }) : '—';
export const fmtDateTime = (ms) => ms ? new Date(ms).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza' }) : 'nunca';
export const fmtPhone = (p) => (p ? `+${p}` : '');
// mesma regra do servidor: sem DDI (10 ou 11 dígitos) assume Brasil
export const normPhone = (v) => { const raw = String(v || '').trim(); let d = raw.replace(/\D/g, '').replace(/^0+/, ''); if (!raw.startsWith('+') && (d.length === 10 || d.length === 11)) d = '55' + d; return d; };

export const STATUS_PT = {
  validating: 'validando', joining: 'entrando no grupo', pending: 'aguardando aprovação do grupo', active: 'ativo',
  suspended: 'suspenso', rejected: 'recusado', failed: 'falhou', removed: 'removido',
};

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copiado!'); } catch { toast('Não deu para copiar. Selecione e copie.'); }
}

// ---------- fluxo de login por código no WhatsApp (usuário e dono) ----------
export function loginFlow({ area, base, owner = false, onDone }) {
  let step = 'phone'; let phone = ''; let setup = null; let cooldown = 0; let busy = false; let message = null; let codeVal = ''; let totpVal = ''; let resendBtn = null;
  const root = h('div', { class: 'stack' });
  const say = (text, err = false) => { message = text ? { text, err } : null; };

  async function sendCode() {
    if (busy) return; busy = true; say(''); render();
    try {
      const r = await api('POST', `${base}/request-code`, { phone }, area);
      step = 'code'; cooldown = 30;
      say(r.delivered ? 'Código enviado no seu WhatsApp. Vale por alguns minutos.' : 'Pedido enviado. Se o código não chegar em instantes, peça outro.');
      tickCooldown();
    } catch (e) { say(e.message, true); }
    busy = false; render();
  }
  const resendLabel = () => (cooldown > 0 ? `Reenviar em ${cooldown}s` : 'Reenviar código');
  function tickCooldown() {
    if (cooldown <= 0) return;
    later(() => { cooldown--; if (resendBtn) { resendBtn.textContent = resendLabel(); resendBtn.disabled = busy || cooldown > 0; } tickCooldown(); }, 1000);
  }

  async function verify(code, totp) {
    if (busy) return; busy = true; say(''); render();
    try {
      const r = await api('POST', `${base}/verify`, { phone, code, ...(totp ? { totp } : {}) }, area);
      if (r.setup_required) { setup = r; say('Primeiro acesso: cadastre o app autenticador (veja abaixo) e digite o código de 6 dígitos dele.'); }
      else { state.csrf[area] = r.csrf; busy = false; return onDone(r); }
    } catch (e) { say(e.message, true); }
    busy = false; render();
  }

  function render() {
    const kids = [];
    if (step === 'phone') {
      kids.push(h('div', {},
        h('label', { class: 'lbl', for: 'ph' }, 'Número do WhatsApp (com DDI)'),
        h('input', { id: 'ph', class: 'field', inputmode: 'tel', autocomplete: 'tel', placeholder: '+55 85 91234-5678', value: phone, required: true,
          on: { input: (e) => { phone = e.target.value; }, keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); sendCode(); } } } })),
        h('button', { class: 'btn', type: 'button', disabled: busy, on: { click: sendCode } }, busy ? 'Enviando…' : 'Receber código'));
    } else {
      const code = h('input', { id: 'cd', class: 'field', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '000000', value: codeVal, required: true,
        on: { input: (e) => { codeVal = e.target.value; }, keydown: (e) => { if (e.key === 'Enter' && !owner) go(); } } });
      const totp = owner ? h('input', { id: 'tp', class: 'field', inputmode: 'numeric', maxlength: 6, placeholder: 'Código do app autenticador', value: totpVal,
        on: { input: (e) => { totpVal = e.target.value; }, keydown: (e) => { if (e.key === 'Enter') go(); } } }) : null;
      const go = () => verify(codeVal.trim(), totpVal.trim());
      resendBtn = h('button', { class: 'btn alt', type: 'button', disabled: busy || cooldown > 0, on: { click: sendCode } }, resendLabel());
      kids.push(h('p', { class: 'mono small muted' }, `Código enviado para ${fmtPhone(normPhone(phone))}`),
        h('div', {}, h('label', { class: 'lbl', for: 'cd' }, 'Código recebido no WhatsApp'), code),
        totp && h('div', {}, h('label', { class: 'lbl', for: 'tp' }, 'Verificação em duas etapas (TOTP)'), totp),
        setup && h('div', { class: 'cred' }, 'Chave do autenticador (digite no app):\n', h('span', { class: 'qr-secret' }, setup.secret), '\n\n', h('span', { class: 'small' }, setup.otpauth)),
        h('div', { class: 'bar' },
          h('button', { class: 'btn', type: 'button', disabled: busy, on: { click: go } }, busy ? 'Entrando…' : 'Entrar'),
          resendBtn,
          h('button', { class: 'chip', type: 'button', on: { click: () => { step = 'phone'; setup = null; codeVal = ''; totpVal = ''; say(''); render(); } } }, 'Trocar número')));
      setTimeout(() => (document.getElementById('cd'))?.focus(), 0);
    }
    if (message) kids.push(h('p', { class: 'msg' + (message.err ? ' err' : ''), role: message.err ? 'alert' : 'status' }, message.text));
    root.replaceChildren(...kids);
  }
  render();
  return root;
}
