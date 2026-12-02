#!/usr/bin/env node
'use strict';
/*
 * conferir.js — confere a troca de sessão por etapa (orquestrador.json → sessao.novaPorEtapa). Só leitura.
 *
 *   node .claude/skills/sessao-por-etapa/conferir.js [--contexto ID] [--json] [--registrar]
 *
 * Por missão (chat não troca de sessão):
 *   - panorama: sessão atual, contexto relido por chamada, custo e quando vem a próxima troca;
 *   - cada troca já feita, com os sinais de perda e a economia:
 *       passagem entregue (o 1º prompt da sessão nova traz "SESSÃO NOVA") e retomada pelos arquivos;
 *       etapa refeita (passo fechado que volta a ACTIVE depois da troca);
 *       pergunta repetida (checkpoint com a mesma chave, ou dúvida/escolha parecida, já respondidos antes da troca);
 *       correção do usuário depois da troca ("já falei", "de novo", "esqueceu"...);
 *       o que estava em risco: mensagens livres do usuário antes da troca e decisões que não couberam na passagem (8);
 *       gravação antes de fechar (resumo do passo e escritas em specs/ ou aprendizado/ na sessão antiga);
 *       economia: contexto relido por chamada antes e depois e o custo (eventos `metricas`).
 * --registrar acrescenta em aprendizado/sessao-por-etapa.md as trocas com veredito final (OK, ATENÇÃO, PROBLEMA)
 * que ainda não estão lá com esse veredito.
 *
 * O Office roda isto sozinho ao fim de cada turno de missão (conferirTrocaDeSessao no server.js, com --contexto,
 * --json e --registrar) e anota na conversa quando o veredito da última troca sai ou muda.
 *
 * Fontes: eventos.jsonl do Office (ORQ_DADOS ou --dados), runs/<id>/sessao.json (marca da sessão), transcripts em
 * ~/.claude/projects/<raiz>/<sessão>.jsonl (ORQ_PROJETOS ou --projetos, para teste). Nunca grava no estado do Office.
 */
const fs = require('fs');
const path = require('path');
const E = require('../../office/estado.js');
const { pastaProjeto } = require('../../office/transcritos.js');

const PASSAGEM_LEVA = 8; // decisões que o promptPassagem do server.js leva
const FUSO = 'America/Sao_Paulo';
const RX_CORRECAO = /\bj[aá] (te |lhe )?(falei|disse|respondi|decidi|aprovei|expliquei|pedi|mandei|combinamos|tinha)\b|\bde novo\b|\bnovamente\b|\besqueceu\b|\bperdeu\b|n[aã]o lembr|\bcomo (eu )?(j[aá] )?(disse|falei)\b|\bj[aá] foi (feito|decidido|respondido)\b/i;
const RX_ESCRITA_BASH = /estado\.js\s+(decisao|mensagem|passo)\b|>>?\s*\S*(specs|aprendizado)\//;
const MIN_CHAMADAS = 5; // abaixo disso a sessão nova ainda não mostrou nada

/* ------------------------------------------------------------------ argumentos */

function lerArgs(argv) {
  const o = { contexto: null, json: false, registrar: false, dados: null, projetos: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--registrar') o.registrar = true;
    else if (a === '--contexto') o.contexto = argv[++i];
    else if (a === '--dados') o.dados = argv[++i];
    else if (a === '--projetos') o.projetos = argv[++i];
    else if (a === '-h' || a === '--help') { o.ajuda = true; }
    else throw new Error(`argumento desconhecido: ${a}`);
  }
  return o;
}

/* ------------------------------------------------------------------ utilidades */

