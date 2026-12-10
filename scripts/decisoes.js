#!/usr/bin/env node
/**
 * Decisões do usuário: tudo o que ele respondeu nas missões, tirado dos eventos do Office (zero token).
 * Serve para o orquestrador aprender com as respostas e não perguntar de novo o que já foi decidido.
 *
 *   node scripts/decisoes.js buscar --texto "<pergunta que você ia fazer>" [--etapa <passo>] [--max 5]
 *       decisões parecidas já tomadas (mais parecidas primeiro). Rode ANTES de registrar uma pergunta.
 *   node scripts/decisoes.js listar [--desde AAAA-MM-DD] [--etapa <passo>] [--contexto <id>]
 *   node scripts/decisoes.js gravar
 *       reescreve aprendizado/decisoes.md (o registro completo, por etapa). Também roda no fim do buscar e do listar.
 *
 * Entra: pergunta de escolha ou dúvida (não o checkpoint do modo aprendizado) com a resposta que veio depois,
 * nas missões (chat fica de fora). A etapa é a que estava ativa quando a pergunta foi feita.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const RAIZ = process.env.ORQ_RAIZ || path.resolve(__dirname, '..');
const EVENTOS = path.join(RAIZ, '.claude', 'office', 'eventos.jsonl');
const SAIDA = path.join(RAIZ, 'aprendizado', 'decisoes.md');

const PARADAS = new Set(('a o as os de da do das dos e em no na nos nas um uma para por com sem que se ou ao aos the '
  + 'eu voce você me te isso esse essa este esta qual quais como quer posso devo vou seguir sigo agora ja já mais ainda '
  + 'card cards nao não sim pelo pela sua seu').split(' '));

function norm(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}
function tokens(t) {
  return new Set(norm(t).replace(/`[^`]*`/g, ' ').split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !PARADAS.has(w) && !/\d/.test(w)));
}
function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0; for (const w of a) if (b.has(w)) n++;
  return (2 * n) / (a.size + b.size);
}

function coletar() {
  if (!fs.existsSync(EVENTOS)) return [];
  const ctx = new Map(); // contexto -> { repo, titulo, fluxo, etapa, aberta }
  const out = [];
  for (const linha of fs.readFileSync(EVENTOS, 'utf8').split('\n')) {
    if (!linha) continue;
    let e; try { e = JSON.parse(linha); } catch { continue; }
    const id = e.contexto; if (!id) continue;
    const c = ctx.get(id);
    if (e.tipo === 'contexto.criar') { ctx.set(id, { repo: e.repo, fluxo: e.fluxoId, titulo: null, etapa: null, aberta: null }); continue; }
    if (!c) continue;
    if (e.tipo === 'contexto.renomear') c.titulo = e.titulo;
    else if (e.tipo === 'passo' && e.status === 'ACTIVE') c.etapa = e.passo;
    else if (e.tipo === 'pergunta.abrir') {
      c.aberta = (e.tipoPergunta === 'checkpoint' || e.silencioso || c.fluxo === 'chat') ? null
        : { ts: e.ts, tipo: e.tipoPergunta, texto: e.texto || '', explicacao: e.explicacao || '', opcoes: e.opcoes || [], etapa: c.etapa };
    } else if (e.tipo === 'pergunta.responder' && c.aberta) {
      const a = c.aberta; c.aberta = null;
      out.push({ ts: e.ts, contexto: id, missao: c.repo + (c.titulo ? ` (${c.titulo})` : ''), etapa: a.etapa || '-',
        tipo: a.tipo, pergunta: a.texto, opcoes: a.opcoes, resposta: e.texto || '', explicacao: a.explicacao });
    }
  }
  return out;
}

const curto = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const data = (ts) => (ts || '').slice(0, 10).split('-').reverse().join('/');

function gravar(lista) {
  const porEtapa = new Map();
  for (const d of lista) { if (!porEtapa.has(d.etapa)) porEtapa.set(d.etapa, []); porEtapa.get(d.etapa).push(d); }
  const partes = ['# Decisões do usuário nas missões', '',
    '> Gerado por `node scripts/decisoes.js gravar` a partir dos eventos do Office; não edite à mão.',
    '> As decisões que viraram regra (o que se aplica sozinho da próxima vez) ficam em `aprendizado/skills/<skill>.md` → "Decisões do usuário".', ''];
  for (const [etapa, ds] of porEtapa) {
    partes.push(`## Etapa ${etapa}`, '');
    for (const d of ds) partes.push(`- **${data(d.ts)} · ${d.missao}** — ${curto(d.pergunta, 220)}\n  - Resposta: ${curto(d.resposta, 300)}`);
    partes.push('');
  }
  fs.mkdirSync(path.dirname(SAIDA), { recursive: true });
  fs.writeFileSync(SAIDA, partes.join('\n'));
}

function args(a) {
  const op = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) op[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  return op;
}

if (require.main === module) {
  const [cmd, ...resto] = process.argv.slice(2);
  const op = args(resto);
  const lista = coletar();
  if (cmd === 'buscar') {
    if (!op.texto) { console.error('informe --texto "<pergunta>"'); process.exit(2); }
    const q = tokens(op.texto);
    const r = lista.map((d) => ({ d, s: dice(q, tokens(d.pergunta + ' ' + d.opcoes.join(' '))) + (op.etapa && d.etapa === op.etapa ? 0.1 : 0) }))
      .filter((x) => x.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, Number(op.max) || 5);
    if (!r.length) console.log('nenhuma decisão parecida: pergunte ao usuário');
    for (const { d, s } of r) console.log(`[${s.toFixed(2)}] ${data(d.ts)} · ${d.missao} · etapa ${d.etapa}\n  P: ${curto(d.pergunta, 240)}\n  R: ${curto(d.resposta, 300)}`);
    gravar(lista);
  } else if (cmd === 'listar') {
    const f = lista.filter((d) => (!op.desde || d.ts >= op.desde) && (!op.etapa || d.etapa === op.etapa) && (!op.contexto || d.contexto === op.contexto));
    for (const d of f) console.log(`${data(d.ts)} · ${d.missao} · etapa ${d.etapa}\n  P: ${curto(d.pergunta, 200)}\n  R: ${curto(d.resposta, 240)}`);
    console.log(`${f.length} decisão(ões)`);
    gravar(lista);
  } else if (cmd === 'gravar') {
    gravar(lista); console.log(`${lista.length} decisões em ${path.relative(RAIZ, SAIDA)}`);
  } else {
    console.error('use: buscar --texto "..." [--etapa X] | listar [--desde AAAA-MM-DD] [--etapa X] [--contexto ID] | gravar');
    process.exit(2);
  }
}

module.exports = { coletar, tokens, dice, gravar, SAIDA };
