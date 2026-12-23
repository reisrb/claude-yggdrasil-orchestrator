'use strict';
/*
 * alvo-livre.js — missão sem repo nem card (spec do núcleo, RF9): o alvo é o caminho de uma pasta ou um texto.
 * O que foi pedido fica em alvos.json, por contexto, para a sessão receber a instrução e o --add-dir.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ARQ = (raiz) => path.join(raiz, '.claude', 'office', 'alvos.json');
const erro = (msg) => Object.assign(new Error(msg), { codigo: 400 });
const slug = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'tarefa';

/** { repo, titulo, caminho?, texto? } a partir do que foi digitado. `nomes` = repos e projetos existentes. */
function resolver(entrada, nomes = []) {
  const t = String(entrada || '').trim().replace(/^"(.*)"$/, '$1');
  if (!t) throw erro('escreva o caminho de uma pasta ou o que é para fazer');
  const git = t.split('\n')[0].trim();
  if (/^(git@[\w.-]+:|ssh:\/\/|https?:\/\/)\S+$/.test(git) && /(\.git$|^git@|^ssh:|github\.com|gitlab)/.test(git)) {
    if (/^https?:\/\/[^/]*@/.test(git)) throw erro('tire o usuário e a senha do endereço do repo');
    const repo = slug(git.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop());
    return { repo, titulo: repo, url: git, texto: t.split('\n').slice(1).join('\n').trim() || undefined };
  }
  const [primeira, ...resto] = t.split('\n'); // caminho na 1ª linha; o pedido pode vir embaixo
  const caminho = primeira.trim().replace(/^"(.*)"$/, '$1');
  const ehCaminho = /^([A-Za-z]:[\\/]|\/|~\/)/.test(caminho);
  const livre = (nome) => (nomes.includes(nome) ? `${nome}-livre` : nome); // não se confunde com um repo de repos/
  if (!ehCaminho) {
    // texto livre: card citado + projeto citado dão o nome; sem nenhum dos dois, o título sai da frase
    const card = (t.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/) || [])[0];
    const proj = [...nomes].sort((a, b) => b.length - a.length).find((n) => n && new RegExp(`(^|[^\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`, 'i').test(t));
    if (card || proj) { const nome = [card, proj].filter(Boolean).join(' · '); return { repo: livre(slug(nome.replace(/ · /g, '-'))), titulo: nome, texto: t }; }
    return { repo: livre(slug(t)), titulo: t.split('\n')[0].slice(0, 60), texto: t };
  }
  let p = caminho.replace(/^~(?=\/)/, os.homedir());
  if (process.platform !== 'win32') p = p.replace(/^([A-Za-z]):[\\/](.*)$/, (_, d, r) => `/mnt/${d.toLowerCase()}/${r.replace(/\\/g, '/')}`);
  p = path.resolve(p);
  let dir = false;
  try { dir = fs.statSync(p).isDirectory(); } catch { /* não existe */ }
  if (!dir) throw erro(`a pasta não existe: ${p}`);
  if (p === path.parse(p).root || p === path.resolve(os.homedir())) throw erro('escolha a pasta de um projeto, não a raiz nem a sua pasta pessoal inteira');
  return { repo: livre(slug(path.basename(p))), titulo: path.basename(p).slice(0, 60), caminho: p, texto: resto.join('\n').trim() || undefined };
}

function ler(raiz) { try { return JSON.parse(fs.readFileSync(ARQ(raiz), 'utf8')); } catch { return {}; } }
function guardar(raiz, id, alvo) {
  fs.writeFileSync(ARQ(raiz), `${JSON.stringify({ ...ler(raiz), [id]: alvo }, null, 2)}\n`);
}
const de = (raiz, id) => ler(raiz)[id] || null;

/** Instrução que abre a sessão de uma missão de alvo livre. */
function bloco(alvo, repo) {
  return [
    alvo.url ? `Alvo desta missão: o repo ${alvo.url}, em repos/${repo} (clone se a pasta não existir).` : '',
    (alvo.caminho || alvo.url) && alvo.texto ? `Pedido do usuário:\n<<<PEDIDO\n${alvo.texto}\nPEDIDO>>>` : '',
    alvo.url ? '' : alvo.caminho
      ? `Alvo desta missão: a pasta ${alvo.caminho} (não há repos/${repo}). Leia e trabalhe nela, com as mesmas regras de repos/: nada muda sem spec, plano e tarefas aprovados.`
      : `Alvo desta missão: pedido em texto livre, sem repositório nem card (não há repos/${repo}):\n<<<PEDIDO\n${alvo.texto}\nPEDIDO>>>`,
    `O ciclo fica em specs/${repo}/.`,
  ].filter(Boolean).join('\n');
}

module.exports = { resolver, guardar, de, bloco };
