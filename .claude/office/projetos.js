'use strict';
/*
 * projetos.js — projetos acopláveis (spec do núcleo, RF8). Cada projetos/<id>/ com um projeto.json é um projeto:
 *   { "nome": "...", "repos": ["nome-em-repos"], "semCodigo": false }
 * Sem a pasta projetos/, tudo funciona como antes.
 */
const fs = require('fs');
const path = require('path');

const ID_VALIDO = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const avisados = new Set();
function avisar(msg) { if (!avisados.has(msg)) { avisados.add(msg); console.warn(`projetos: ${msg}`); } }
function lerJson(arq) { try { return JSON.parse(fs.readFileSync(arq, 'utf8')); } catch { return null; } }

/** Projetos válidos. Um repo declarado em dois projetos fica só no primeiro (ordem alfabética do id), com aviso. */
function carregarProjetos(raiz) {
  const base = path.join(raiz, 'projetos');
  let ids = [];
  try { ids = fs.readdirSync(base).sort(); } catch { return []; }
  const donos = new Map();
  const out = [];
  for (const id of ids) {
    const dir = path.join(base, id);
    const j = ID_VALIDO.test(id) ? lerJson(path.join(dir, 'projeto.json')) : null;
    if (!j) continue;
    const repos = [];
    for (const r of Array.isArray(j.repos) ? j.repos.map(String) : []) {
      if (donos.has(r)) avisar(`o repo "${r}" está em "${donos.get(r)}" e em "${id}"; vale o primeiro`);
      else { donos.set(r, id); repos.push(r); }
    }
    out.push({ id, nome: String(j.nome || id), semCodigo: Boolean(j.semCodigo), repos, dir });
  }
  return out;
}

/** Acrescenta a `fluxos` os de projetos/<id>/fluxos, marcados com `projeto`. Id repetido é ignorado, com aviso. */
function juntarFluxos(raiz, fluxos) {
  for (const p of carregarProjetos(raiz)) {
    let arquivos = [];
    try { arquivos = fs.readdirSync(path.join(p.dir, 'fluxos')).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of arquivos) {
      const fl = lerJson(path.join(p.dir, 'fluxos', f));
      if (!fl || !fl.id || !Array.isArray(fl.passos)) continue;
      if (fluxos[fl.id]) avisar(`fluxo "${fl.id}" do projeto "${p.id}" repete um id que já existe e foi ignorado: troque o id`);
      else fluxos[fl.id] = { ...fl, projeto: p.id };
    }
  }
  return fluxos;
}

/** Arquivos de fluxo de time/ e de todos os projetos. */
function pastasDeFluxos(raiz) {
  return [path.join(raiz, 'time', 'fluxos'), ...carregarProjetos(raiz).map((p) => path.join(p.dir, 'fluxos'))];
}

/** Projeto de uma missão: o do fluxo ou o dono do alvo (repo, ou o próprio projeto sem código). */
function projetoDe(projetos, fluxo, alvo) {
  return projetos.find((p) => (fluxo && fluxo.projeto ? p.id === fluxo.projeto : p.repos.includes(alvo) || (p.semCodigo && p.id === alvo))) || null;
}

/** Motivo para recusar o alvo num fluxo de projeto, ou null. */
function recusaAlvo(projetos, fluxo, alvo) {
  if (!fluxo || !fluxo.projeto || fluxo.alvo === 'jira') return null;
  const p = projetos.find((x) => x.id === fluxo.projeto);
  if (p && (p.repos.includes(alvo) || (p.semCodigo && p.id === alvo))) return null;
  return `o fluxo "${fluxo.id}" é do projeto "${fluxo.projeto}" e não roda em "${alvo}"`;
}

/** Pasta do projeto para o --add-dir, se ele tem skills próprias. */
function pastaComSkills(p) {
  return p && fs.existsSync(path.join(p.dir, '.claude', 'skills')) ? p.dir : null;
}

/** Instrução que abre a sessão de uma missão de projeto. */
function blocoDoProjeto(p, alvo) {
  const base = `projetos/${p.id}`;
  return [
    `Projeto desta missão: "${p.nome}" (${base}/). Antes de agir, leia ${base}/contexto.md e ${base}/regras.md; as regras só acrescentam ao núcleo.`,
    'Não use contexto, regras nem skills de outros projetos.',
    p.semCodigo && alvo === p.id ? `Projeto sem código: não há repos/${alvo}. Os arquivos de trabalho ficam em ${base}/trabalho/, e o resto do ciclo SDD segue igual (specs/${alvo}/).` : '',
  ].filter(Boolean).join('\n');
}

module.exports = { ID_VALIDO, carregarProjetos, juntarFluxos, pastasDeFluxos, projetoDe, recusaAlvo, pastaComSkills, blocoDoProjeto };
