import { state, h, api, toast, clearTimers, later, fmtDate, fmtDateTime, fmtPhone, STATUS_PT, loginFlow } from './core.js';

const app = document.getElementById('app');
const setTitle = (t) => { document.title = t ? `${t} — Painel KiCk` : 'Painel KiCk Bot'; };

// ---------- roteador ----------
const routes = {
  '/': renderHome,
  '/status': renderStatus,
  '/suporte': renderSuporte,
  '/kct-owner': async () => { const m = await import('./owner.js'); return m.renderOwner(app); },
};

export function navigate(path, replace = false) {
  if (location.pathname !== path) history[replace ? 'replaceState' : 'pushState']({}, '', path);
  render();
}
async function render() {
  clearTimers();
  const path = location.pathname.replace(/\/+$/, '') || '/';
  document.querySelectorAll('#nav a').forEach(a => a.removeAttribute('aria-current'));
  document.querySelector(`#nav a[href="${path}"]`)?.setAttribute('aria-current', 'page');
  const fn = routes[path] || renderNotFound;
  app.replaceChildren(h('p', { class: 'mono muted' }, 'Carregando…'));
  try { await fn(); } catch (e) { console.error(e); app.replaceChildren(h('section', {}, h('h2', {}, 'Ops'), h('p', {}, 'Não deu para carregar esta página. Tente de novo em alguns minutos.'))); }
  window.scrollTo(0, 0);
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault(); navigate(a.getAttribute('href'));
});
window.addEventListener('popstate', render);

// ---------- páginas simples ----------
function renderNotFound() {
  setTitle('Não encontrado');
  app.replaceChildren(h('section', {}, h('div', { class: 'eyebrow' }, 'Erro 404'), h('h2', {}, 'Página não encontrada'),
    h('p', {}, 'Esse endereço não existe ou mudou de lugar.'), h('div', { class: 'cta' }, h('a', { class: 'btn', href: '/', 'data-link': true }, 'Voltar ao início'))));
}

function renderSuporte() {
  setTitle('Suporte');
  app.replaceChildren(h('section', {},
    h('div', { class: 'eyebrow' }, 'Fale com a gente'), h('h2', {}, 'Suporte'),
    h('div', { class: 'contact' },
      h('div', { class: 'ct' }, h('h3', {}, 'WhatsApp'), h('div', { class: 'val' }, '+1 (709) 985-2548'),
        h('div', { class: 'row' }, h('a', { class: 'btn', href: 'https://wa.me/17099852548', rel: 'noopener' }, 'Chamar no WhatsApp'))),
      h('div', { class: 'ct' }, h('h3', {}, 'E-mail'), h('div', { class: 'val' }, 'kickbotteam1000000000@gmail.com'),
        h('div', { class: 'row' }, h('a', { class: 'btn alt', href: 'mailto:kickbotteam1000000000@gmail.com' }, 'Mandar e-mail')))),
    h('div', { class: 'faq' },
      h('details', {}, h('summary', {}, 'Perdi o acesso ao meu número'), h('p', {}, 'Só o dono pode trocar o número da sua conta. Chame no WhatsApp ou mande e-mail.')),
      h('details', {}, h('summary', {}, 'Preciso pagar alguma coisa?'), h('p', {}, 'Não. Tudo é grátis, inclusive a renovação a cada 15 dias.')),
      h('details', {}, h('summary', {}, 'Por que meu grupo precisa de 10 pessoas?'), h('p', {}, 'Para o bot ser usado de verdade e não ocupar vaga à toa. O mínimo é de 10 participantes.')),
      h('details', {}, h('summary', {}, 'O que acontece se eu não renovar?'), h('p', {}, 'O bot para de responder no grupo. Você tem alguns dias de tolerância para renovar sem precisar de novo convite; depois disso, o bot sai do grupo.')))));
}

