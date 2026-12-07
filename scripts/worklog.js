#!/usr/bin/env node
/**
 * Worklog card a card: a cada etapa que fecha, o tempo dos turnos da missão vai como worklog no card que a etapa moveu
 * (o total do épico fica nos campos de tempo do time, não em worklog). Mede nos eventos do Office (zero token) e lança no
 * Jira pela REST, com o site e o e-mail de orquestrador.json → meusCards e o token em JIRA_API_TOKEN.
 *
 *   node scripts/worklog.js medir --contexto <id>
 *       minutos dos turnos da missão desde o último lançamento dela (ou desde o início).
 *   node scripts/worklog.js lancar --contexto <id> --card <CHAVE> --etapa "<nome>" [--min N] [--seco]
 *       lança no card o tempo medido desde o último lançamento da missão (ou N min, se o usuário deu o valor) e marca até
 *       onde mediu, para o próximo card começar dali. Comentário: estimativa do usuário pela medição dos turnos.
 *   node scripts/worklog.js lancar --card <CHAVE> --etapa "<nome>" --min N --inicio <ISO> --nota "<texto>" [--marcar <ctx,...>] [--seco]
 *       lançamento sem missão (retroativo), com o valor e a data dados. --marcar: as missões cujos turnos até agora este
 *       lançamento já cobre (o próximo lançamento delas mede só dali para frente).
 *   node scripts/worklog.js marcar --marcar <ctx@ISO,...> --nota "<por quê>"
 *       só a marca de até onde a missão já está coberta, sem lançar (o tempo até ali já foi lançado de outro jeito).
 *   node scripts/worklog.js listar [--card <CHAVE>]
 *
 * Não lança duas vezes o mesmo card e etapa (use --de-novo para forçar). Cada lançamento fica em
 * aprendizado/worklog-lancados.jsonl. O token (JIRA_API_TOKEN) nunca é impresso.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const RAIZ = process.env.ORQ_RAIZ || path.resolve(__dirname, '..');
const EVENTOS = path.join(RAIZ, '.claude', 'office', 'eventos.jsonl');
const REGISTRO = path.join(RAIZ, 'aprendizado', 'worklog-lancados.jsonl');

function args(v) {
  const o = { _: [] };
  for (let i = 0; i < v.length; i++) {
    if (v[i].startsWith('--')) { const k = v[i].slice(2); o[k] = v[i + 1] && !v[i + 1].startsWith('--') ? v[++i] : true; } else o._.push(v[i]);
  }
  return o;
}
const ler = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const lancados = () => ler(REGISTRO);
const nomeOrq = () => { try { return JSON.parse(fs.readFileSync(path.join(RAIZ, 'orquestrador.json'), 'utf8')).nome || 'orquestrador'; } catch { return 'orquestrador'; } };
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m} min`);

/** Turnos da missão depois do último lançamento dela: { min, inicio, ate, turnos }. */
function medir(contexto) {
  const marcas = lancados().map((r) => (r.contexto === contexto ? r.ate : (r.marcas || {})[contexto])).filter(Boolean).map((t) => Date.parse(t));
  const ult = marcas.length ? Math.max(...marcas) : 0;
  const turnos = ler(EVENTOS).filter((e) => e.tipo === 'metricas' && e.contexto === contexto && e.duracaoMs && Date.parse(e.ts) > ult);
  const ms = turnos.reduce((t, e) => t + e.duracaoMs, 0);
  return {
    min: Math.round(ms / 60000), turnos: turnos.length,
    inicio: turnos.length ? Date.parse(turnos[0].ts) - turnos[0].duracaoMs : null,
    ate: turnos.length ? turnos[turnos.length - 1].ts : null,
  };
}

/** started do Jira no fuso de Brasília: 2026-12-03T10:00:00.000-0300. */
function inicioJira(ms) {
  const d = new Date(ms - 3 * 3600000);
  return `${d.toISOString().slice(0, 23)}-0300`;
}

