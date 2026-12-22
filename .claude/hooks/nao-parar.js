#!/usr/bin/env node
'use strict';
/*
 * nao-parar.js — gancho Stop dos turnos do Office (missões e chats).
 * Objetivo: a missão nunca fica parada sem uma decisão real do usuário.
 *
 * Quando o turno do `claude -p` acaba, o Claude encerra junto tudo o que a líder deixou em segundo plano
 * (worker lançado com run_in_background, Bash em segundo plano, Monitor): um worker pode morrer no mesmo
 * segundo em que a líder encerra o turno dizendo "aguardo o worker". Este gancho lê a saída do turno (runs/<ctx>/turno.out), acha as tarefas
 * que começaram e ainda não terminaram e, se houver, não deixa a líder encerrar: devolve o motivo e o
 * laço para esperar por elas. Sem tarefa pendente, não faz nada.
 *
 * Só age nos turnos do Office (ORQ_CONTEXTO). No máximo MAX_BLOQUEIOS vezes por turno e por MAX_MS
 * de espera; depois deixa encerrar (o vigia scripts/retomar-limite.js retoma a missão parada).
 * Desligar: orquestrador.json → "vigia": { "naoParar": false }. Qualquer erro: deixa encerrar.
 */
const fs = require('fs');
const path = require('path');

const MAX_BLOQUEIOS = 40;
const MAX_MS = 4 * 3600 * 1000;
const FIM = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error']);

/** Tarefas iniciadas no turno que ainda não têm aviso de fim. */
function pendentes(arq) {
  const ini = new Map();
  const fim = new Set();
  for (const l of fs.readFileSync(arq, 'utf8').split('\n')) {
    if (!l.includes('"task_')) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.type !== 'system' || !j.task_id) continue;
    if (j.subtype === 'task_started') ini.set(j.task_id, { id: j.task_id, desc: String(j.description || '').replace(/\s+/g, ' ').slice(0, 100), tipo: j.task_type || '', doWorker: !!j.owned_by_subagent });
    else if (j.subtype === 'task_notification') fim.add(j.task_id);
    else if (j.subtype === 'task_updated' && j.patch && FIM.has(String(j.patch.status || ''))) fim.add(j.task_id);
  }
  return [...ini.values()].filter((t) => !fim.has(t.id));
}

function decidir(entrada, raiz, ctx) {
  if (!ctx) return null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(raiz, 'orquestrador.json'), 'utf8'));
    if (cfg.vigia && cfg.vigia.naoParar === false) return null;
  } catch { /* sem config: segue ligado */ }
  const dir = path.join(raiz, '.claude', 'office', 'runs', ctx.replace(/[^\w.-]/g, '_'));
  const arq = path.join(dir, 'turno.out');
  if (!fs.existsSync(arq)) return null;
  const pend = pendentes(arq);
  if (!pend.length) return null;

  // memória por turno: o turno é identificado pelo início do turno.out
  const turno = String(fs.readFileSync(arq, 'utf8').slice(0, 400).match(/"written_at":"([^"]+)"/)?.[1] || '');
  const arqMem = path.join(dir, 'nao-parar.json');
  let mem = {};
  try { mem = JSON.parse(fs.readFileSync(arqMem, 'utf8')); } catch { /* primeiro */ }
  if (mem.turno !== turno) mem = { turno, bloqueios: 0, desde: new Date().toISOString() };
  if (mem.bloqueios >= MAX_BLOQUEIOS || Date.now() - Date.parse(mem.desde) > MAX_MS) return null;
  mem.bloqueios += 1;
  mem.ultimo = new Date().toISOString();
  mem.pendentes = pend.map((t) => t.id);
  try { fs.writeFileSync(arqMem, JSON.stringify(mem, null, 1)); } catch { /* segue */ }

  const lista = pend.map((t) => `- ${t.desc || t.id} (${t.tipo === 'local_agent' ? 'worker' : t.tipo || 'tarefa'}${t.doWorker ? ', aberta por um worker' : ''})`).join('\n');
  const ids = pend.map((t) => t.id).join(' ');
  return [
    `[não parar] Ainda há ${pend.length} trabalho(s) em segundo plano neste turno:`,
    lista,
    'Se você encerrar o turno agora, o Claude encerra esses trabalhos junto e ninguém acorda a missão (é assim que um worker para no meio). Não encerre: espere eles terminarem com a ferramenta Monitor (ou um Bash que bloqueia), num laço que sai quando o aviso de fim de cada um chega:',
    `  F="${arq}"; for i in ${ids}; do until grep '"task_notification"' "$F" | grep -q "\\"task_id\\":\\"$i\\""; do sleep 20; done; done`,
    'Se o laço parar por tempo, chame de novo. Quando terminarem, leia o resultado e siga com o trabalho. Pergunta já registrada continua no Office e a resposta do usuário chega pela fila. Se um trabalho travou ou não serve mais, pare-o (TaskStop) e só então encerre.',
  ].join('\n');
}

if (require.main === module) {
  let dados = '';
  process.stdin.on('data', (d) => { dados += d; });
  process.stdin.on('end', () => {
    try {
      const entrada = JSON.parse(dados || '{}');
      const raiz = process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, '..', '..');
      const motivo = decidir(entrada, raiz, process.env.ORQ_CONTEXTO || '');
      if (motivo) process.stdout.write(JSON.stringify({ decision: 'block', reason: motivo }));
    } catch { /* fail-open: deixa encerrar */ }
    process.exit(0);
  });
}

module.exports = { pendentes, decidir };