const mil = (n) => (n == null ? '?' : n >= 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')} mi` : `${Math.round(n / 1000)} mil`);
const usd = (n) => (n == null ? '?' : `US$ ${n.toFixed(2).replace('.', ',')}`);
const curta = (s) => String(s || '').slice(0, 8);
const media = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
function quando(ts, { ano = false, hora = true } = {}) {
  if (!ts) return '?';
  try {
    const o = { timeZone: FUSO, day: '2-digit', month: '2-digit', ...(ano ? { year: 'numeric' } : {}), ...(hora ? { hour: '2-digit', minute: '2-digit' } : {}) };
    return new Date(ts).toLocaleString('pt-BR', o).replace(',', '');
  } catch { return String(ts).slice(0, 16).replace('T', ' '); }
}
function normalizar(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[`*_#>()[\]{}"'.,;:!?|/\\-]+/g, ' ');
}
function palavras(s) { return new Set(normalizar(s).split(/\s+/).filter((w) => w.length >= 4)); }
function parecida(a, b) {
  const A = palavras(a), B = palavras(b);
  if (A.size < 3 || B.size < 3) return false;
  let comum = 0;
  for (const w of A) if (B.has(w)) comum++;
  return comum / (A.size + B.size - comum) >= 0.6;
}
const cortar = (s, n = 160) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/* ------------------------------------------------------------------ transcripts */

function textoDe(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n');
  return '';
}

const cacheTranscricao = new Map();
function lerTranscricao(dirProj, sessao) {
  if (!sessao) return null;
  if (cacheTranscricao.has(sessao)) return cacheTranscricao.get(sessao);
  let bruto = null;
  try { bruto = fs.readFileSync(path.join(dirProj, `${sessao}.jsonl`), 'utf8'); } catch { /* sem transcript */ }
  if (bruto == null) { cacheTranscricao.set(sessao, null); return null; }
  const vistos = new Set();
  const chamadas = [];
  const ferramentas = [];
  let primeiroPrompt = null;
  for (const linha of bruto.split('\n')) {
    if (!linha) continue;
    let d;
    try { d = JSON.parse(linha); } catch { continue; }
    if (d.isSidechain) continue;
    const m = d.message || {};
    if (d.type === 'user' && primeiroPrompt == null) {
      const t = textoDe(m.content);
      if (t.trim()) primeiroPrompt = t;
    }
    if (d.type !== 'assistant') continue;
    const id = m.id || d.uuid;
    if (m.usage && !vistos.has(id)) {
      vistos.add(id);
      const u = m.usage;
      chamadas.push({ ts: d.timestamp, ctx: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), lido: u.cache_read_input_tokens || 0 });
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b && b.type === 'tool_use') ferramentas.push({ ts: d.timestamp, nome: b.name, entrada: b.input || {} });
    }
  }
  const r = { chamadas, ferramentas, primeiroPrompt, escritasSubagentes: escritasDosSubagentes(dirProj, sessao) };
  cacheTranscricao.set(sessao, r);
  return r;
}

/** Escritas dos subagentes da sessão (skill-worker, verificador): o relatório da etapa costuma sair deles. */
function escritasDosSubagentes(dirProj, sessao) {
  const dir = path.join(dirProj, sessao, 'subagents');
  const lista = [];
  let arqs = [];
  try { arqs = fs.readdirSync(dir).filter((a) => a.endsWith('.jsonl')); } catch { return lista; }
  for (const a of arqs) {
    let bruto = '';
    try { bruto = fs.readFileSync(path.join(dir, a), 'utf8'); } catch { continue; }
    for (const linha of bruto.split('\n')) {
      if (!linha.includes('"tool_use"')) continue;
      let d;
      try { d = JSON.parse(linha); } catch { continue; }
      const m = d.message || {};
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b && b.type === 'tool_use') lista.push({ ts: d.timestamp, nome: b.name, entrada: b.input || {} });
      }
    }
  }
  return lista;
}

function numeros(tr) {
  if (!tr || !tr.chamadas.length) return { chamadas: 0 };
  const ctx = tr.chamadas.map((c) => c.ctx);
  return {
    chamadas: ctx.length,
    primeiro: ctx[0],
    ultimo: ctx[ctx.length - 1],
    medio: Math.round(media(ctx)),
    medioRecente: Math.round(media(ctx.slice(-20))),
    maximo: ctx.reduce((a, b) => Math.max(a, b), 0),
    lidoTotal: tr.chamadas.reduce((a, c) => a + c.lido, 0),
  };
}

const entradaTexto = (f) => { try { return JSON.stringify(f.entrada); } catch { return ''; } };
const ehEscritaNoCiclo = (f) => {
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(f.nome)) return /\/(specs|aprendizado)\//.test(String(f.entrada.file_path || f.entrada.notebook_path || ''));
  if (f.nome === 'Bash') return RX_ESCRITA_BASH.test(String(f.entrada.command || ''));
  return false;
};

/* ------------------------------------------------------------------ servidor do Office */

/** O processo do Office (porta padrão) começou antes da última mudança do server.js? Só Linux/WSL. */
function servidorDoOffice() {
  try {
    const arq = path.join(E.OFFICE, 'server.js');
    const mtime = fs.statSync(arq).mtimeMs;
    const btime = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m) || [])[1]);
    if (!btime) return null;
    for (const pid of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      let cmd;
      try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { continue; }
      if (!cmd.length || path.basename(cmd[0]) !== 'node') continue;
      const alvo = cmd.find((a) => a === 'server.js' || a.endsWith('/server.js'));
      if (!alvo || cmd.includes('--simular') || cmd.includes('--porta')) continue;
      let cwd = '';
      try { cwd = fs.realpathSync(`/proc/${pid}/cwd`); } catch { continue; }
      if (path.resolve(cwd, alvo) !== path.resolve(arq)) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const campos = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const inicio = (btime + Number(campos[19]) / 100) * 1000;
      return { pid: Number(pid), desde: new Date(inicio).toISOString(), desatualizado: mtime > inicio + 1000 };
    }
  } catch { /* fora do Linux */ }
  return null;
}

/* ------------------------------------------------------------------ análise */

/** Linha do tempo de um contexto a partir dos eventos. */
function historico(evs, id) {
  const h = { criar: null, segmentos: [], passos: [], perguntas: [], mensagens: [], metricas: [] };
  let aberta = null;
  for (const ev of evs) {
    if (ev.contexto !== id) continue;
    switch (ev.tipo) {
      case 'contexto.criar':
        h.criar = ev;
        h.segmentos.push({ sessao: ev.sessionId || null, desde: ev.ts, rotacao: false });
        break;
      case 'contexto.sessao': {
        const atual = h.segmentos[h.segmentos.length - 1];
        if (ev.rotacao) h.segmentos.push({ sessao: ev.sessionId, desde: ev.ts, rotacao: true, motivo: ev.motivo || 'etapa', tamanho: ev.tamanho || null });
        else if (!atual) h.segmentos.push({ sessao: ev.sessionId, desde: ev.ts, rotacao: false });
        else if (!atual.sessao) atual.sessao = ev.sessionId;
        else if (atual.sessao !== ev.sessionId) h.segmentos.push({ sessao: ev.sessionId, desde: ev.ts, rotacao: false, foraDaRegra: true });
        break;
      }
      case 'passo': h.passos.push({ ts: ev.ts, passo: ev.passo, status: ev.status, resumo: ev.resumo || '' }); break;
      case 'pergunta.abrir':
        if (ev.tipoPergunta === 'chat' || ev.tipoPergunta === 'status') { aberta = null; break; }
        aberta = { ts: ev.ts, tipo: ev.tipoPergunta || 'duvida', chave: ev.chave || null, texto: ev.texto || '', resposta: null, respondidaEm: null };
        h.perguntas.push(aberta);
        break;
      case 'pergunta.responder':
        if (aberta) { aberta.resposta = ev.texto || ''; aberta.respondidaEm = ev.ts; aberta = null; }
        break;
      case 'mensagem.usuario': h.mensagens.push({ ts: ev.ts, texto: ev.texto || '' }); break;
      case 'metricas': if (ev.custoSessaoUsd != null) h.metricas.push({ ts: ev.ts, usd: Number(ev.custoSessaoUsd) || 0 }); break;
      default: break;
    }
  }
  for (let i = 0; i < h.segmentos.length; i++) h.segmentos[i].ate = h.segmentos[i + 1] ? h.segmentos[i + 1].desde : null;
  return h;
}

const dentro = (ts, de, ate) => ts && (!de || ts >= de) && (!ate || ts < ate);
const custoNo = (h, seg) => {
  const xs = h.metricas.filter((m) => dentro(m.ts, seg.desde, seg.ate)).map((m) => m.usd);
  return xs.length ? Math.max(...xs) : null;
};

/** Passos fechados (último status DONE) até um instante. */
function fechadosAte(h, ts) {
  const ult = new Map();
  for (const p of h.passos) if (p.ts <= ts) ult.set(p.passo, p);
  return [...ult.values()].filter((p) => p.status === 'DONE').sort((a, b) => (a.ts < b.ts ? -1 : 1));
}

function analisarTroca(h, i, dirProj) {
  const seg = h.segmentos[i];
  const ant = h.segmentos[i - 1];
  const t = seg.desde;
  const fechados = fechadosAte(h, t);
  // troca por tamanho é no meio da etapa: nenhuma etapa fechou para dispará-la
  const porTamanho = seg.motivo === 'tamanho';
  const gatilho = porTamanho ? null : (fechados[fechados.length - 1] || null);
  const ultimoStatus = new Map();
  if (porTamanho) for (const p of h.passos) if (p.ts <= t) ultimoStatus.set(p.passo, p);
  const emAndamento = [...ultimoStatus.values()].filter((p) => p.status === 'ACTIVE').sort((a, b) => (a.ts < b.ts ? -1 : 1)).pop() || null;
  const trNova = lerTranscricao(dirProj, seg.sessao);
  const trAntiga = lerTranscricao(dirProj, ant && ant.sessao);
  const nNova = numeros(trNova);
  const nAntiga = numeros(trAntiga);
  const sinais = []; // { nivel: 'problema'|'atencao'|'info', texto }

  // passagem e retomada
  const passagem = !!(trNova && /SESS[ÃA]O NOVA/.test(trNova.primeiroPrompt || ''));
  const primeiras = trNova ? trNova.ferramentas.slice(0, 30) : [];
  const leuStatus = primeiras.some((f) => f.nome === 'Bash' && /estado\.js\s+status/.test(String(f.entrada.command || '')));
  const leuCiclo = primeiras.some((f) => /specs\//.test(entradaTexto(f)));
  if (!trNova) sinais.push({ nivel: 'problema', texto: `não achei o transcript da sessão nova (${curta(seg.sessao)})` });
  else if (!passagem) sinais.push({ nivel: 'problema', texto: 'o primeiro prompt da sessão nova não trouxe o texto de passagem ("SESSÃO NOVA")' });
  if (trNova && nNova.chamadas >= MIN_CHAMADAS && !leuStatus && !leuCiclo) sinais.push({ nivel: 'atencao', texto: 'a sessão nova não leu estado.js status nem a pasta do ciclo nas primeiras chamadas' });

  // etapa refeita
  const idsFechados = new Set(fechados.map((p) => p.passo));
  const refeitas = [...new Set(h.passos.filter((p) => dentro(p.ts, t, seg.ate) && p.status === 'ACTIVE' && idsFechados.has(p.passo)).map((p) => p.passo))];
  for (const p of refeitas) sinais.push({ nivel: 'problema', texto: `a etapa ${p}, fechada antes da troca, voltou a ACTIVE depois dela` });

  // pergunta repetida
  const respondidasAntes = h.perguntas.filter((q) => q.resposta != null && q.ts < t);
  const depois = h.perguntas.filter((q) => dentro(q.ts, t, seg.ate));
  const repetidas = [];
  for (const q of depois) {
    const igual = q.chave
      ? respondidasAntes.find((r) => r.chave === q.chave)
      : respondidasAntes.find((r) => !r.chave && parecida(r.texto, q.texto));
    if (igual) repetidas.push({ nova: q, antiga: igual });
  }
  for (const r of repetidas) sinais.push({ nivel: 'atencao', texto: `pergunta parecida com uma já respondida: "${cortar(r.nova.texto, 110)}" (antes, em ${quando(r.antiga.ts)}: "${cortar(r.antiga.texto, 90)}" → ${cortar(r.antiga.resposta, 60)})` });

  // correção do usuário
  const correcoes = h.mensagens.filter((m) => dentro(m.ts, t, seg.ate) && RX_CORRECAO.test(m.texto));
  for (const m of correcoes) sinais.push({ nivel: 'atencao', texto: `o usuário pode ter corrigido algo esquecido (${quando(m.ts)}): "${cortar(m.texto, 140)}"` });

  // o que estava em risco
  const livresAntes = h.mensagens.filter((m) => dentro(m.ts, ant ? ant.desde : null, t));
  const foraDaPassagem = Math.max(0, respondidasAntes.length - PASSAGEM_LEVA);

  // gravou antes de fechar
  const anteriorAoGatilho = gatilho ? fechados.filter((p) => p.ts < gatilho.ts).pop() : null;
  const janelaDe = (anteriorAoGatilho && anteriorAoGatilho.ts) || (ant && ant.desde) || null;
  const janelaAte = gatilho ? new Date(Date.parse(gatilho.ts) + 120000).toISOString() : null;
  const escritas = trAntiga && gatilho
    ? [...trAntiga.ferramentas, ...trAntiga.escritasSubagentes].filter((f) => dentro(f.ts, janelaDe, janelaAte) && ehEscritaNoCiclo(f)).length
    : null;
  if (gatilho && !gatilho.resumo && !escritas) sinais.push({ nivel: 'atencao', texto: `a etapa ${gatilho.passo} fechou sem resumo e sem escrita em specs/ ou aprendizado/ na sessão antiga` });

  // economia
  const custoAntes = ant ? custoNo(h, ant) : null;
  const custoDepois = custoNo(h, seg);
  const base = nAntiga.ultimo || null;
  const poupado = base && nNova.chamadas ? Math.max(0, Math.round(nNova.chamadas * (base - nNova.medio))) : null;
  if (base && nNova.chamadas >= MIN_CHAMADAS && nNova.medio >= base) sinais.push({ nivel: 'info', texto: 'sem economia nesta troca: a sessão antiga ainda era curta' });

  const problemas = sinais.filter((s) => s.nivel === 'problema').length;
  const atencoes = sinais.filter((s) => s.nivel === 'atencao').length;
  let veredito = 'OK';
  if (!trNova) veredito = 'SEM DADOS';
  else if (problemas) veredito = 'PROBLEMA';
  else if (nNova.chamadas < MIN_CHAMADAS && seg.ate == null) veredito = 'CEDO';
  else if (atencoes) veredito = 'ATENÇÃO';

  return {
    numero: i,
    quando: t,
    foraDaRegra: !!seg.foraDaRegra,
    motivo: seg.motivo || 'etapa',
    tamanho: seg.tamanho || null,
    etapaEmAndamento: emAndamento ? emAndamento.passo : null,
    sessaoAntiga: ant ? ant.sessao : null,
    sessaoNova: seg.sessao,
    etapasFechadas: fechados.length,
    gatilho: gatilho ? { passo: gatilho.passo, resumo: gatilho.resumo } : null,
    passagem, leuStatus, leuCiclo,
    refeitas,
    repetidas: repetidas.map((r) => ({ nova: r.nova.texto, chave: r.nova.chave, antiga: r.antiga.texto, resposta: r.antiga.resposta })),
    correcoes: correcoes.map((m) => ({ ts: m.ts, texto: m.texto })),
    perguntasDepois: depois.slice(0, 5).map((q) => ({ ts: q.ts, tipo: q.tipo, chave: q.chave, texto: q.texto })),
    emRisco: { mensagensLivres: livresAntes.length, ultimasMensagens: livresAntes.slice(-5).map((m) => ({ ts: m.ts, texto: m.texto })), decisoesForaDaPassagem: foraDaPassagem },
    gravacao: { resumoDoPasso: gatilho ? gatilho.resumo : null, escritasNaSessaoAntiga: escritas },
    economia: { antes: nAntiga, depois: nNova, custoAntesUsd: custoAntes, custoDepoisUsd: custoDepois, tokensNaoRelidos: poupado },
    sinais,
    veredito,
  };
}

function lerMarca(loja, id) {
  try { return JSON.parse(fs.readFileSync(loja.arquivoRun(id, 'sessao.json'), 'utf8')); } catch { return null; }
}

function analisar(opts) {
  const loja = new E.Loja(opts.dados || undefined);
  const evs = loja.lerEventos();
  const config = E.carregarConfig();
  const porEtapa = !!(config.sessao && config.sessao.novaPorEtapa);
  const n = Number(config.sessao && config.sessao.novaPorTamanho) || 0;
  const limite = n > 0 ? Math.max(100000, n) : 0; // mesmo piso do server.js (limiteTamanho)
  const ligada = porEtapa || !!limite;
  const estado = E.projetar(evs, { fluxos: E.carregarFluxos(), config });
  const dirProj = opts.projetos || process.env.ORQ_PROJETOS || pastaProjeto(E.RAIZ);
  const missoes = [];
  for (const c of estado.contextos) {
    if (c.fluxoId === E.FLUXO_CHAT) continue;
    if (opts.contexto && c.id !== opts.contexto) continue;
    const h = historico(evs, c.id);
    const trocas = [];
    for (let i = 1; i < h.segmentos.length; i++) trocas.push(analisarTroca(h, i, dirProj));
    if (!opts.contexto && E.TERMINAIS.has(c.status) && !trocas.length) continue;
    const segAtual = h.segmentos[h.segmentos.length - 1] || { sessao: c.sessionId, desde: c.criadoEm, ate: null };
    const nAtual = numeros(lerTranscricao(dirProj, c.sessionId || segAtual.sessao));
    const feitas = ((c.atlas && c.atlas.nodes) || []).filter((n) => n.status === 'DONE').length;
    const marca = lerMarca(loja, c.id);
    let proxima;
    if (!ligada) proxima = 'troca desligada';
    else if (E.TERMINAIS.has(c.status)) proxima = 'missão encerrada';
    else if (limite && nAtual.ultimo >= limite) proxima = `no próximo turno, por tamanho (a última chamada leu ${mil(nAtual.ultimo)}, limite ${mil(limite)})`;
    else if (!porEtapa) proxima = `quando a sessão passar de ${mil(limite)} por chamada`;
    else {
      if (!marca) proxima = `marca de partida no próximo turno; a troca vem quando ${c.passoAtual || 'a etapa atual'} fechar`;
      else if (marca.sessionId && c.sessionId && marca.sessionId !== c.sessionId) proxima = 'marca de outra sessão (o próximo turno regrava a marca)';
      else if (feitas > (marca.fechadasAoAbrir || 0)) proxima = 'no próximo turno (já fechou etapa desde que a sessão abriu)';
      else proxima = `quando ${c.passoAtual || 'a etapa atual'} fechar`;
      if (limite) proxima += ` ou quando a sessão passar de ${mil(limite)} por chamada`;
    }
    missoes.push({
      id: c.id, repo: c.repo, titulo: c.titulo || null, status: c.status, passoAtual: c.passoAtual || null,
      sessao: c.sessionId || segAtual.sessao || null, atual: nAtual, custoSessaoUsd: custoNo(h, segAtual),
      etapasFechadas: feitas, marca, proxima, trocas,
    });
  }
  return { ligada, porEtapa, limiteTamanho: limite, servidor: servidorDoOffice(), missoes, em: new Date().toISOString() };
}

/* ------------------------------------------------------------------ saída */

/** De onde veio a troca, em texto: por tamanho (no meio da etapa) ou depois da etapa que fechou. */
function deTroca(tr) {
  if (tr.motivo === 'tamanho') return `por tamanho${tr.tamanho ? ` (${mil(tr.tamanho)} por chamada)` : ''}${tr.etapaEmAndamento ? `, no meio de ${tr.etapaEmAndamento}` : ''}`;
  return tr.gatilho ? `depois de ${tr.gatilho.passo}` : 'sem etapa fechada antes';
}

function textoTroca(m, tr) {
  const L = [];
  L.push(`  Troca ${tr.numero} · ${quando(tr.quando)} · ${deTroca(tr)} (${tr.etapasFechadas} etapa(s) fechada(s)) · sessão ${curta(tr.sessaoAntiga)} → ${curta(tr.sessaoNova)} · ${tr.veredito}${tr.foraDaRegra ? ' · troca fora da regra (nem por etapa nem por tamanho)' : ''}`);
  L.push(`    Retomada: passagem ${tr.passagem ? 'entregue' : 'NÃO entregue'}; ${tr.leuStatus ? 'leu estado.js status' : 'não leu estado.js status'}; ${tr.leuCiclo ? 'leu specs/' : 'não leu specs/'}.`);
  if (tr.motivo === 'tamanho') L.push(`    Gravou antes de trocar: troca no meio da etapa${tr.etapaEmAndamento ? ` ${tr.etapaEmAndamento}` : ''}; a passagem levou as últimas falas da conversa (sem conferência de gravação, porque nenhuma etapa fechou).`);
  else L.push(`    Gravou antes de fechar: ${tr.gravacao.resumoDoPasso ? `resumo "${cortar(tr.gravacao.resumoDoPasso, 90)}"` : 'sem resumo no passo'}; ${tr.gravacao.escritasNaSessaoAntiga == null ? 'escritas: sem dado' : `${tr.gravacao.escritasNaSessaoAntiga} escrita(s) em specs/ ou aprendizado/ na etapa`}.`);
  const r = tr.emRisco;
  L.push(`    Em risco: ${r.mensagensLivres} mensagem(ns) livre(s) do usuário na sessão antiga; ${r.decisoesForaDaPassagem} decisão(ões) mais antigas fora da passagem.`);
  for (const msg of r.ultimasMensagens.slice(-3)) L.push(`      - ${quando(msg.ts)}: "${cortar(msg.texto, 120)}"`);
  if (tr.perguntasDepois.length) {
    L.push('    Perguntas depois da troca:');
    for (const q of tr.perguntasDepois) L.push(`      - ${quando(q.ts)} ${q.tipo}${q.chave ? ` (${q.chave})` : ''}: "${cortar(q.texto, 120)}"`);
  }
  const e = tr.economia;
  L.push(`    Economia: antes ${mil(e.antes.ultimo)} de contexto por chamada (${e.antes.chamadas || 0} chamadas, ${usd(e.custoAntesUsd)}); depois ${mil(e.depois.medio)} em média (${e.depois.chamadas || 0} chamadas, máx. ${mil(e.depois.maximo)}, ${usd(e.custoDepoisUsd)})${e.tokensNaoRelidos ? `; cerca de ${mil(e.tokensNaoRelidos)} de tokens que não foram relidos` : ''}.`);
  const sinais = tr.sinais.filter((s) => s.nivel !== 'info');
  if (sinais.length) {
    L.push('    Sinais:');
    for (const s of sinais) L.push(`      - ${s.nivel === 'problema' ? 'PROBLEMA' : 'ATENÇÃO'}: ${s.texto}`);
  }
  for (const s of tr.sinais.filter((x) => x.nivel === 'info')) L.push(`    Obs.: ${s.texto}`);
  return L;
}

function texto(r) {
  const L = [];
  L.push(`Troca de sessão por etapa: ${r.porEtapa ? 'LIGADA' : 'DESLIGADA'} (orquestrador.json → sessao.novaPorEtapa); por tamanho: ${r.limiteTamanho ? `LIGADA, acima de ${mil(r.limiteTamanho)} por chamada` : 'DESLIGADA'} (sessao.novaPorTamanho)`);
  if (r.servidor) L.push(`Servidor do Office: pid ${r.servidor.pid}, no ar desde ${quando(r.servidor.desde)}${r.servidor.desatualizado ? '; o server.js mudou depois disso: reinicie o Office para valer a versão atual' : '; com o server.js atual'}.`);
  else L.push('Servidor do Office: não achei o processo (desligado ou fora do WSL).');
  if (!r.missoes.length) L.push('', 'Nenhuma missão aberta.');
  for (const m of r.missoes) {
    L.push('', `${m.repo}${m.titulo && m.titulo !== m.repo ? ` · ${m.titulo}` : ''} · ${m.status}${m.passoAtual ? ` · etapa atual: ${m.passoAtual}` : ''} · ${m.id}`);
    const a = m.atual;
    L.push(a.chamadas
      ? `  Sessão atual ${curta(m.sessao)}: ${a.chamadas} chamadas; contexto relido na última ${mil(a.ultimo)} (média recente ${mil(a.medioRecente)}); ${usd(m.custoSessaoUsd)}.`
      : `  Sessão atual ${m.sessao ? curta(m.sessao) : '(nenhuma)'}: sem transcript ainda.`);
    L.push(`  Próxima troca: ${m.proxima}.`);
    if (!m.trocas.length) L.push('  Trocas: nenhuma ainda.');
    for (const tr of m.trocas) L.push(...textoTroca(m, tr));
  }
  return L.join('\n');
}

/* ------------------------------------------------------------------ registro em aprendizado/ */

const ARQ_REGISTRO = () => path.join(E.RAIZ, 'aprendizado', 'sessao-por-etapa.md');
const CABECALHO = [
  '# Sessão nova por etapa: conferências',
  '',
  '> Uma entrada por troca de sessão conferida pela skill `/sessao-por-etapa` (`conferir.js --registrar`). Serve para decidir se a troca fica ligada e onde a passagem precisa melhorar. Se o veredito de uma troca mudar, entra uma entrada nova. Entrada nova vai no fim.',
  '',
].join('\n');

function registrar(r) {
  const arq = ARQ_REGISTRO();
  let atual = '';
  try { atual = fs.readFileSync(arq, 'utf8'); } catch { atual = CABECALHO; }
  const novas = [];
  const hoje = quando(r.em, { ano: true });
  for (const m of r.missoes) {
    for (const tr of m.trocas) {
      if (!['OK', 'ATENÇÃO', 'PROBLEMA'].includes(tr.veredito)) continue;
      const chave = `<!-- troca:${m.id}:${tr.sessaoNova}:${tr.veredito} -->`;
      if (atual.includes(chave)) continue;
      const e = tr.economia;
      const sinais = tr.sinais.filter((s) => s.nivel !== 'info');
      novas.push([
        `## ${quando(tr.quando, { ano: true, hora: false })} · ${m.repo}${m.titulo && m.titulo !== m.repo ? ` (${m.titulo})` : ''} · troca ${tr.motivo === 'tamanho' || tr.gatilho ? deTroca(tr) : tr.numero}`,
        chave,
        `- **Veredito:** ${tr.veredito} (conferido em ${hoje})`,
        `- **Troca:** sessão \`${curta(tr.sessaoAntiga)}\` → \`${curta(tr.sessaoNova)}\`, ${tr.etapasFechadas} etapa(s) fechada(s)`,
        `- **Retomada:** passagem ${tr.passagem ? 'entregue' : 'não entregue'}; ${tr.leuStatus ? 'leu' : 'não leu'} \`estado.js status\`; ${tr.leuCiclo ? 'leu' : 'não leu'} \`specs/\``,
        `- **Sinais de perda:** ${sinais.length ? sinais.map((s) => `\n  - ${s.nivel === 'problema' ? '**problema**' : 'atenção'}: ${s.texto}`).join('') : 'nenhum'}`,
        `- **Em risco:** ${tr.emRisco.mensagensLivres} mensagem(ns) livre(s) do usuário antes da troca; ${tr.emRisco.decisoesForaDaPassagem} decisão(ões) fora da passagem`,
        `- **Economia:** antes ${mil(e.antes.ultimo)} por chamada (${usd(e.custoAntesUsd)}); depois ${mil(e.depois.medio)} em média em ${e.depois.chamadas || 0} chamadas (${usd(e.custoDepoisUsd)})${e.tokensNaoRelidos ? `; cerca de ${mil(e.tokensNaoRelidos)} de tokens não relidos` : ''}`,
        '',
      ].join('\n'));
    }
  }
  if (!novas.length) return { arq, novas: 0 };
  fs.mkdirSync(path.dirname(arq), { recursive: true });
  fs.writeFileSync(arq, `${atual.replace(/\s*$/, '\n')}\n${novas.join('\n')}`);
  return { arq, novas: novas.length };
}

/* ------------------------------------------------------------------ cli */

if (require.main === module) {
  try {
    const opts = lerArgs(process.argv.slice(2));
    if (opts.ajuda) {
      console.log('uso: node .claude/skills/sessao-por-etapa/conferir.js [--contexto ID] [--json] [--registrar]');
    } else {
      const r = analisar(opts);
      if (opts.registrar) r.registro = registrar(r);
      if (opts.json) console.log(JSON.stringify(r, null, 2));
      else {
        console.log(texto(r));
        if (r.registro) console.log(`\nRegistro: ${r.registro.novas ? `${r.registro.novas} entrada(s) nova(s) em` : 'nada novo para'} ${path.relative(E.RAIZ, r.registro.arq)}.`);
      }
    }
  } catch (err) {
    console.error(`conferir.js: ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { analisar, historico, analisarTroca, parecida, RX_CORRECAO, registrar, texto };
