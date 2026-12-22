#!/usr/bin/env node
/**
 * Lança uma missão pelo Office, como o "+ Nova missão": cria o contexto e já abre o primeiro turno.
 * Use quando uma conversa do Office (chat ou missão) for lançar outra missão. O `estado.js contexto criar`
 * sozinho cria um contexto de terminal, sem sessão: no Office ele fica "trabalhando" para sempre.
 *
 *   node .claude/office/lancar.js --repo <repo|CARD> --fluxo <fluxo> [--nota "texto"]
 *
 * Imprime o id do contexto novo. O Office precisa estar no ar (porta de orquestrador.json, 4321 por padrão).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const RAIZ = process.env.ORQ_RAIZ || path.resolve(__dirname, '..', '..');

function porta() {
  try { return JSON.parse(fs.readFileSync(path.join(RAIZ, 'orquestrador.json'), 'utf8')).porta || 4321; } catch { return 4321; }
}

function pedir(metodo, rota, { corpo, cabecalhos = {} } = {}) {
  return new Promise((resolve, reject) => {
    const dados = corpo ? Buffer.from(JSON.stringify(corpo)) : null;
    const req = http.request({ host: '127.0.0.1', port: porta(), path: rota, method: metodo, timeout: 15000,
      headers: { ...cabecalhos, ...(dados ? { 'content-type': 'application/json', 'content-length': dados.length } : {}) } }, (res) => {
      const partes = []; res.on('data', (p) => partes.push(p));
      res.on('end', () => resolve({ status: res.statusCode, texto: Buffer.concat(partes).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('o Office não respondeu')));
    req.on('error', (e) => reject(new Error(`Office fora do ar em 127.0.0.1:${porta()} (${e.code || e.message}); suba com /office`)));
    if (dados) req.write(dados);
    req.end();
  });
}

/** Chama uma ação do Office (POST /<nome>) como o botão faria: trigger, responder, mensagem... */
async function acao(nome, corpo) {
  const pag = await pedir('GET', '/');
  const tok = (pag.texto.match(/name="orq-token" content="([0-9a-f]+)"/) || [])[1];
  if (!tok) throw new Error('não achei o token do Office na página inicial');
  const r = await pedir('POST', `/${nome}`, { corpo, cabecalhos: { 'x-orq-token': tok, origin: `http://localhost:${porta()}` } });
  let j = {}; try { j = JSON.parse(r.texto); } catch { /* texto puro */ }
  if (r.status !== 200) throw new Error(j.erro || j.error || r.texto || `HTTP ${r.status}`);
  return j;
}

async function lancar({ repo, livre, fluxo, nota }) {
  if (!(repo || livre) || !fluxo) throw new Error('informe --fluxo e --repo (ou --livre "caminho ou texto")');
  return (await acao('trigger', { repo, ...(livre ? { livre } : {}), fluxoId: fluxo, ...(nota ? { nota } : {}) })).contextoId;
}

module.exports = { lancar, acao };

if (require.main === module) {
  const a = process.argv.slice(2), op = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) op[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  lancar(op).then((id) => console.log(id)).catch((e) => { console.error(`lancar: ${e.message}`); process.exit(1); });
}
