// jira.js — "Meus Cards": lê do Jira Cloud, direto pela API REST (sem passar pelo Claude e sem gastar token de modelo),
// os cards atribuídos a você, para a aba Meus Cards do Office.
//
// orquestrador.json → meusCards:
//   site      https://<empresa>.atlassian.net
//   jql       consulta dos seus cards (padrão: assignee = currentUser() ORDER BY updated DESC)
//   email     login do Jira (ou as variáveis JIRA_EMAIL / GOVERNANCA_JIRA_EMAIL)
//   tokenEnv  variável com o token da API (padrão JIRA_API_TOKEN). O token fica no servidor: nunca vai para a tela.
//   titulo    título da aba (padrão "Meus Cards")
//   intervaloSeg  de quanto em quanto tempo o servidor relê o Jira sozinho (padrão 120, mínimo 30)
//   camposMr  campos a mais onde procurar link de MR/PR, além dos comentários (ex.: ["customfield_12345"])
//   camposExtras  campos a mais que vão, simplificados, em issue.extra: opção → valor, pessoa → nome, link → { tipo, chave,
//             status }, texto rico → texto. Uma instância usa para regras do time (ex.: etapa e alertas por épico)
//   fases     etapas da barra de cada épico, na ordem: { nome, status: [trechos do status], prefixos: [o "[...]" do
//             resumo], categoria: new|indeterminate, grupo: validacao|publicacao, padrao: true }
// Sempre atualizado: o servidor relê em segundo plano a cada intervaloSeg; a aba aberta pega a leitura nova sozinha;
// o Atualizar força na hora. Com --simular, mostra um exemplo fixo (nada do Jira de verdade).
'use strict';

const CAMPOS = ['summary', 'status', 'parent', 'issuetype', 'updated', 'comment']; // dos comentários só saem os links de MR
// link de MR do GitLab (…/-/merge_requests/N) ou de PR do GitHub (github.com/dono/repo/pull/N)
const RX_MR = /https?:\/\/[^\s"'<>)\]\\]+?\/-\/merge_requests\/\d+|https?:\/\/github\.com\/[^\s"'<>)\]\\/]+\/[^\s"'<>)\]\\/]+\/pull\/\d+/g;
const MAX_PAGINAS = 10; // 100 cards por página
const TEMPO_MS = 20000;
const ESPERA_ERRO_MS = 10 * 60 * 1000; // credencial ou configuração errada: o segundo plano espera 10 min para tentar de novo

/** Etapas genéricas, para quem não descreveu as do time. */
const FASES_PADRAO = [
  { nome: 'A fazer', categoria: 'new' },
  { nome: 'Em andamento', padrao: true },
  { nome: 'Em revisão', status: ['revis', 'review', 'valida', 'homolog', 'qa', 'teste'], grupo: 'validacao' },
  { nome: 'Publicação', status: ['deploy', 'publica', 'produ', 'release', 'gmud'], grupo: 'publicacao' },
];

const lista = (v) => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);
function fasesDe(v) {
  if (!Array.isArray(v) || !v.length) return FASES_PADRAO;
  return v.filter((f) => f && f.nome).map((f) => ({
    nome: String(f.nome),
    status: lista(f.status),
    prefixos: lista(f.prefixos),
    categoria: f.categoria ? String(f.categoria) : undefined,
    grupo: ['validacao', 'publicacao'].includes(f.grupo) ? f.grupo : undefined,
    padrao: f.padrao === true || undefined,
  }));
}

function opcoes(cfg, env) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const site = String(c.site || '').trim().replace(/\/+$/, '');
  const tokenEnv = String(c.tokenEnv || 'JIRA_API_TOKEN');
  const seg = Number(c.intervaloSeg);
  return {
    intervaloMs: (Number.isFinite(seg) && seg > 0 ? Math.max(30, seg) : 120) * 1000,
    camposMr: lista(c.camposMr).filter((k) => /^[\w.-]+$/.test(k)),
    camposExtras: lista(c.camposExtras).filter((k) => /^[\w.-]+$/.test(k)),
    titulo: String(c.titulo || 'Meus Cards'),
    site: /^https:\/\/[\w.-]+$/.test(site) ? site : '',
    jql: String(c.jql || 'assignee = currentUser() ORDER BY updated DESC'),
    email: String(c.email || env.JIRA_EMAIL || env.GOVERNANCA_JIRA_EMAIL || '').trim(),
    tokenEnv,
    token: env[tokenEnv] || '',
    fases: fasesDe(c.fases),
  };
}

