#!/usr/bin/env node
'use strict';
/*
 * projeto.js — acopla projetos à instância (spec do núcleo, RF8).
 *   node scripts/projeto.js novo <id> [--nome "Nome"] [--repos a,b] [--sem-codigo]
 *   node scripts/projeto.js listar
 */
const fs = require('fs');
const path = require('path');
const P = require('../.claude/office/projetos.js');

const RAIZ = process.env.ORQ_RAIZ ? path.resolve(process.env.ORQ_RAIZ) : path.resolve(__dirname, '..');

function novo(id, { nome, repos = [], semCodigo = false } = {}, raiz = RAIZ) {
  if (!P.ID_VALIDO.test(id || '')) throw new Error(`id inválido: "${id || ''}" (minúsculas, números, ponto, traço; até 40)`);
  const dir = path.join(raiz, 'projetos', id);
  if (fs.existsSync(dir)) throw new Error(`o projeto "${id}" já existe: ${dir}`);
  const todos = P.carregarProjetos(raiz);
  if (todos.some((p) => p.repos.includes(id))) throw new Error(`"${id}" já é o nome de um repo de outro projeto`);
  for (const r of repos) {
    const dono = todos.find((p) => p.repos.includes(r) || p.id === r);
    if (dono) throw new Error(`o repo "${r}" conflita com o projeto "${dono.id}"`);
  }
  const titulo = nome || id;
  const escrever = (rel, texto) => { const a = path.join(dir, rel); fs.mkdirSync(path.dirname(a), { recursive: true }); fs.writeFileSync(a, texto, { flag: 'wx' }); };
  escrever('projeto.json', `${JSON.stringify({ nome: titulo, repos, semCodigo }, null, 2)}\n`);
  escrever('contexto.md', `# ${titulo}\n\n- **O que é:** _(a preencher)_\n- **O que tem para fazer:** _(a preencher)_\n- **Stacks e ferramentas:** _(a preencher)_\n`);
  escrever('regras.md', `# Regras de ${titulo}\n\n> Só **acrescentam** restrições ao \`nucleo.md\` e a \`time/regras.md\`.\n\n_(nenhuma ainda)_\n`);
  escrever('skills-origem.json', `${JSON.stringify({ skills: [] }, null, 2)}\n`);
  escrever('fluxos/.gitkeep', '');
  escrever('.claude/skills/.gitkeep', '');
  if (semCodigo) escrever('trabalho/.gitkeep', '');
  return dir;
}

module.exports = { novo };

if (require.main === module) {
  const [cmd, ...resto] = process.argv.slice(2);
  const valor = (n) => { const i = resto.indexOf(`--${n}`); return i >= 0 ? resto[i + 1] : undefined; };
  try {
    if (cmd === 'novo') {
      const repos = String(valor('repos') || '').split(',').map((x) => x.trim()).filter(Boolean);
      console.log(novo(resto[0], { nome: valor('nome'), repos, semCodigo: resto.includes('--sem-codigo') }));
    } else if (cmd === 'listar') {
      for (const p of P.carregarProjetos(RAIZ)) console.log(`${p.id}  ${p.nome}  ${p.semCodigo ? '[sem código]' : ''} ${p.repos.join(', ')}`);
    } else { console.error('uso: node scripts/projeto.js novo <id> [--nome N] [--repos a,b] [--sem-codigo] | listar'); process.exitCode = 2; }
  } catch (e) { console.error(`projeto: ${e.message}`); process.exitCode = 1; }
}
