import { state, h, api, toast, later, fmtDate, fmtDateTime, fmtPhone, STATUS_PT, loginFlow, copyText } from './core.js';

const A = (m, p, b) => api(m, p, b, 'admin');
const TABS = [['visao', 'Visão geral'], ['bots', 'Bots'], ['grupos', 'Grupos'], ['usuarios', 'Usuários'], ['config', 'Configurações'], ['auditoria', 'Auditoria']];
let tab = 'visao';

export async function renderOwner(app) {
  document.title = 'Painel do dono — Painel KiCk';
  let ok = false;
  try { const me = await A('GET', '/api/admin/me'); state.csrf.admin = me.csrf; ok = true; } catch { /* sem sessão */ }
  if (!ok) {
    app.replaceChildren(h('section', { class: 'narrow' },
      h('div', { class: 'eyebrow' }, 'Somente o dono'), h('h2', {}, 'Painel do dono'),
      h('p', { class: 'muted' }, 'Código no WhatsApp e, depois, o código do app autenticador.'),
      loginFlow({ area: 'admin', base: '/api/admin/auth', owner: true, onDone: () => renderOwner(app) })));
    return;
  }
  const box = h('div', {});
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const drawTabs = () => tabs.replaceChildren(...TABS.map(([id, label]) => h('button', { class: 'chip', type: 'button', role: 'tab', 'aria-current': String(tab === id),
    on: { click: () => { tab = id; drawTabs(); load(); } } }, label)));
  const load = async () => {
    box.replaceChildren(h('p', { class: 'mono muted' }, 'Carregando…'));
    try { await VIEWS[tab](box, load); } catch (e) {
      if (e.status === 401) return renderOwner(app);
      box.replaceChildren(h('p', { class: 'msg err' }, e.message));
    }
  };
  app.replaceChildren(h('section', {},
    h('div', { class: 'eyebrow' }, 'Somente o dono'), h('h2', {}, 'Painel do dono'), tabs, box,
    h('div', { class: 'bar', style: { marginTop: '28px' } }, h('button', { class: 'chip', type: 'button', on: { click: async () => { try { await A('POST', '/api/admin/auth/logout'); } catch { /* já saiu */ } state.csrf.admin = null; renderOwner(app); } } }, 'Sair do painel'))));
  drawTabs(); await load();
}

const act = async (fn, okMsg, reload) => { try { await fn(); if (okMsg) toast(okMsg); } catch (e) { toast(e.message); } reload?.(); };
const pill = (t) => h('span', { class: 'pill' }, t);

// ---------- visão geral ----------
async function viewVisao(box) {
  const o = await A('GET', '/api/admin/overview');
  const stat = (n, label) => h('div', { class: 'stat' }, h('b', {}, String(n)), h('span', {}, label));
  box.replaceChildren(
    h('div', { class: 'stats' }, stat(o.users, 'usuários'), stat(o.groups.active || 0, 'grupos ativos'), stat((o.groups.pending || 0) + (o.groups.validating || 0) + (o.groups.joining || 0), 'em andamento'),
      stat(o.expiring_24h, 'vencem em 24 h'), stat(o.orders_pending, 'ordens na fila')),
    h('div', { class: 'grid' }, o.bots.map(b => h('div', { class: 'card' },
      h('h3', {}, b.name), h('div', { class: 'ex', style: { marginTop: 0 } }, pill(b.online ? 'online' : 'offline'), b.paused && pill('pausado'), pill(b.kind === 'verify' ? 'verificação' : 'grupos')),
      b.kind === 'group' && h('div', { class: 'k' }, `${b.groups}/${b.capacity}`),
      h('div', { class: 'kv' }, h('span', {}, h('b', {}, 'Última batida: '), fmtDateTime(b.last_seen)), b.info?.version && h('span', {}, h('b', {}, 'Versão: '), b.info.version),
        b.info?.wa_version && h('span', {}, h('b', {}, 'WhatsApp: '), b.info.wa_version), b.info?.last_error && h('span', {}, h('b', {}, 'Último erro: '), b.info.last_error))))),
    o.bots.length === 0 && h('p', { class: 'mono muted' }, 'Nenhum bot criado ainda. Vá em "Bots".'));
}

