#!/usr/bin/env node
'use strict';
/*
 * acessos.js — prontidão de acessos por etapa, por script (zero token).
 *
 * As conferências ficam no orquestrador.json → acessos, uma por id:
 *   "acessos": { "docker": { "rotulo": "Docker", "conferir": "docker info", "resolver": "suba o Docker" } }
 * "conferir" é um comando de shell (bash -lc) que sai com 0 quando o acesso está ok. Ele só testa presença:
 * nunca imprima credencial (a saída não é mostrada). Cada passo do fluxo declara o que usa:
 *   "acessos": ["docker"] (obrigatórios) e "acessosOpcionais": [...]; o "preparo" do passo, se houver, também.
 * A última leitura fica em acessos.json (ao lado deste arquivo) e vale por 10 min.
 *
 *   node .claude/office/acessos.js                         painel dos acessos
 *   node .claude/office/acessos.js --forcar                confere de novo agora
 *   node .claude/office/acessos.js --passo <id> [--fluxo <id>] [--preparo] [--contexto <id>]
 *        confere só o que a etapa pede. Sai com 1 se faltar algo obrigatório e imprime o bloqueio sugerido.
 *   --json   saída em JSON
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const RAIZ = path.resolve(__dirname, '..', '..');
const ARQ = path.join(__dirname, 'acessos.json');
const MAX_IDADE_MS = 10 * 60 * 1000;

function definicoes() {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(RAIZ, 'orquestrador.json'), 'utf8')).acessos || {};
    const out = {};
    for (const [id, x] of Object.entries(a)) {
      if (!/^[\w.-]+$/.test(id) || !x || typeof x.conferir !== 'string') continue;
      out[id] = { rotulo: String(x.rotulo || id), conferir: x.conferir, resolver: String(x.resolver || '—'), timeoutSeg: Number(x.timeoutSeg) > 0 ? Number(x.timeoutSeg) : 30 };
    }
    return out;
  } catch { return {}; }
}
const rotulos = (defs) => Object.fromEntries(Object.entries(defs).map(([id, x]) => [id, { rotulo: x.rotulo, resolver: x.resolver }]));

function rodar(cmd, timeoutSeg) {
  return new Promise((resolve) => {
    execFile('bash', ['-lc', cmd], { cwd: RAIZ, timeout: timeoutSeg * 1000, maxBuffer: 1024 * 1024 }, (err) =>
      resolve(err ? { ok: false, msg: err.killed ? `sem resposta em ${timeoutSeg} s` : `não passou (código ${typeof err.code === 'number' ? err.code : 1})` } : { ok: true, msg: 'ok' }));
  });
}

async function conferirAgora() {
  const defs = definicoes();
  const ids = Object.keys(defs);
  const itens = {};
  for (let i = 0; i < ids.length; i += 4) {
    const lote = await Promise.all(ids.slice(i, i + 4).map((id) => rodar(defs[id].conferir, defs[id].timeoutSeg)));
    lote.forEach((r, j) => { itens[ids[i + j]] = r; });
  }
  const r = { lidoEm: Date.now(), itens };
  try { fs.writeFileSync(ARQ, JSON.stringify(r, null, 2)); } catch { /* só cache */ }
  return r;
}

function lerCache() { try { return JSON.parse(fs.readFileSync(ARQ, 'utf8')); } catch { return null; } }

let emCurso = null;
/** Para o Office: devolve a leitura guardada na hora e confere de novo em segundo plano quando ela envelhece. */
async function ler({ forcar = false } = {}) {
  const defs = definicoes();
  if (!Object.keys(defs).length) return { lidoEm: Date.now(), itens: {}, rotulos: {}, semConfig: true };
  const c = lerCache();
  if ((forcar || !c || Date.now() - c.lidoEm >= MAX_IDADE_MS) && !emCurso) emCurso = conferirAgora().finally(() => { emCurso = null; });
  if (!c) { const r = await emCurso; return { ...r, rotulos: rotulos(defs), conferindo: false }; }
  return { ...c, rotulos: rotulos(defs), conferindo: !!emCurso };
}