function credencial() {
  const token = process.env.JIRA_API_TOKEN || ''; // o mesmo token da aba Meus Cards (meusCards.tokenEnv)
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(RAIZ, 'orquestrador.json'), 'utf8')).meusCards || {}; } catch { /* sem config */ }
  const email = cfg.email || process.env.JIRA_EMAIL || '';
  const site = String(cfg.site || '').replace(/\/+$/, '');
  if (!token || !email || !/^https:\/\//.test(site)) throw new Error('falta credencial do Jira (JIRA_API_TOKEN, meusCards.email ou meusCards.site no orquestrador.json)');
  return { site, auth: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64') };
}

async function lancarNoJira({ card, seg, inicio, texto }) {
  const { site, auth } = credencial();
  const corpo = { timeSpentSeconds: seg, started: inicioJira(inicio), comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: texto }] }] } };
  const url = (n) => `${site}/rest/api/3/issue/${encodeURIComponent(card)}/worklog?adjustEstimate=leave${n ? '&notifyUsers=false' : ''}`;
  const post = (n) => fetch(url(n), { method: 'POST', headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(corpo), signal: AbortSignal.timeout(20000) });
  let r = await post(true);
  if (r.status === 403) r = await post(false); // notifyUsers=false pode exigir permissão: tenta do jeito padrão
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Jira recusou o worklog em ${card} (HTTP ${r.status}): ${((j.errorMessages || []).concat(Object.values(j.errors || {}))).join(' ') || 'sem detalhe'}`);
  return j.id;
}

async function main() {
  const [cmd, ...resto] = process.argv.slice(2);
  const a = args(resto);
  if (cmd === 'medir') {
    if (!a.contexto) throw new Error('uso: medir --contexto <id>');
    const m = medir(a.contexto);
    console.log(`${a.contexto}: ${fmtMin(m.min)} em ${m.turnos} turno(s) desde o último lançamento${m.inicio ? ` (de ${new Date(m.inicio).toLocaleString('pt-BR')} a ${new Date(m.ate).toLocaleString('pt-BR')})` : ''}`);
    return;
  }
  if (cmd === 'listar') {
    for (const r of lancados().filter((x) => x.card && (!a.card || x.card === a.card))) console.log(`${r.ts.slice(0, 16)} ${r.card} · ${r.etapa} · ${fmtMin(Math.round(r.seg / 60))}${r.contexto ? ` · ${r.contexto}` : ''}${r.seco ? ' · (seco)' : ''}`);
    return;
  }
  if (cmd === 'marcar') { // só a marca, sem worklog: o tempo até ali já foi lançado de outro jeito
    if (!a.marcar || !a.nota) throw new Error('uso: marcar --marcar <ctx@ISO,...> --nota "<por quê>"');
    const marcas = {};
    for (const item of String(a.marcar).split(',').map((x) => x.trim()).filter(Boolean)) { const [c, q] = item.split('@'); if (!q || !Number.isFinite(Date.parse(q))) throw new Error(`marca sem data: ${item}`); marcas[c] = new Date(Date.parse(q)).toISOString(); }
    if (!a.seco) { fs.mkdirSync(path.dirname(REGISTRO), { recursive: true }); fs.appendFileSync(REGISTRO, `${JSON.stringify({ ts: new Date().toISOString(), card: null, etapa: 'marca', seg: 0, marcas, texto: String(a.nota) })}\n`); }
    console.log(`${a.seco ? '(seco) ' : ''}marca gravada: ${Object.entries(marcas).map(([c, t]) => `${c} até ${new Date(t).toLocaleString('pt-BR')}`).join('; ')}`);
    return;
  }
  if (cmd !== 'lancar') throw new Error('comandos: medir | lancar | marcar | listar (veja o cabeçalho do script)');
  const card = String(a.card || '').toUpperCase();
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(card) || !a.etapa) throw new Error('uso: lancar --card <CHAVE> --etapa "<nome>" [--contexto <id>] [--min N] [--inicio ISO] [--nota "..."]');
  if (!a['de-novo'] && lancados().some((r) => r.card === card && r.etapa === a.etapa && !r.seco)) {
    console.log(`${card} · ${a.etapa}: já lançado (aprendizado/worklog-lancados.jsonl). Use --de-novo para lançar outra vez.`);
    return;
  }
  let min, inicio, ate = null, origem, marcas = null;
  if (a.contexto) {
    const m = medir(a.contexto);
    min = a.min != null ? Number(a.min) : m.min;
    inicio = m.inicio || Date.now() - min * 60000;
    ate = m.ate || new Date().toISOString();
    origem = a.min != null ? 'valor informado pelo usuário' : `estimativa do usuário pela medição de ${m.turnos} turno(s) do ${nomeOrq()}`;
  } else {
    if (a.min == null || !a.inicio) throw new Error('sem --contexto, informe --min e --inicio');
    min = Number(a.min); inicio = Date.parse(a.inicio); origem = 'valor informado pelo usuário';
    if (a.marcar) { // até onde cada missão já está coberta
      const ev = ler(EVENTOS);
      marcas = {};
      for (const item of String(a.marcar).split(',').map((x) => x.trim()).filter(Boolean)) {
        const [c, quando] = item.split('@'); // missão@ISO: coberta só até ali; sem @, até o último turno dela
        const t = quando ? new Date(Date.parse(quando)).toISOString() : ev.filter((e) => e.tipo === 'metricas' && e.contexto === c).map((e) => e.ts).sort().pop();
        marcas[c] = t || new Date().toISOString();
      }
    }
    if (!Number.isFinite(inicio)) throw new Error('--inicio inválido (use ISO, ex.: 2026-12-03T10:00:00-03:00)');
  }
  if (!Number.isFinite(min) || min < 1) { console.log(`${card} · ${a.etapa}: nada a lançar (${Number.isFinite(min) ? min : '?'} min medidos).`); return; }
  const texto = a.nota ? String(a.nota) : `${a.etapa}: ${fmtMin(min)}, ${origem} (worklog card a card).`;
  const reg = { ts: new Date().toISOString(), card, etapa: a.etapa, seg: min * 60, inicio: new Date(inicio).toISOString(), ate, contexto: a.contexto || null, ...(marcas ? { marcas } : {}), texto };
  if (a.seco) { console.log(`(seco) ${card} · ${a.etapa}: ${fmtMin(min)} a partir de ${new Date(inicio).toLocaleString('pt-BR')} · "${texto}"`); return; }
  const id = await lancarNoJira({ card, seg: min * 60, inicio, texto });
  fs.mkdirSync(path.dirname(REGISTRO), { recursive: true });
  fs.appendFileSync(REGISTRO, `${JSON.stringify({ ...reg, worklogId: id })}\n`);
  console.log(`${card} · ${a.etapa}: worklog de ${fmtMin(min)} lançado (id ${id}) a partir de ${new Date(inicio).toLocaleString('pt-BR')}.`);
}

main().catch((err) => { console.error(`worklog: ${err.message}`); process.exit(1); });