const falhaJira = (codigo, mensagem) => Object.assign(new Error(mensagem), { codigoJira: codigo });

async function buscar(o) {
  const auth = 'Basic ' + Buffer.from(`${o.email}:${o.token}`).toString('base64');
  const issues = [];
  let token = null, paginas = 0;
  do {
    const corpo = { jql: o.jql, fields: o.campos || [...CAMPOS, ...o.camposMr, ...(o.camposExtras || [])], maxResults: 100 };
    if (token) corpo.nextPageToken = token;
    let r;
    try {
      r = await fetch(`${o.site}/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(corpo),
        signal: AbortSignal.timeout(TEMPO_MS),
      });
    } catch (err) {
      throw falhaJira('rede', `Não consegui falar com ${o.site} (${err.name === 'TimeoutError' ? 'sem resposta em 20 s' : err.message}).`);
    }
    const texto = await r.text();
    let j = null; try { j = JSON.parse(texto); } catch { /* não é JSON */ }
    // credencial errada: o Jira Cloud muitas vezes não dá 401, segue como anônimo (200, lista vazia) e avisa só no cabeçalho
    const motivo = String(r.headers.get('x-seraph-loginreason') || '');
    if (/AUTHENTICATED_FAILED|AUTHENTICATION_DENIED/i.test(motivo)) throw falhaJira('auth', `O Jira recusou a credencial (${motivo}). Confira o e-mail (meusCards.email) e o token em ${o.tokenEnv}: tokens da Atlassian expiram.`);
    if (r.status === 401 || r.status === 403) throw falhaJira('auth', `O Jira recusou a credencial (HTTP ${r.status}). Confira o e-mail (meusCards.email) e o token em ${o.tokenEnv}: tokens da Atlassian expiram.`);
    if (r.status === 400) throw falhaJira('jql', `O Jira recusou a consulta: ${(j && j.errorMessages && j.errorMessages.join(' ')) || texto.slice(0, 200)}`);
    if (r.status === 429 || r.status >= 500) throw falhaJira('indisponivel', `O Jira não respondeu agora (HTTP ${r.status}). Tente Atualizar em alguns segundos.`);
    if (!r.ok || !j || !Array.isArray(j.issues)) throw falhaJira('formato', `Resposta inesperada do Jira (HTTP ${r.status}).`);
    issues.push(...j.issues);
    token = j.isLast === false && j.nextPageToken ? j.nextPageToken : null;
    paginas++;
  } while (token && paginas < MAX_PAGINAS);
  return { issues, mais: !!token };
}

/** Links de MR/PR citados nos valores (comentários e campos extras), sem repetir, na ordem em que aparecem. */
function mrsDe(valores) {
  const vistos = new Map();
  for (const v of valores) {
    for (const url of JSON.stringify(v || '').match(RX_MR) || []) {
      if (vistos.has(url)) continue;
      const gl = /\/([^/]+)\/-\/merge_requests\/(\d+)$/.exec(url), gh = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)$/.exec(url);
      const m = gl || gh;
      if (m) vistos.set(url, { url, repo: m[1], rotulo: `${gl ? '!' : '#'}${m[2]}` });
    }
  }
  return [...vistos.values()];
}

/** Texto puro de um documento ADF (campos de texto rico do Jira Cloud), cortado. */
function textoAdf(no, max = 800) {
  const partes = [];
  const andar = (x) => { if (!x || partes.join('').length > max) return; if (typeof x.text === 'string') partes.push(x.text); (x.content || []).forEach(andar); if (['paragraph', 'listItem', 'heading'].includes(x.type)) partes.push(' '); };
  andar(no);
  return partes.join('').replace(/\s+/g, ' ').trim().slice(0, max);
}
/** Valor de campo extra, simplificado: opção → valor, pessoa → nome, link → { tipo, chave, status }, texto rico → texto. */
function simples(v) {
  if (v == null) return null;
  if (Array.isArray(v)) {
    return v.map((x) => (x && x.type && (x.inwardIssue || x.outwardIssue)
      ? { tipo: x.type.name || '', chave: (x.inwardIssue || x.outwardIssue).key, status: (((x.inwardIssue || x.outwardIssue).fields || {}).status || {}).name || '' }
      : simples(x)));
  }
  if (typeof v === 'object') {
    if (v.type === 'doc') return textoAdf(v);
    return v.value ?? v.displayName ?? v.name ?? v.key ?? null;
  }
  return typeof v === 'string' ? v.slice(0, 800) : v;
}

/** Só o que a tela usa: chave, resumo, tipo, status (e a categoria dele), atualização, o épico pai e os links de MR. */
function enxugar(n, camposMr = [], camposExtras = []) {
  const f = n.fields || {};
  const st = f.status || {};
  const p = f.parent;
  const base = {
    key: n.key,
    resumo: f.summary || '',
    tipo: (f.issuetype && f.issuetype.name) || '',
    status: st.name || '',
    cat: (st.statusCategory && st.statusCategory.key) || '',
    upd: Date.parse(f.updated || '') || 0,
    pai: p && p.key ? { key: p.key, resumo: (p.fields && p.fields.summary) || '' } : null,
    mrs: mrsDe([f.comment, ...camposMr.map((k) => f[k])]),
  };
  if (camposExtras.length) base.extra = Object.fromEntries(camposExtras.map((k) => [k, simples(f[k])]));
  return base;
}

/** Exemplo do --simular: serviços e cards inventados, sem nada do Jira de verdade. */
function exemplo() {
  const agora = Date.now(), min = 60000;
  const ep = (key, resumo) => ({ key, resumo });
  const E1 = ep('PROJ-100', 'servico-pagamentos'), E2 = ep('PROJ-200', 'api-cadastro'), E3 = ep('PROJ-300', 'worker-notificacoes'), E4 = ep('PROJ-400', 'portal-relatorios'), E5 = ep('PROJ-500', 'job-conciliacao');
  const mr = (repo, n) => [{ url: `https://gitlab.exemplo.com/time/${repo}/-/merge_requests/${n}`, repo, rotulo: `!${n}` }];
  const c = (key, resumo, status, cat, idadeMin, pai, mrs = []) => ({ key, resumo, tipo: 'Tarefa', status, cat, upd: agora - idadeMin * min, pai, mrs });
  return [
    { key: E1.key, resumo: E1.resumo, tipo: 'Epic', status: 'Em Andamento', cat: 'indeterminate', upd: agora - 40 * min, pai: null, mrs: [] },
    c('PROJ-101', '[Banco] Conexão pelo cofre de segredos', 'Concluído', 'done', 2900, E1),
    c('PROJ-102', '[Fila] Consumidor no broker novo', 'Em Revisão', 'indeterminate', 35, E1, mr('servico-pagamentos', 14)),
    c('PROJ-103', '[Monitoramento] Painel e alertas', 'Concluído', 'done', 300, E1),
    c('PROJ-201', '[Cache] Sessão no cache gerenciado', 'Em Andamento', 'indeterminate', 12, E2),
    c('PROJ-202', '[Config] Variáveis por ambiente', 'Concluído', 'done', 1500, E2),
    c('PROJ-203', '[Testes] Contrato da API', 'Em Andamento', 'indeterminate', 140, E2, mr('api-cadastro', 7)),
    c('PROJ-301', '[Deploy] Janela de publicação', 'Aguardando Deploy', 'indeterminate', 95, E3, mr('worker-notificacoes', 31)),
    c('PROJ-302', '[Fila] Reprocessamento de mensagens', 'Concluído', 'done', 2000, E3),
    c('PROJ-401', '[Arquivos] Relatórios no armazenamento de objetos', 'Concluído', 'done', 8000, E4),
    c('PROJ-402', '[Banco] Índices das consultas pesadas', 'Concluído', 'done', 7000, E4),
    c('PROJ-501', '[Banco] Migração das tabelas de conciliação', 'A Fazer', 'new', 5200, E5),
    c('PROJ-502', '[Agendador] Janela noturna', 'A Fazer', 'new', 5100, E5),
    c('PROJ-901', 'Revisar o runbook de plantão', 'A Fazer', 'new', 6000, null),
  ];
}

function criarMeusCards({ config, simular = false, env = process.env }) {
  let ultima = null; // { issues, lidoEm, mais }
  let erroUltimo = null, erroEm = 0;
  let emCurso = null;
  let relogio = null;

  function base(o) {
    return { configurado: !!o.site, titulo: o.titulo, site: o.site, jql: o.jql, fases: o.fases, intervaloSeg: o.intervaloMs / 1000 };
  }
  function faltando(o) {
    if (!o.site) return { codigo: 'sem_config', mensagem: 'Configure meusCards.site (https://<empresa>.atlassian.net) e, se quiser, meusCards.jql no orquestrador.json.' };
    if (!o.token) return { codigo: 'sem_token', mensagem: `A variável ${o.tokenEnv} não está no ambiente do servidor do Office. Defina o token da API do Jira e reinicie o servidor.` };
    if (!o.email) return { codigo: 'sem_email', mensagem: 'Falta o e-mail do Jira: preencha meusCards.email no orquestrador.json (ou a variável JIRA_EMAIL).' };
    return null;
  }

  /** Uma leitura no Jira (a que já estiver em curso é reaproveitada). */
  function reler(o) {
    if (!emCurso) {
      emCurso = buscar(o)
        .then((r) => { ultima = { issues: r.issues.map((n) => enxugar(n, o.camposMr, o.camposExtras)), lidoEm: Date.now(), mais: r.mais }; erroUltimo = null; })
        .catch((err) => {
          if (['auth', 'jql'].includes(err.codigoJira)) ultima = null; // credencial ou consulta errada: não mostra leitura velha
          erroUltimo = { codigo: err.codigoJira || 'erro', mensagem: err.message }; erroEm = Date.now();
        })
        .finally(() => { emCurso = null; });
    }
    return emCurso;
  }

  async function ler(forcar = false) {
    if (simular) {
      return { configurado: true, simulado: true, titulo: 'Meus Cards', site: 'https://exemplo.atlassian.net', jql: 'assignee = currentUser() ORDER BY updated DESC', fases: FASES_PADRAO, intervaloSeg: 120, issues: exemplo(), lidoEm: Date.now(), mais: false, erro: null };
    }
    const o = opcoes(config(), env);
    const falta = faltando(o);
    if (falta) { ultima = null; return { ...base(o), issues: [], lidoEm: 0, mais: false, erro: falta }; }
    // a leitura do segundo plano mantém isto fresco; só vai ao Jira aqui se ela ainda não rodou, envelheceu ou se pediram Atualizar
    if (forcar || !ultima || Date.now() - ultima.lidoEm >= o.intervaloMs) await reler(o);
    return { ...base(o), ...(ultima || { issues: [], lidoEm: 0, mais: false }), erro: erroUltimo };
  }

  /** Segundo plano: relê o Jira a cada intervaloSeg, para a aba estar sempre atualizada ao abrir. */
  function iniciar() {
    if (simular || relogio) return;
    const tique = () => {
      const o = opcoes(config(), env);
      if (!faltando(o)) {
        const esperaErro = erroUltimo && ['auth', 'jql', 'sem_token', 'sem_email'].includes(erroUltimo.codigo) && Date.now() - erroEm < ESPERA_ERRO_MS;
        if (!esperaErro && (!ultima || Date.now() - ultima.lidoEm >= o.intervaloMs - 5000)) reler(o);
      }
      relogio = setTimeout(tique, Math.min(o.intervaloMs, 60000)); // confere a cada minuto (ou menos), relê quando envelhece
      relogio.unref();
    };
    tique();
  }

  /** Opções da leitura atual (site, e-mail, token), para uma consulta a mais com buscar() (ex.: tickets ligados). */
  const opcoesAtuais = () => opcoes(config(), env);

  return { ler, iniciar, opcoesAtuais };
}

module.exports = { criarMeusCards, FASES_PADRAO, buscar, opcoes, enxugar };
