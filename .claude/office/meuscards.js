// meuscards.js — aba Meus Cards: os cards do Jira atribuídos a você, um cartão por épico (serviço), com a barra das
// etapas, filtros, busca, os atualizados recentemente e a folha com os cards ao clicar.
// Os dados vêm do servidor (/meus-cards), que lê o Jira direto pela API e relê sozinho em segundo plano (jira.js):
// com a aba aberta, a tela pega a leitura nova a cada 30 s, sem clicar. O Atualizar força uma leitura na hora.
// Link direto para a folha de um épico: #/cards?epico=PROJ-123

import { md } from './markdown.js';

const STL = { andamento: 'em andamento', validacao: 'em validação', publicacao: 'publicação', backlog: 'não iniciado', concluido: 'concluído' };
const FILTROS = [['todos', 'Todos'], ['andamento', 'Em andamento'], ['validacao', 'Em validação'], ['publicacao', 'Publicação'], ['backlog', 'Não iniciados'], ['concluido', 'Concluídos']];
const ORDEM = { validacao: 0, publicacao: 1, andamento: 2, backlog: 3, concluido: 4 };
const OLHAR_MS = 30000; // com a aba aberta, pergunta ao servidor a cada 30 s (ele só vai ao Jira quando a leitura envelhece)

const guardado = {
  ler(k, p) { try { const v = localStorage.getItem(k); return v == null ? p : JSON.parse(v); } catch { return p; } },
  gravar(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sem armazenamento */ } },
};
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
const okKey = (k) => typeof k === 'string' && /^[A-Z][A-Z0-9]+-\d+$/.test(k);
function age(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}min` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
}
function hora(ts) { try { return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } }
const prefixo = (s) => { const m = /^\s*\[([^\]]+)\]/.exec(s || ''); return m ? m[1] : ''; };
/** Link da MR (ou PR) citada no card; o clique abre a MR sem abrir a folha do épico. */
function linkMr(m) {
  const a = el('a', 'mc-mr', `MR ${m.rotulo}`);
  if (/^https?:\/\//.test(m.url)) { a.href = m.url; a.target = '_blank'; a.rel = 'noopener'; }
  a.title = `${m.repo}${m.rotulo}`;
  a.addEventListener('click', (ev) => ev.stopPropagation());
  return a;
}

export function criarMeusCards(raiz) {
  raiz.innerHTML = `
    <div class="mc-barra">
      <div class="mc-cab"><h2 class="mc-titulo">Meus Cards</h2><small class="mc-meta">Lendo seus cards no Jira…</small></div>
      <div class="mc-ferr">
        <input class="mc-busca" type="search" placeholder="Buscar serviço ou card" aria-label="Buscar serviço ou card" autocomplete="off">
        <button class="btn mc-atualizar" type="button" title="Lê o Jira agora (ele também se atualiza sozinho)">Atualizar</button>
      </div>
    </div>
    <div class="mc-corpo">
      <div class="mc-aviso" hidden></div>
      <div class="mc-acessos" hidden></div>
      <div class="mc-chips" role="group" aria-label="Filtrar épicos"></div>
      <div class="mc-grade"><div class="mc-vazio">Os épicos com cards atribuídos a você aparecem aqui, um cartão por serviço.</div></div>
      <details class="mc-hist" hidden><summary>Atualizados recentemente</summary><ul class="mc-hlista"></ul></details>
      <small class="mc-fonte"></small>
    </div>
    <div class="mc-fundo" hidden>
      <div class="mc-folha" role="dialog" aria-modal="true" aria-labelledby="mc-folha-t">
        <h3 id="mc-folha-t">—</h3>
        <div class="mc-folha-sub">—</div>
        <div class="mc-folha-corpo"></div>
        <div class="mc-folha-pe"><button class="btn mc-fechar" type="button">Fechar</button></div>
      </div>
    </div>`;
  const $ = (s) => raiz.querySelector(s);

  let dados = null; // última resposta do servidor
  let acessosDados = null; // prontidão de acessos (acessos.js no servidor; orquestrador.json → acessos)
  let epics = {}, cards = [], fases = [];
  let filtro = guardado.ler('orq.cards.filtro', 'todos');
  if (!FILTROS.some((f) => f[0] === filtro)) filtro = 'todos';
  let busca = '', carregando = false, cur = null, visivel = false, relogio = null, lidoAntes = -1, pedido = null;

  const link = (k) => {
    const a = el('a', 'mc-chave', k);
    if (okKey(k) && dados && dados.site) { a.href = `${dados.site}/browse/${k}`; a.target = '_blank'; a.rel = 'noopener'; }
    return a;
  };

  /* --- etapa e grupo de cada card: o status leva às etapas finais; o prefixo "[...]" do resumo diz onde ele nasce --- */
  function faseCard(c) {
    if (c.cat === 'done') return fases.length;
    const st = norm(c.status), p = norm(c.prefixo);
    let i = fases.findIndex((f) => (f.status || []).some((t) => st.includes(norm(t))));
    if (i >= 0) return i;
    if (p) { i = fases.findIndex((f) => (f.prefixos || []).some((t) => norm(t) === p)); if (i >= 0) return i; }
    i = fases.findIndex((f) => f.categoria && f.categoria === c.cat);
    if (i >= 0) return i;
    i = fases.findIndex((f) => f.padrao);
    return i >= 0 ? i : 0;
  }
  function grupoCard(c) {
    if (c.cat === 'done') return 'concluido';
    const f = fases[faseCard(c)];
    if (f && f.grupo) return f.grupo;
    return c.cat === 'indeterminate' ? 'andamento' : 'backlog';
  }
  const abertos = (e) => e.cards.filter((c) => c.cat !== 'done');
  function statusEpico(e) {
    const ab = abertos(e);
    if (!ab.length) return e.self && e.self.cat !== 'done' ? (e.self.cat === 'indeterminate' ? 'andamento' : 'backlog') : 'concluido';
    const g = ab.map(grupoCard);
    for (const x of ['validacao', 'publicacao', 'andamento']) if (g.includes(x)) return x;
    return 'backlog';
  }
  function faseEpico(e) {
    const ab = abertos(e);
    return ab.length ? Math.min(...ab.map(faseCard)) : fases.length;
  }
  const nomeFase = (i) => (i < fases.length ? fases[i].nome : 'Concluído');
  /** MRs citadas nos cards do épico (e no próprio épico), sem repetir. */
  function mrsDoEpico(e) {
    const vistos = new Map();
    for (const c of [...(e.self ? [e.self] : []), ...e.cards]) for (const m of c.mrs || []) if (!vistos.has(m.url)) vistos.set(m.url, m);
    return [...vistos.values()];
  }

  function montar(issues) {
    epics = {}; cards = [];
    for (const n of issues) {
      const c = { ...n, prefixo: prefixo(n.resumo) };
      if (/^(epic|épico)$/i.test(c.tipo)) {
        const e = epics[c.key] || (epics[c.key] = { key: c.key, nome: '', cards: [], upd: 0 });
        e.self = c; e.nome = c.resumo; e.upd = Math.max(e.upd, c.upd);
        continue;
      }
      const pk = c.pai ? c.pai.key : 'sem-epico';
      const ep = epics[pk] || (epics[pk] = { key: pk, nome: '', cards: [], upd: 0 });
      if (!ep.nome) ep.nome = pk === 'sem-epico' ? 'Cards sem épico' : c.pai.resumo;
      ep.cards.push(c); ep.upd = Math.max(ep.upd, c.upd); cards.push(c); c.epico = pk;
    }
  }

  function passa(id, f) {
    const e = epics[id];
    if (busca) {
      const q = busca.toLowerCase();
      const mrTxt = (c) => (c.mrs || []).map((m) => `${m.repo}${m.rotulo} mr ${m.rotulo}`).join(' ');
      const hit = `${e.nome} ${e.key}`.toLowerCase().includes(q) || e.cards.some((c) => `${c.key} ${c.resumo} ${mrTxt(c)}`.toLowerCase().includes(q));
      if (!hit) return false;
    }
    return f === 'todos' || statusEpico(e) === f;
  }
  const contar = (f) => Object.keys(epics).filter((i) => passa(i, f)).length;

  /* ------------------------------------------------------------------ desenho */
  function desenharChips() {
    const c = $('.mc-chips'); c.replaceChildren();
    for (const [id, rot] of FILTROS) {
      const b = el('button', 'mc-chip'); b.type = 'button'; b.setAttribute('aria-pressed', String(filtro === id));
      b.append(el('span', null, rot), el('span', 'mc-n', contar(id)));
      b.onclick = () => { filtro = id; guardado.gravar('orq.cards.filtro', filtro); desenhar(); };
      c.append(b);
    }
  }

  function desenharGrade() {
    const g = $('.mc-grade'); g.replaceChildren();
    const ids = Object.keys(epics).filter((i) => passa(i, filtro))
      .sort((a, b) => (ORDEM[statusEpico(epics[a])] - ORDEM[statusEpico(epics[b])]) || (epics[b].upd - epics[a].upd));
    if (!ids.length) {
      const lido = dados && dados.lidoEm;
      g.append(el('div', 'mc-vazio', lido ? (Object.keys(epics).length ? 'Nenhum épico neste filtro.' : 'Nenhum card atribuído a você nesta consulta.') : 'Os épicos com cards atribuídos a você aparecem aqui, um cartão por serviço.'));
      return;
    }
    for (const id of ids) {
      const e = epics[id], st = statusEpico(e), fi = faseEpico(e), ab = abertos(e);
      const b = el('div', `mc-card st-${st}`); b.setAttribute('role', 'button'); b.tabIndex = 0; // div: o link da MR dentro do cartão precisa ser clicável
      b.append(el('span', 'mc-badge', `${ab.length}/${e.cards.length}`));
      b.append(el('div', 'mc-epic', id === 'sem-epico' ? 'Sem épico' : id), el('div', 'mc-svc', e.nome || '—'));
      const stp = el('div', 'mc-etapas');
      fases.forEach((f, i) => { const sp = el('span', i < fi ? 'ok' : i === fi ? 'cur' : ''); sp.title = f.nome; stp.append(sp); });
      b.append(stp);
      const r = el('div', 'mc-linha');
      r.append(el('span', 'mc-ponto'), el('span', null, `${nomeFase(fi)} · ${STL[st]}`), el('span', 'mc-fase', `· atualizado há ${age(e.upd)}`));
      b.append(r);
      if (ab.length) b.append(el('div', 'mc-det', `Abertos: ${ab.map((c) => `${c.prefixo || c.key} (${c.status})`).join(', ')}`));
      const mrs = mrsDoEpico(e);
      if (mrs.length) { const box = el('div', 'mc-mrs'); for (const m of mrs) box.append(linkMr(m)); b.append(box); }
      b.onclick = () => abrir(id);
      b.onkeydown = (ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && ev.target === b) { ev.preventDefault(); abrir(id); } };
      g.append(b);
    }
  }

  function desenharRecentes() {
    const lst = cards.slice().sort((a, b) => b.upd - a.upd).slice(0, 20);
    const box = $('.mc-hist');
    box.hidden = !lst.length;
    if (!lst.length) return;
    box.querySelector('summary').textContent = `Atualizados recentemente (${lst.length})`;
    const ul = $('.mc-hlista'); ul.replaceChildren();
    for (const c of lst) {
      const li = el('li'), k = el('span', 'mc-he');
      k.append(link(c.key));
      li.append(k, el('span', 'mc-ht', c.resumo), el('span', 'mc-hv', `${c.status} · ${hora(c.upd)}`));
      ul.append(li);
    }
  }

  function desenharMeta() {
    if (!dados) return;
    $('.mc-titulo').textContent = dados.titulo || 'Meus Cards';
    const meta = $('.mc-meta');
    const sim = dados.simulado ? 'simulação · ' : '';
    const cada = dados.intervaloSeg ? ` · atualiza sozinho a cada ${dados.intervaloSeg >= 120 ? `${Math.round(dados.intervaloSeg / 60)} min` : `${dados.intervaloSeg} s`}` : '';
    if (dados.lidoEm) {
      const tot = Object.keys(epics).length, ab = cards.filter((c) => c.cat !== 'done').length;
      meta.textContent = `${sim}${tot} épico(s) · ${cards.length} card(s), ${ab} aberto(s) · ${contar('validacao')} em validação · lido do Jira há ${age(dados.lidoEm)}${dados.erro ? ' (última leitura boa)' : ''}${cada}`;
    } else meta.textContent = dados.erro ? 'Seus cards ainda não foram lidos.' : 'Lendo seus cards no Jira…';
    meta.title = dados.jql ? `Consulta: ${dados.jql}` : '';
    $('.mc-fonte').textContent = dados.site && !dados.simulado ? `Lido direto do Jira (${dados.site.replace(/^https:\/\//, '')}), pela API, sem passar pelo Claude. Consulta: ${dados.jql}` : '';
  }

  function aviso(txt, ruim) { const a = $('.mc-aviso'); a.hidden = !txt; a.textContent = txt || ''; a.className = `mc-aviso${ruim ? ' ruim' : ''}`; }

  /** Faixa de acessos (orquestrador.json → acessos): o que está ok e o que falta, com o que fazer. */
  function desenharAcessos() {
    const box = $('.mc-acessos');
    const itens = (acessosDados && acessosDados.itens) || {};
    if (!acessosDados || acessosDados.simulado || !Object.keys(itens).length) { box.hidden = true; return; }
    box.hidden = false; box.replaceChildren();
    const rot = acessosDados.rotulos || {};
    box.append(el('span', 'mc-rot', 'Acessos'));
    for (const [id, x] of Object.entries(itens)) {
      const r = rot[id] || { rotulo: id, resolver: '' };
      const t = el('span', `mc-tag ${x.ok ? 't-ok' : 't-critico'}`, `${x.ok ? '✔' : '✘'} ${r.rotulo}`);
      t.title = `${x.msg}${x.ok ? '' : `\nComo resolver: ${r.resolver}`}`;
      box.append(t);
    }
    const bt = el('button', 'btn mini', acessosDados.conferindo ? 'Conferindo…' : 'Conferir agora'); bt.type = 'button';
    bt.disabled = !!acessosDados.conferindo;
    bt.onclick = () => carregarAcessos(true);
    box.append(bt, el('small', 'mc-fase', acessosDados.lidoEm ? `conferido há ${age(acessosDados.lidoEm)}` : ''));
  }

  async function carregarAcessos(forcar) {
    try {
      const r = await fetch(`/acessos${forcar ? '?forcar=1' : ''}`, { cache: 'no-store' });
      if (!r.ok) return;
      acessosDados = await r.json();
      if (forcar) acessosDados.conferindo = true;
      desenharAcessos();
      if (acessosDados.conferindo && visivel) setTimeout(() => carregarAcessos(false), 5000);
    } catch { /* sem a rota: servidor antigo */ }
  }

  function desenhar() {
    desenharMeta(); desenharAcessos(); desenharChips(); desenharGrade(); desenharRecentes();
    if (cur && epics[cur]) preencher(); else if (cur) fechar();
  }

  /* ------------------------------------------------------------------ folha */
  function abrir(id) { cur = id; preencher(); $('.mc-fundo').hidden = false; $('.mc-fechar').focus(); }
  function fechar() { $('.mc-fundo').hidden = true; cur = null; }
  function preencher() {
    const e = epics[cur], st = statusEpico(e), fi = faseEpico(e);
    const h = $('#mc-folha-t'); h.replaceChildren();
    if (cur === 'sem-epico') h.textContent = 'Sem épico';
    else { h.append(link(cur)); h.append(document.createTextNode(` · ${e.nome || ''}`)); }
    $('.mc-folha-sub').textContent = `${nomeFase(fi)} · ${STL[st]} · atualizado ${hora(e.upd)}`;
    const corpo = $('.mc-folha-corpo'); corpo.replaceChildren();
    for (const [rot, teste] of [['Abertos', (c) => c.cat !== 'done'], ['Concluídos', (c) => c.cat === 'done']]) {
      const lst = e.cards.filter(teste).sort((a, b) => faseCard(a) - faseCard(b) || b.upd - a.upd);
      if (!lst.length) continue;
      corpo.append(el('div', 'mc-rot', `${rot} (${lst.length})`));
      const ul = el('ul', 'mc-clista');
      for (const c of lst) {
        const li = el('li'), k = el('span');
        k.append(link(c.key));
        const t = el('span', 'mc-t', c.resumo);
        for (const m of c.mrs || []) t.append(linkMr(m));
        li.append(k, t, el('span', `mc-pilula p-${grupoCard(c)}`, c.status));
        ul.append(li);
      }
      corpo.append(ul);
    }
    if (!e.cards.length) corpo.append(el('div', 'mc-vazio', 'Só o épico está atribuído a você; nenhum card filho.'));
    if (okKey(cur)) carregarSubida(cur, corpo);
  }
  /** Notas "para subir em prod" do épico (time/subida-prod/<épico>.md): o que replicar em hml e prod, valores (só origem) e onde validar. */
  async function carregarSubida(id, corpo) {
    try {
      const r = await fetch(`/meus-cards/subida?epico=${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (!r.ok || cur !== id) return;
      const j = await r.json();
      if (!j.texto || cur !== id) return;
      const box = el('div', 'mc-subida');
      box.append(el('div', 'mc-rot', 'Para subir em prod'));
      const corpoMd = el('div', 'mc-subida-md'); corpoMd.innerHTML = md(j.texto);
      box.append(corpoMd); corpo.append(box);
    } catch { /* sem nota */ }
  }


  /* ------------------------------------------------------------------ dados */
  async function carregar(forcar) {
    if (carregando) return;
    carregando = true;
    const bt = $('.mc-atualizar');
    if (forcar) { bt.disabled = true; bt.textContent = 'Atualizando…'; }
    try {
      const r = await fetch(`/meus-cards${forcar ? '?forcar=1' : ''}`, { cache: 'no-store' });
      if (r.status === 404) throw new Error('O servidor do Office ainda não tem a aba Meus Cards: ele precisa reiniciar (menu da bandeja, "Reiniciar o servidor", quando nenhum turno estiver rodando).');
      const j = await r.json();
      if (!r.ok) throw new Error(j.erro || `HTTP ${r.status}`);
      dados = j;
      fases = Array.isArray(j.fases) ? j.fases : [];
      if (j.lidoEm !== lidoAntes) { montar(j.issues || []); lidoAntes = j.lidoEm; }
      if (j.erro) aviso(j.erro.mensagem, true);
      else aviso(j.mais ? `Mostrando os ${j.issues.length} cards atualizados mais recentemente; há mais no Jira.` : '');
    } catch (err) {
      aviso(err.message, true);
    } finally {
      carregando = false;
      bt.disabled = false; bt.textContent = 'Atualizar';
      desenhar();
      if (pedido && epics[pedido]) abrir(pedido);
      if (dados) pedido = null;
    }
  }

  function olhar() {
    clearTimeout(relogio);
    if (!visivel) return;
    relogio = setTimeout(async () => { if (!document.hidden) { await carregar(false); carregarAcessos(false); } olhar(); }, OLHAR_MS);
  }

  $('.mc-atualizar').onclick = () => carregar(true);
  $('.mc-busca').oninput = (ev) => { busca = ev.target.value.trim(); desenhar(); };
  $('.mc-fechar').onclick = fechar;
  $('.mc-fundo').onclick = (ev) => { if (ev.target === ev.currentTarget) fechar(); };
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && visivel && cur) { ev.stopPropagation(); fechar(); } }, true);
  document.addEventListener('visibilitychange', () => { if (visivel && !document.hidden) carregar(false); });

  return {
    mostrar(epico) { visivel = true; if (epico) pedido = epico; carregar(false); carregarAcessos(false); olhar(); },
    esconder() { visivel = false; clearTimeout(relogio); fechar(); },
  };
}