// ---------- bots ----------
function credBox(r) {
  const c = r.credentials;
  const text = `PAINEL_URL=${c.PAINEL_URL}\nBOT_ID=${c.BOT_ID}\nBOT_SECRET=${c.BOT_SECRET}`;
  return h('div', { class: 'card' }, h('h3', {}, 'Credenciais do bot'), h('p', { class: 'small' }, r.note),
    h('div', { class: 'cred' }, text), h('div', { class: 'actions' }, h('button', { class: 'btn sm', type: 'button', on: { click: () => copyText(text) } }, 'Copiar')));
}
async function viewBots(box, reload) {
  const { bots } = await A('GET', '/api/admin/bots');
  const nome = h('input', { class: 'field', id: 'bn', placeholder: 'KiCk V1' });
  const tipo = h('select', { class: 'field', id: 'bk' }, h('option', { value: 'group' }, 'Bot de grupo'), h('option', { value: 'verify' }, 'Verificação (envia códigos)'));
  const num = h('input', { class: 'field', id: 'bp', placeholder: 'Número do bot (opcional)', inputmode: 'tel' });
  const created = h('div', {});
  const criar = h('button', { class: 'btn', type: 'button', on: { click: async () => {
    try { const r = await A('POST', '/api/admin/bots', { name: nome.value, kind: tipo.value, phone: num.value || undefined }); created.replaceChildren(credBox(r)); nome.value = ''; num.value = ''; toast('Bot criado'); await refreshList(); }
    catch (e) { toast(e.message); }
  } } }, 'Criar bot');
  const list = h('div', { class: 'grid' });
  const refreshList = async () => {
    const { bots: bs } = await A('GET', '/api/admin/bots');
    list.replaceChildren(...bs.map(b => h('div', { class: 'card' },
      h('h3', {}, b.name), h('div', { class: 'ex', style: { marginTop: 0 } }, pill(b.online ? 'online' : 'offline'), b.paused && pill('pausado'), pill(b.kind === 'verify' ? 'verificação' : 'grupos')),
      b.kind === 'group' && h('div', { class: 'k' }, `${b.groups}/${b.capacity}`),
      h('div', { class: 'kv' }, h('span', {}, h('b', {}, 'ID: '), b.id), b.phone && h('span', {}, h('b', {}, 'Número: '), fmtPhone(b.phone)), h('span', {}, h('b', {}, 'Última batida: '), fmtDateTime(b.last_seen))),
      h('div', { class: 'actions' },
        h('button', { class: 'btn sm alt', type: 'button', on: { click: () => act(() => A('PATCH', `/api/admin/bots/${b.id}`, { paused: !b.paused }), b.paused ? 'Bot retomado' : 'Bot pausado', refreshList) } }, b.paused ? 'Retomar' : 'Pausar'),
        b.kind === 'group' && h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { const v = prompt('Capacidade (grupos)', String(b.capacity)); if (v) act(() => A('PATCH', `/api/admin/bots/${b.id}`, { capacity: Number(v) }), 'Capacidade atualizada', refreshList); } } }, 'Capacidade'),
        h('button', { class: 'btn sm alt', type: 'button', on: { click: async () => { if (!confirm('Gerar nova chave? A chave atual para de funcionar na hora.')) return; try { const r = await A('POST', `/api/admin/bots/${b.id}/rotate`); created.replaceChildren(credBox(r)); window.scrollTo(0, 0); } catch (e) { toast(e.message); } } } }, 'Nova chave'),
        h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { if (confirm(`Excluir o bot ${b.name}?`)) act(() => A('DELETE', `/api/admin/bots/${b.id}`), 'Bot excluído', refreshList); } } }, 'Excluir')))));
    if (!bs.length) list.replaceChildren(h('p', { class: 'mono muted' }, 'Nenhum bot ainda.'));
  };
  box.replaceChildren(created,
    h('div', { class: 'card', style: { margin: '18px 0' } }, h('h3', {}, 'Criar bot'),
      h('label', { class: 'lbl', for: 'bn' }, 'Nome'), nome, h('label', { class: 'lbl', for: 'bk' }, 'Tipo'), tipo, h('label', { class: 'lbl', for: 'bp' }, 'Número'), num, h('div', { class: 'bar' }, criar)),
    list);
  await refreshList();
}