async function renderStatus() {
  setTitle('Status dos bots');
  const draw = async () => {
    let data; let err = null;
    try { data = await api('GET', '/api/status'); } catch (e) { err = e.message; }
    app.replaceChildren(h('section', {},
      h('div', { class: 'eyebrow' }, 'Atualiza a cada 30 s'), h('h2', {}, 'Status dos bots'),
      err && h('p', { class: 'msg err' }, 'Status indisponível agora.'),
      data && data.bots.length === 0 && h('p', { class: 'mono muted' }, 'Nenhum bot conectado ao painel ainda.'),
      data && h('div', { class: 'grid' }, data.bots.map(b => h('div', { class: 'card' },
        h('h3', {}, b.name),
        h('div', { class: 'ex', style: { marginTop: 0 } },
          h('span', { class: 'pill' }, b.online ? 'online' : 'offline'),
          b.paused && h('span', { class: 'pill' }, 'pausado'),
          h('span', { class: 'pill' }, b.kind === 'verify' ? 'verificação' : 'grupos')),
        b.kind === 'group' && h('div', { class: 'k' }, `${b.groups}/${b.capacity}`),
        b.kind === 'group' && h('p', { class: 'mono small muted' }, b.available ? 'Tem vaga' : 'Sem vaga no momento'))))));
    later(draw, 30000);
  };
  await draw();
}

// ---------- entrar / meus grupos ----------
async function renderHome() {
  let me = null;
  try { me = await api('GET', '/api/me'); state.csrf.user = me.csrf; } catch (e) { if (e.status && e.status !== 401 && e.code !== 'banned') throw e; if (e.code === 'banned') toast(e.message); }
  document.getElementById('nav-home').textContent = me ? 'Meus grupos' : 'Entrar';
  if (!me) return renderLogin();
  return renderDashboard(me.user);
}

function renderLogin() {
  setTitle('Entrar');
  app.replaceChildren(h('section', { class: 'narrow' },
    h('div', { class: 'eyebrow' }, 'Painel'), h('h2', {}, 'Entrar'),
    h('p', { class: 'muted' }, 'Sem senha: você recebe um código no seu WhatsApp. Se for o primeiro acesso, a conta é criada na hora.'),
    loginFlow({ area: 'user', base: '/api/auth', onDone: () => renderHome() })));
}

