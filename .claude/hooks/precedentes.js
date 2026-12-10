'use strict';
/*
 * precedentes.js — usado pelo guarda.js (PreToolUse/Bash): o orquestrador aprende com as respostas do usuário.
 *
 * Quando a líder vai registrar uma pergunta de escolha ou dúvida (`estado.js pergunta`, não checkpoint),
 * procura nas respostas que o usuário já deu (scripts/decisoes.js, lido dos eventos do Office) as parecidas.
 * Achou: segura a pergunta uma vez e mostra as decisões, para a líder aplicar sem perguntar de novo.
 * O mesmo comando repetido passa (a líder decidiu que o caso é outro). Nada achado: não faz nada.
 * Qualquer erro: deixa passar (fail-open).
 *
 * O que é sempre do usuário não passa por aqui: a confirmação que uma skill pede antes de gravar (o portão dela) e
 * quem aprovou. O time acrescenta as decisões que guarda para si em orquestrador.json → decisoes.semprePerguntar
 * (lista de expressões regulares, sem diferenciar maiúsculas; ex.: ["publicar em produção"]).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LIMIAR = 0.45;
const SEMPRE_PERGUNTAR = [/port[aã]o|\bgrava(r|ção|cao)\b|aprovad[oa] por|quem aprovou/i];

function textoDaOpcao(cmd, nome) {
  // valor entre aspas: termina na aspa (não escapada) seguida de espaço, fim, ou quebra com barra
  const m = cmd.match(new RegExp(`--${nome}\\s+(["'])([\\s\\S]*?)(?<!\\\\)\\1(?=\\s|$)`));
  if (m) return m[2];
  const s = cmd.match(new RegExp(`--${nome}\\s+([^\\s"']+)`));
  return s ? s[1] : '';
}

function semprePerguntar(raiz) {
  const lista = [...SEMPRE_PERGUNTAR];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(raiz, 'orquestrador.json'), 'utf8'));
    for (const r of ((cfg.decisoes || {}).semprePerguntar || [])) { try { lista.push(new RegExp(r, 'i')); } catch { /* expressão inválida: ignora */ } }
  } catch { /* sem configuração */ }
  return lista;
}

// aprendizado/decisoes.md acompanha as respostas: refeito a cada chamada do estado.js, no máximo a cada 10 min
function atualizarRegistro(raiz) {
  try {
    const D = require(path.join(raiz, 'scripts', 'decisoes.js'));
    let idade = Infinity;
    try { idade = Date.now() - fs.statSync(D.SAIDA).mtimeMs; } catch { /* ainda não existe */ }
    if (idade > 10 * 60 * 1000) D.gravar(D.coletar());
  } catch { /* fail-open */ }
}

function checar(entrada) {
  if (!entrada || entrada.tool_name !== 'Bash' || entrada.agent_id) return null;
  const cmd = String((entrada.tool_input || {}).command || '');
  const raiz = process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, '..', '..');
  if (/estado\.js/.test(cmd)) atualizarRegistro(raiz);
  if (!/estado\.js["']?\s+pergunta\b/.test(cmd)) return null;
  const tipo = textoDaOpcao(cmd, 'tipo');
  if (!tipo || tipo === 'checkpoint') return null;
  const texto = textoDaOpcao(cmd, 'texto');
  if (!texto) return null;
  if (semprePerguntar(raiz).some((r) => r.test(texto))) return null;
  const ctx = textoDaOpcao(cmd, 'contexto') || process.env.ORQ_CONTEXTO || '_';

  const dir = path.join(raiz, '.claude', 'office', 'runs', ctx.replace(/[^\w.-]/g, '_'));
  const arq = path.join(dir, 'precedentes.json');
  const chave = crypto.createHash('sha1').update(`${ctx}|${texto}`).digest('hex').slice(0, 16);
  let vistos = {};
  try { vistos = JSON.parse(fs.readFileSync(arq, 'utf8')); } catch { /* primeiro */ }
  if (vistos[chave]) return null; // já mostrou: a líder decidiu perguntar mesmo assim

  const D = require(path.join(raiz, 'scripts', 'decisoes.js'));
  const q = D.tokens(texto);
  const achados = D.coletar()
    .filter((d) => d.resposta && !/^explica melhor/i.test(d.resposta.trim()))
    .map((d) => ({ d, s: D.dice(q, D.tokens(`${d.pergunta} ${d.opcoes.join(' ')}`)) }))
    .filter((x) => x.s >= LIMIAR)
    .sort((a, b) => b.s - a.s || (a.d.ts < b.d.ts ? 1 : -1))
    .slice(0, 3);
  if (!achados.length) return null;

  // mesmas decisões já mostradas neste contexto (a líder reescreveu a pergunta): deixa passar
  const chaveSet = crypto.createHash('sha1').update(`${ctx}|${achados.map((x) => x.d.ts).join(',')}`).digest('hex').slice(0, 16);
  if (vistos[chaveSet]) return null;
  vistos[chave] = vistos[chaveSet] = new Date().toISOString();
  try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(arq, JSON.stringify(vistos, null, 1)); } catch { return null; }

  const curto = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  const data = (ts) => (ts || '').slice(0, 10).split('-').reverse().join('/');
  return [
    '[decisões do usuário] Antes de perguntar: ele já respondeu casos parecidos (scripts/decisoes.js):',
    ...achados.map(({ d }) => `- ${data(d.ts)} · ${d.missao} · etapa ${d.etapa}\n  P: ${curto(d.pergunta, 220)}\n  R: ${curto(d.resposta, 280)}`),
    `Se uma delas cobre este caso, aplique sem perguntar: siga com a decisão e conte na conversa com estado.js mensagem --contexto ${ctx} --texto "Apliquei a sua decisão de <data> (<missão>): <o quê>. Se aqui é diferente, me diga."`,
    'Pergunte mesmo assim (rode o mesmo comando de novo, que passa) quando: o caso difere no que importa; é a confirmação que uma skill pede antes de gravar, quem aprovou ou uma decisão que o time guarda para o usuário; é irreversível ou muda o escopo; ou as decisões acima se contradizem (cite-as na explicação, a mais recente como recomendada).',
  ].join('\n');
}

module.exports = { checar };