// ---------- grupos ----------
async function viewGrupos(box) {
  const q = h('input', { class: 'field', placeholder: 'Buscar por nome, número ou ID do grupo' });
  const st = h('select', { class: 'field', style: { flex: '0 1 220px' } }, h('option', { value: '' }, 'Todos os status'), ...Object.entries(STATUS_PT).map(([k, v]) => h('option', { value: k }, v)));
  const list = h('div', {});
  const draw = async () => {
    const { groups } = await A('GET', `/api/admin/groups?limit=100&q=${encodeURIComponent(q.value)}&status=${encodeURIComponent(st.value)}`);
    list.replaceChildren(...(groups.length ? groups.map(g => h('div', { class: 'list-row' },
      h('div', {}, h('b', {}, g.name || '(sem nome)'), ' ', pill(STATUS_PT[g.status] || g.status), ' ', g.bot && pill(g.bot.name)),
      h('div', { class: 'kv' }, h('span', {}, h('b', {}, 'Dono: '), fmtPhone(g.user_phone)), h('span', {}, h('b', {}, 'Vence: '), fmtDate(g.expires_at), g.days_left != null ? ` (${g.days_left} d)` : ''), g.jid && h('span', {}, h('b', {}, 'JID: '), g.jid), g.reason && h('span', {}, h('b', {}, 'Motivo: '), g.reason)),
      h('div', { class: 'actions' },
        ['active', 'suspended'].includes(g.status) && h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { const d = prompt('Estender por quantos dias?', '15'); if (d) act(() => A('POST', `/api/admin/groups/${g.id}/extend`, { days: Number(d) }), 'Prazo estendido', draw); } } }, 'Estender'),
        g.status === 'active' && h('button', { class: 'btn sm alt', type: 'button', on: { click: () => act(() => A('POST', `/api/admin/groups/${g.id}/suspend`), 'Grupo suspenso', draw) } }, 'Suspender'),
        ['validating', 'joining', 'pending', 'active', 'suspended'].includes(g.status) && h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { if (confirm('Remover o bot deste grupo?')) act(() => A('POST', `/api/admin/groups/${g.id}/remove`), 'Removido', draw); } } }, 'Remover'),
        h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { if (confirm('Banir este grupo? Ele não poderá ser registrado de novo.')) act(() => A('POST', `/api/admin/groups/${g.id}/ban`, {}), 'Grupo banido', draw); } } }, 'Banir')))) : [h('p', { class: 'mono muted' }, 'Nenhum grupo encontrado.')]));
  };
  q.addEventListener('input', () => { clearTimeout(q._t); q._t = setTimeout(draw, 300); });
  st.addEventListener('change', draw);
  box.replaceChildren(h('div', { class: 'bar' }, q, st), list); await draw();
}

