'use strict';
// subida.js — notas "para subir em prod" por épico (time/subida-prod/<EPICO>.md) e o checklist delas.
//
// O checklist mora na própria nota, numa seção cujo título tem "Checklist" (ex.: "### Checklist para subir"). Dentro
// dela, cada subtítulo é uma SEÇÃO marcável ("#### Credencial prod"): o usuário marca a seção inteira, e os itens embaixo
// ("- texto") são o que conferir nela. "#### [x] Nome" já nasce marcada (o que a missão já fez e conferiu).
// As marcações do usuário ficam em time/subida-prod/<EPICO>.checklist.json, separadas do texto: o orquestrador pode reescrever a
// nota sem apagar o que o usuário já conferiu. Cada seção é reconhecida pelo nome; renomear a seção zera a marcação dela
// (a antiga fica guardada no arquivo, sem aparecer).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EPICO = /^[A-Z][A-Z0-9]+-\d+$/;
const ID = /^[0-9a-f]{12}$/;
const TITULO = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const ITEM = /^\s*[-*]\s+(?:\[( |x|X)\]\s+)?(.+?)\s*$/;
const MARCA = /^\[( |x|X)\]\s*/;

const erro = (msg, codigo) => Object.assign(new Error(msg), { codigo });
const pasta = (raiz) => path.join(raiz, 'time', 'subida-prod');
const arqNota = (raiz, k) => path.join(pasta(raiz), `${k}.md`);
const arqMarcas = (raiz, k) => path.join(pasta(raiz), `${k}.checklist.json`);
const normal = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

/** Separa o checklist do resto da nota. Devolve { notas, secoes: [{ id, nome, itens: [texto], marcadaNaNota }] }. */
function extrair(texto) {
  const linhas = String(texto || '').replace(/\r\n?/g, '\n').split('\n');
  const fora = [], secoes = [];
  let nivel = 0, sec = null; // nivel > 0 = dentro da seção do checklist
  const nova = (nome, marcada) => { sec = { nome, itens: [], marcadaNaNota: marcada }; secoes.push(sec); return sec; };
  for (const l of linhas) {
    const t = l.match(TITULO);
    if (t && nivel && t[1].length <= nivel) nivel = 0;            // título do mesmo nível ou acima: o checklist acabou
    if (!nivel && t && /checklist/i.test(t[2])) { nivel = t[1].length; sec = null; continue; }
    if (!nivel) { fora.push(l); continue; }
    if (t) { const m = t[2].match(MARCA); nova(t[2].replace(MARCA, ''), Boolean(m && m[1] !== ' ')); continue; }
    const it = l.match(ITEM);
    if (!it) { fora.push(l); continue; }                            // texto solto no checklist continua nas notas
    if (sec) sec.itens.push(it[2]);
    else { nova(it[2], Boolean(it[1] && it[1] !== ' ')); sec = null; } // item sem seção: vira uma seção sozinho
  }
  const vistos = new Map();
  for (const s of secoes) {                                          // id pelo nome; nome repetido ganha id próprio
    const base = hash(normal(s.nome)), n = (vistos.get(base) || 0) + 1; vistos.set(base, n);
    s.id = n === 1 ? base : hash(`${base}#${n}`);
  }
  return { notas: fora.join('\n').replace(/\n{3,}/g, '\n\n').trim(), secoes };
}

function lerMarcas(raiz, k) {
  try {
    const j = JSON.parse(fs.readFileSync(arqMarcas(raiz, k), 'utf8'));
    return j && typeof j.itens === 'object' && j.itens ? j : { itens: {} };
  } catch { return { itens: {} }; }
}

/** Nota do épico para a tela: o texto sem o checklist e o checklist (uma marcação por seção). */
function ler(raiz, k) {
  if (!EPICO.test(k)) throw erro('épico inválido', 400);
  let texto = '';
  try { texto = fs.readFileSync(arqNota(raiz, k), 'utf8'); } catch { return { epico: k, texto: '', checklist: null }; }
  const { notas, secoes } = extrair(texto);
  if (!secoes.length) return { epico: k, texto: notas, checklist: null };
  const marcas = lerMarcas(raiz, k);
  let feitos = 0;
  const ss = secoes.map((s) => {
    const m = marcas.itens[s.id];
    const feito = m ? m.feito === true : s.marcadaNaNota;
    if (feito) feitos++;
    return { id: s.id, nome: s.nome, itens: s.itens, feito, em: m && m.feito ? m.em || null : null };
  });
  return { epico: k, texto: notas, checklist: { secoes: ss, feitos, total: ss.length, salvoEm: marcas.salvoEm || null } };
}

/** Marca ou desmarca uma seção e grava (arquivo temporário + rename: nunca fica pela metade). */
function marcar(raiz, k, id, feito) {
  if (!EPICO.test(k)) throw erro('épico inválido', 400);
  if (!ID.test(String(id || ''))) throw erro('seção inválida', 400);
  if (typeof feito !== 'boolean') throw erro('informe feito (true ou false)', 400);
  const atual = ler(raiz, k);
  const sec = atual.checklist && atual.checklist.secoes.find((x) => x.id === id);
  if (!sec) throw erro('a seção não está mais na nota (ela mudou?): atualize a tela', 409);
  const marcas = lerMarcas(raiz, k);
  const agora = new Date().toISOString();
  marcas.epico = k;
  marcas.salvoEm = agora;
  marcas.itens[id] = { feito, em: agora, secao: sec.nome };
  const dest = arqMarcas(raiz, k), tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(marcas, null, 2)}\n`);
  fs.renameSync(tmp, dest);
  return ler(raiz, k);
}

/** { EPICO: { feitos, total } } de todas as notas com checklist, para o cartão do épico. */
function resumos(raiz) {
  const out = {};
  let nomes = [];
  try { nomes = fs.readdirSync(pasta(raiz)); } catch { return out; }
  for (const n of nomes) {
    const k = n.replace(/\.md$/, '');
    if (k === n || !EPICO.test(k)) continue;
    try { const c = ler(raiz, k).checklist; if (c) out[k] = { feitos: c.feitos, total: c.total }; } catch { /* nota ilegível */ }
  }
  return out;
}

module.exports = { extrair, ler, marcar, resumos };
