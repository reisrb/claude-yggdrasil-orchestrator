'use strict';
/*
 * avisos.js — usado pelo guarda.js (PreToolUse). Entrega às missões que JÁ estão rodando uma regra nova do usuário,
 * sem reiniciar o Office e sem responder a pergunta aberta delas.
 *
 * Os avisos ficam em .claude/office/avisos.json: [{ "id": "...", "desde": "AAAA-MM-DD", "fluxo": "<fluxo>", "texto": "..." }].
 * "fluxo" é opcional: sem ele, o aviso vale para todas as missões.
 * Na primeira ferramenta que a líder de uma missão usar depois do aviso, a chamada é segurada uma vez com o texto;
 * a líder lê, aplica e refaz a chamada, que passa. O que já foi entregue fica em runs/<ctx>/avisos-vistos.json.
 * Só a líder (subagente tem agent_id), só missões (ORQ_CONTEXTO) do fluxo do aviso. Qualquer erro: deixa passar.
 */
const fs = require('fs');
const path = require('path');

function checar(entrada) {
  const ctx = process.env.ORQ_CONTEXTO;
  if (!ctx || !entrada || entrada.agent_id || process.env.ORQ_PARALELO) return null;
  const raiz = process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, '..', '..');
  let avisos = [];
  try { avisos = JSON.parse(fs.readFileSync(path.join(raiz, '.claude', 'office', 'avisos.json'), 'utf8')); } catch { return null; }
  if (!Array.isArray(avisos) || !avisos.length) return null;
  const dir = path.join(raiz, '.claude', 'office', 'runs', ctx.replace(/[^\w.-]/g, '_'));
  const arq = path.join(dir, 'avisos-vistos.json');
  let vistos = {};
  try { vistos = JSON.parse(fs.readFileSync(arq, 'utf8')); } catch { /* nenhum ainda */ }
  const novos = avisos.filter((a) => a && a.id && a.texto && !vistos[a.id] && (!a.fluxo || ctx.includes(`-${a.fluxo}-`)));
  if (!novos.length) return null;
  for (const a of novos) vistos[a.id] = new Date().toISOString();
  try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(arq, JSON.stringify(vistos, null, 1)); } catch { return null; }
  return [
    `[Office] Regra nova do usuário para todas as missões (contexto ${ctx}). Esta chamada foi segurada só para você ler; refaça-a em seguida se ainda fizer sentido.`,
    ...novos.map((a) => `- (${a.desde || 'hoje'}) ${a.texto}`),
    'Vale a partir de agora, por cima do que estiver no plano ou nas tarefas desta missão.',
  ].join('\n');
}

module.exports = { checar };