// ---------- usuários ----------
async function viewUsuarios(box) {
  const q = h('input', { class: 'field', placeholder: 'Buscar por número' });
  const list = h('div', {});
  const banPhone = h('input', { class: 'field', placeholder: 'Banir um número (com DDI)', inputmode: 'tel' });
  const draw = async () => {
    const { users } = await A('GET', `/api/admin/users?limit=100&q=${encodeURIComponent(q.value)}`);
    list.replaceChildren(...(users.length ? users.map(u => h('div', { class: 'list-row' },
      h('div', {}, h('b', {}, fmtPhone(u.phone)), ' ', u.banned ? pill('banido') : null),
      h('div', { class: 'kv' }, h('span', {}, h('b', {}, 'Criado: '), fmtDate(u.created_at)), h('span', {}, h('b', {}, 'Último acesso: '), fmtDateTime(u.last_login)), h('span', {}, h('b', {}, 'Grupos: '), String(u.groups)), u.ban_reason && h('span', {}, h('b', {}, 'Motivo: '), u.ban_reason)),
      h('div', { class: 'actions' },
        h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { if (u.banned) act(() => A('POST', `/api/admin/users/${u.id}/ban`, { banned: false }), 'Desbanido', draw); else { const r = prompt('Motivo do banimento (opcional)', '') ; if (r !== null) act(() => A('POST', `/api/admin/users/${u.id}/ban`, { reason: r }), 'Banido', draw); } } } }, u.banned ? 'Desbanir' : 'Banir'),
        h('button', { class: 'btn sm alt', type: 'button', on: { click: () => { const n = prompt('Novo número (com DDI) — recuperação de conta', ''); if (n) act(() => A('POST', `/api/admin/users/${u.id}/phone`, { phone: n }), 'Número trocado; sessões encerradas', draw); } } }, 'Trocar número')))) : [h('p', { class: 'mono muted' }, 'Nenhum usuário.')]));
  };
  q.addEventListener('input', () => { clearTimeout(q._t); q._t = setTimeout(draw, 300); });
  box.replaceChildren(h('div', { class: 'bar' }, q),
    h('div', { class: 'bar' }, banPhone, h('button', { class: 'btn sm', type: 'button', on: { click: () => { if (banPhone.value) act(() => A('POST', '/api/admin/ban-phone', { phone: banPhone.value }), 'Número banido', draw); } } }, 'Banir número')), list);
  await draw();
}