function passoDoFluxo(fluxoId, passoId) {
  const dir = path.join(RAIZ, 'time', 'fluxos');
  const ids = fluxoId ? [fluxoId] : fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  const achados = [];
  for (const id of ids) {
    const f = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    const p = (f.passos || []).find((x) => x.id === passoId);
    if (p) achados.push(p);
  }
  if (!achados.length) throw new Error(`passo "${passoId}" não existe${fluxoId ? ` no fluxo ${fluxoId}` : ' em time/fluxos/'}`);
  if (achados.length > 1) throw new Error(`passo "${passoId}" existe em mais de um fluxo: use --fluxo`);
  return achados[0];
}

/** O que falta para a etapa: obrigatórios e opcionais, com o que fazer. */
function avaliarPasso(leitura, passo, preparo = false, defs = definicoes()) {
  const alvo = preparo ? (passo.preparo || {}) : passo;
  const precisa = Array.isArray(alvo.acessos) ? alvo.acessos : [];
  const ajuda = Array.isArray(alvo.acessosOpcionais) ? alvo.acessosOpcionais : [];
  const item = (id) => ({ id, rotulo: (defs[id] || {}).rotulo || id, resolver: (defs[id] || {}).resolver || `defina "${id}" em orquestrador.json → acessos`, ...(leitura.itens[id] || { ok: false, msg: 'não conferido' }) });
  return { passo: passo.id, preparo, precisa, ajuda, faltam: precisa.map(item).filter((x) => !x.ok), faltamOpcionais: ajuda.map(item).filter((x) => !x.ok) };
}

async function cli(argv) {
  const op = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) op[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  if (op.help || op.h) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 19).join('\n')); return 0; }
  const defs = definicoes();
  if (!Object.keys(defs).length) { console.log('Nenhum acesso configurado (orquestrador.json → acessos).'); return 0; }
  const c = lerCache();
  const leitura = op.forcar || !c || Date.now() - c.lidoEm >= MAX_IDADE_MS ? await conferirAgora() : c;
  const idade = Math.round((Date.now() - leitura.lidoEm) / 60000);
  if (!op.passo) {
    if (op.json) { console.log(JSON.stringify(leitura, null, 2)); return 0; }
    console.log(`Acessos (conferido há ${idade} min):`);
    for (const [id, x] of Object.entries(defs)) {
      const l = leitura.itens[id] || { ok: false, msg: 'não conferido' };
      console.log(`  ${l.ok ? '✔' : '✘'} ${x.rotulo.padEnd(32)} ${l.msg}${l.ok ? '' : `  → ${x.resolver}`}`);
    }
    return Object.values(leitura.itens).some((x) => !x.ok) ? 1 : 0;
  }
  const passo = passoDoFluxo(op.fluxo, op.passo);
  const r = avaliarPasso(leitura, passo, !!op.preparo, defs);
  if (op.json) { console.log(JSON.stringify(r, null, 2)); return r.faltam.length ? 1 : 0; }
  const nome = op.preparo ? `o preparo de ${passo.nome || passo.id}` : (passo.nome || passo.id);
  if (!r.precisa.length && !r.ajuda.length) { console.log(`A etapa ${nome} não declara acessos.`); return 0; }
  for (const x of r.faltamOpcionais) console.log(`! Opcional para ${nome}: ${x.rotulo} (${x.msg}) → ${x.resolver}`);
  if (!r.faltam.length) { console.log(`✔ Acessos para ${nome} ok (conferido há ${idade} min).`); return 0; }
  console.log(`✘ Faltam acessos para ${nome}:`);
  for (const x of r.faltam) console.log(`  - ${x.rotulo}: ${x.msg} → ${x.resolver}`);
  console.log('\nBloqueie o contexto até o usuário resolver:');
  console.log(`  node .claude/office/estado.js bloquear --contexto ${op.contexto || '<id>'} --motivo acesso --texto "Faltam acessos para ${nome}: ${r.faltam.map((x) => `${x.rotulo} (${x.resolver})`).join('; ')}" --destrava "node .claude/office/acessos.js --passo ${passo.id}${op.preparo ? ' --preparo' : ''} --forcar sem ✘"`);
  return 1;
}

module.exports = { ler, conferirAgora, avaliarPasso, passoDoFluxo, definicoes };

if (require.main === module) {
  cli(process.argv.slice(2)).then((rc) => { process.exitCode = rc; }, (err) => { console.error(`erro: ${err.message}`); process.exitCode = 2; });
}