async function renderDashboard(user) {
  setTitle('Meus grupos');
  const cfg = await api('GET', '/api/config');
  const listBox = h('div', { class: 'grid' });
  const botSel = h('select', { id: 'bot', class: 'field' });
  const linkIn = h('input', { id: 'lnk', class: 'field', placeholder: 'https://chat.whatsapp.com/…', autocomplete: 'off', inputmode: 'url' });
  const regMsg = h('p', { class: 'msg' });
  const regBtn = h('button', { class: 'btn', type: 'button' }, 'Registrar grupo');

  async function loadBots() {
    const { bots } = await api('GET', '/api/bots');
    botSel.replaceChildren(h('option', { value: 'auto' }, 'Automático (o que estiver disponível)'),
      ...bots.map(b => h('option', { value: b.id, disabled: !b.available }, `${b.name} — ${b.online ? 'online' : 'offline'} · ${b.groups}/${b.capacity}${b.paused ? ' · pausado' : ''}`)));
  }
  async function loadGroups() {
    const { groups } = await api('GET', '/api/groups');
    listBox.replaceChildren(...(groups.length ? groups.map(groupCard) : [h('p', { class: 'mono muted' }, 'Você ainda não registrou nenhum grupo.')]));
    if (groups.some(g => ['validating', 'joining'].includes(g.status))) later(() => loadGroups().catch(() => {}), 4000);
  }

  function groupCard(g) {
    const status = STATUS_PT[g.status] || g.status;
    const open = ['active', 'suspended'].includes(g.status);
    const renew = h('button', { class: 'btn sm', type: 'button', disabled: !g.can_renew, on: { click: async (e) => {
      e.target.disabled = true;
      try { await api('POST', `/api/groups/${g.id}/renew`); toast('Prazo renovado! Obrigado por usar o KiCk 💜'); } catch (er) { toast(er.message); }
      loadGroups(); loadBots();
    } } }, 'Renovar (grátis)');
    const del = h('button', { class: 'btn sm alt', type: 'button', on: { click: async () => {
      if (!confirm('Tirar o bot deste grupo? Você poderá registrar de novo depois.')) return;
      try { await api('DELETE', `/api/groups/${g.id}`); toast('Pedido enviado. O bot vai sair do grupo.'); } catch (er) { toast(er.message); }
      loadGroups(); loadBots();
    } } }, 'Remover bot');
    return h('div', { class: 'card' },
      h('h3', {}, g.name || 'Validando o grupo…'),
      h('div', { class: 'ex', style: { marginTop: 0 } }, h('span', { class: 'pill' }, status), g.bot && h('span', { class: 'pill' }, g.bot.name), g.size && h('span', { class: 'pill' }, `${g.size} membros`)),
      open && h('div', { class: 'k' }, g.days_left > 0 ? `${g.days_left} dia${g.days_left === 1 ? '' : 's'}` : 'vencido'),
      open && h('p', { class: 'mono small muted' }, g.status === 'suspended'
        ? `Bot pausado. Renove até ${fmtDate(g.grace_until)} ou ele sai do grupo.`
        : `Vence em ${fmtDate(g.expires_at)}.${g.can_renew ? '' : ` Renovação abre em ${fmtDate(g.renew_from)}.`}`),
      g.reason && h('p', { class: 'mono small' }, g.reason),
      h('div', { class: 'actions' }, open && renew, g.status !== 'removed' && del));
  }

  regBtn.addEventListener('click', async () => {
    regBtn.disabled = true; regMsg.className = 'msg'; regMsg.textContent = '';
    try {
      await api('POST', '/api/groups', { link: linkIn.value.trim(), bot: botSel.value });
      linkIn.value = ''; regMsg.textContent = 'Recebido! Estamos conferindo o grupo e o bot vai entrar em instantes.';
    } catch (e) { regMsg.className = 'msg err'; regMsg.textContent = e.message; }
    regBtn.disabled = false; loadGroups(); loadBots();
  });

  const logout = async (all) => { try { await api('POST', all ? '/api/auth/logout-all' : '/api/auth/logout'); } catch { /* sessão já encerrada */ } state.csrf.user = null; renderHome(); };

  app.replaceChildren(h('section', {},
    h('div', { class: 'eyebrow' }, `Conta ${fmtPhone(user.phone)}`), h('h2', {}, 'Meus grupos'),
    cfg.donation && h('div', { class: 'donate' }, h('div', { class: 'eyebrow' }, 'Apoie o KiCk (opcional)'), h('p', {}, cfg.donation.text), cfg.donation.link && h('p', { class: 'mono' }, cfg.donation.link)),
    h('div', { class: 'card', style: { marginTop: '24px' } },
      h('h3', {}, 'Registrar grupo'),
      h('p', { class: 'small muted' }, `O grupo precisa ter pelo menos ${cfg.min_members} participantes. O prazo é de ${cfg.duration_days} dias e a renovação é grátis.`),
      h('label', { class: 'lbl', for: 'lnk' }, 'Link de convite do grupo'), linkIn,
      h('label', { class: 'lbl', for: 'bot' }, 'Qual bot você quer?'), botSel,
      h('div', { class: 'bar' }, regBtn), regMsg),
    listBox,
    h('div', { class: 'bar', style: { marginTop: '28px' } },
      h('button', { class: 'chip', type: 'button', on: { click: () => logout(false) } }, 'Sair'),
      h('button', { class: 'chip', type: 'button', on: { click: () => logout(true) } }, 'Sair de todos os aparelhos'))));
  await Promise.all([loadBots(), loadGroups()]);
}

render();