// ---------- configurações, doação e aviso geral ----------
const NUMS = [
  ['min_members', 'Mínimo de participantes no grupo'], ['duration_days', 'Duração do prazo (dias)'], ['grace_days', 'Tolerância após vencer (dias)'],
  ['renew_window_days', 'Renovar a partir de (dias antes do vencimento)'], ['warn_before_hours', 'Aviso antes do vencimento (horas)'], ['bot_capacity_default', 'Lotação padrão por bot (grupos)'],
  ['max_groups_per_user', 'Grupos por conta'], ['code_ttl_seconds', 'Validade do código (segundos)'], ['code_max_attempts', 'Tentativas por código'],
  ['code_limit_per_phone_hour', 'Códigos por hora por número'], ['code_limit_per_ip_hour', 'Códigos por hora por IP'], ['session_days', 'Duração da sessão (dias)'],
];
async function viewConfig(box, reload) {
  const { settings: s } = await A('GET', '/api/admin/settings');
  const inputs = {};
  const grid = h('div', { class: 'num-grid' }, NUMS.map(([k, label]) => {
    inputs[k] = h('input', { class: 'field', id: `s_${k}`, type: 'number', value: s[k], inputmode: 'numeric' });
    return h('div', {}, h('label', { class: 'lbl', for: `s_${k}` }, label), inputs[k]);
  }));
  const d = s.donation || {};
  const dEn = h('input', { type: 'checkbox', id: 'd_en', ...(d.enabled ? { checked: true } : {}) });
  const dText = h('textarea', { class: 'field', id: 'd_tx', maxlength: 400, placeholder: 'Ex.: O KiCk é grátis e mantido por uma pessoa. Se quiser ajudar, doe qualquer valor.' }, d.text || '');
  const dLink = h('input', { class: 'field', id: 'd_lk', placeholder: 'Link ou chave Pix (opcional)', value: d.link || '' });
  const dPanel = h('input', { type: 'checkbox', ...(d.show_panel !== false ? { checked: true } : {}) });
  const dWarn = h('input', { type: 'checkbox', ...(d.show_warning !== false ? { checked: true } : {}) });
  const dRenew = h('input', { type: 'checkbox', ...(d.show_renew ? { checked: true } : {}) });
  const preview = h('div', { class: 'cred', hidden: true });
  const save = h('button', { class: 'btn', type: 'button', on: { click: async () => {
    const body = {}; for (const [k] of NUMS) body[k] = Number(inputs[k].value);
    body.donation = { enabled: dEn.checked, text: dText.value, link: dLink.value, show_panel: dPanel.checked, show_warning: dWarn.checked, show_renew: dRenew.checked };
    await act(() => A('PUT', '/api/admin/settings', body), 'Configurações salvas');
  } } }, 'Salvar configurações');
  const bcText = h('textarea', { class: 'field', maxlength: 700, placeholder: 'Mensagem para todos os grupos ativos' });
  box.replaceChildren(
    h('div', { class: 'card' }, h('h3', {}, 'Regras'), grid),
    h('div', { class: 'card', style: { marginTop: '18px' } }, h('h3', {}, 'Mensagem de doação (opcional)'),
      h('p', { class: 'small muted' }, 'Só informativa: nada é bloqueado para quem não doar. Desligada por padrão.'),
      h('label', { class: 'check' }, dEn, 'Ativar mensagem de doação'), h('label', { class: 'lbl', for: 'd_tx' }, 'Texto'), dText, h('label', { class: 'lbl', for: 'd_lk' }, 'Link ou chave Pix'), dLink,
      h('p', { class: 'lbl' }, 'Onde mostrar'), h('label', { class: 'check' }, dPanel, 'No painel do usuário'), h('label', { class: 'check' }, dWarn, 'No aviso de 1 dia antes'), h('label', { class: 'check' }, dRenew, 'Depois de renovar'),
      h('div', { class: 'bar' }, h('button', { class: 'btn sm alt', type: 'button', on: { click: async () => {
        try { const r = await A('POST', '/api/admin/donation/preview', { text: dText.value, link: dLink.value }); preview.hidden = false; preview.textContent = r.preview || '(vazio)'; } catch (e) { toast(e.message); } } } }, 'Pré-visualizar')), preview),
    h('div', { class: 'bar', style: { marginTop: '18px' } }, save),
    h('div', { class: 'card', style: { marginTop: '28px' } }, h('h3', {}, 'Aviso geral'), h('p', { class: 'small muted' }, 'Envia uma mensagem em todos os grupos ativos.'), bcText,
      h('div', { class: 'bar' }, h('button', { class: 'btn sm', type: 'button', on: { click: async () => {
        if (!bcText.value.trim() || !confirm('Enviar para todos os grupos ativos?')) return;
        try { const r = await A('POST', '/api/admin/broadcast', { text: bcText.value }); toast(`Na fila para ${r.queued} grupo(s)`); bcText.value = ''; } catch (e) { toast(e.message); } } } }, 'Enviar aviso'))));
}

// ---------- auditoria ----------
async function viewAuditoria(box) {
  const { entries } = await A('GET', '/api/admin/audit?limit=100');
  box.replaceChildren(...(entries.length ? entries.map(e => h('div', { class: 'list-row' },
    h('div', {}, h('b', {}, e.action), ' ', h('span', { class: 'mono small muted' }, `${fmtDateTime(e.at)} · ${e.actor}`)),
    h('div', { class: 'kv' }, h('span', {}, JSON.stringify(e.detail).slice(0, 200))))) : [h('p', { class: 'mono muted' }, 'Nada registrado ainda.')]));
}

const VIEWS = { visao: viewVisao, bots: viewBots, grupos: viewGrupos, usuarios: viewUsuarios, config: viewConfig, auditoria: viewAuditoria };
