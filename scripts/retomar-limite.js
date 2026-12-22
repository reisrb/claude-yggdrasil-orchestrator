#!/usr/bin/env node
/**
 * retomar-limite.js — retoma sozinho as missões e chats do Office que pararam porque o limite de uso
 * do Claude acabou, assim que o limite renova. Não gasta token: só lê o estado do Office e o arquivo de
 * limites da statusline, e chama a ação "retomar" do Office (o mesmo botão Retomar).
 * Com a janela de 5 h em 100%, as chamadas seguem pelo crédito da conta (uso além do plano), quando
 * ele existe; as missões só param quando não há crédito, e voltam na renovação da janela.
 *
 *   node scripts/retomar-limite.js vigiar          laço sem fim (é o que o serviço roda)
 *   node scripts/retomar-limite.js status          o que está parado por limite e quando volta
 *   node scripts/retomar-limite.js uma-vez [--seco] uma passada (--seco: só mostra, não retoma)
 *
 *   node scripts/retomar-limite.js instalar [--seco] serviço do systemd do usuário (Linux/WSL), Restart=always
 *   node scripts/retomar-limite.js desinstalar
 * Serviço: ~/.config/systemd/user/orq-retomar-<pasta>.service (um por instância).
 *   systemctl --user status orq-retomar-<pasta> · journalctl --user -u orq-retomar-<pasta> -f
 * Sem systemd (Windows nativo): rode `vigiar` pelo Agendador de Tarefas, ao fazer logon.
 * Desligar sem parar o serviço: orquestrador.json → "retomarLimite": false.
 * Registro: aprendizado/retomar-limite.log.
 *
 * Paradas sem decisão: missão EM_ESPERA (a líder encerrou só com um resumo) recebe um empurrão para seguir;
 * missão em ERRO que não é de limite (turno que passou do tempo, servidor que reiniciou no meio, falha do claude)
 * é retomada. Espera 3 min antes, no máximo 3 vezes por missão a cada 2 h, 10 min entre uma e outra; nunca mexe em
 * pausa feita por você, teto de custo, bloqueio, pergunta, contexto do terminal. Desligar só esta parte:
 * orquestrador.json → "vigia": { "retomarParadas": false }.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const RAIZ = process.env.ORQ_RAIZ || path.resolve(__dirname, '..');
const ARQ_ESTADO = path.join(RAIZ, '.claude', 'office', 'state.json');
const ARQ_LIMITES = process.env.ORQ_LIMITES || path.join(os.homedir(), '.claude', 'orq-limites.json');
const ARQ_MEMORIA = path.join(RAIZ, '.claude', 'office', 'retomar-limite.json');
const ARQ_LOG = path.join(RAIZ, 'aprendizado', 'retomar-limite.log');

const CICLO_MS = 60 * 1000;
const FOLGA_MS = 90 * 1000;              // espera um pouco depois da hora da renovação
const SEM_HORA_MS = 30 * 60 * 1000;      // sem saber a hora: tenta a cada 30 min
const ENTRE_RETOMADAS_MS = 20 * 1000;    // não acorda todas no mesmo segundo
const LIMITE = /usage limit|rate.?limit|hit your (?:[a-z]+ )*limit|spend limit|limit (?:will )?resets?|\b429\b|out of (?:extra )?usage|usage-credits/i;

const agora = () => Date.now();
const hora = (ms) => new Date(ms).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const lerJson = (arq, padrao) => { try { return JSON.parse(fs.readFileSync(arq, 'utf8')); } catch { return padrao; } };

function log(texto) {
  const linha = `${new Date().toISOString()} ${texto}`;
  console.log(linha);
  try { fs.appendFileSync(ARQ_LOG, `${linha}\n`); } catch { /* sem log, segue */ }
}

function ligado() {
  const o = lerJson(path.join(RAIZ, 'orquestrador.json'), {});
  return o.retomarLimite !== false;
}

function contextos() {
  const s = lerJson(ARQ_ESTADO, {});
  const l = Array.isArray(s.contextos) ? s.contextos : Object.values(s.contextos || {});
  return l.filter((c) => c && c.id);
}

/** Parou por limite: PAUSADO_LIMITE, ou ERRO com a mensagem de limite do Claude. */
function parouPorLimite(c) {
  if (c.noTerminal || c.origem === 'terminal') return false;
  if (c.status === 'PAUSADO_LIMITE') return true;
  return c.status === 'ERRO' && LIMITE.test(String(c.motivo || ''));
}

const MESES = { jan: 0, feb: 1, fev: 1, mar: 2, apr: 3, abr: 3, may: 4, mai: 4, jun: 5, jul: 6, aug: 7, ago: 7, sep: 8, set: 8, oct: 9, out: 9, nov: 10, dec: 11, dez: 11 };

/** Hora da renovação escrita na mensagem ("resets 2:10pm (UTC)", "resets Dec 13, 9am"). */
function horaDaMensagem(motivo, desde) {
  const m = String(motivo || '').match(/resets?\s+(?:on\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m || (!m[5] && !m[4])) return null;
  let h = Number(m[3]) % 12; if ((m[5] || '').toLowerCase() === 'pm') h += 12; if (!m[5]) h = Number(m[3]);
  const min = Number(m[4] || 0);
  const base = new Date(desde || agora());
  const d = new Date(base);
  if (m[1] && MESES[m[1].toLowerCase()] != null) { d.setMonth(MESES[m[1].toLowerCase()], Number(m[2])); }
  d.setHours(h, min, 0, 0);
  if (d.getTime() < base.getTime() - 60 * 1000) {
    if (m[1]) d.setFullYear(d.getFullYear() + 1); else d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

/** Janela ainda esgotada segundo a statusline (5 h ou semana a 100% com renovação no futuro). */
function esgotadoAte() {
  const j = lerJson(ARQ_LIMITES, null);
  const r = (j && j.rate_limits) || {};
  let ate = 0;
  for (const w of [r.five_hour, r.seven_day]) {
    if (!w || w.used_percentage == null || Number(w.used_percentage) < 100 || !w.resets_at) continue;
    const ms = Number(w.resets_at) < 1e12 ? Number(w.resets_at) * 1000 : Number(w.resets_at);
    if (ms > agora()) ate = Math.max(ate, ms);
  }
  return ate;
}

// ---- paradas sem decisão do usuário
const ESPERA_MS = 3 * 60 * 1000;
const ENTRE_ACOES_MS = 10 * 60 * 1000;
const JANELA_MS = 2 * 3600 * 1000;
const MAX_NA_JANELA = 3;
const NAO_RETOMAR = /pausado por você|contexto pausado|teto de US\$|or[cç]amento/i;
const nomeOrq = () => lerJson(path.join(RAIZ, 'orquestrador.json'), {}).nome || 'orquestrador';
const empurrao = () => `[vigia do ${nomeOrq()}] Esta missão ficou parada sem pergunta, bloqueio nem conclusão. Confira o que estava em andamento: se um worker ou um acompanhamento parou quando o turno anterior acabou, relance a partir do que está salvo (relatório, checklist, estado da skill), sem refazer o que já terminou, e acompanhe no turno até o fim, sem encerrar com trabalho em segundo plano. Se há trabalho que não depende do usuário, siga. Se depende de alguém de fora, bloqueie (estado.js bloquear). Se precisa de uma decisão real dele, pergunte. Se acabou, conclua.`;

function paradasLigadas() {
  const o = lerJson(path.join(RAIZ, 'orquestrador.json'), {});
  return !(o.vigia && o.vigia.retomarParadas === false);
}

/** 'espera' (empurrão) ou 'erro' (retomar), ou null se não é caso do vigia. */
function tipoParada(c) {
  if (c.noTerminal || c.origem === 'terminal' || parouPorLimite(c)) return null;
  if (c.status === 'EM_ESPERA') return 'espera';
  if (c.status === 'ERRO' && !NAO_RETOMAR.test(String(c.motivo || ''))) return 'erro';
  return null;
}

function planoParadas(memoria) {
  const mem = memoria.paradas || {};
  return contextos().map((c) => ({ c, tipo: tipoParada(c) })).filter((x) => x.tipo).map(({ c, tipo }) => {
    const desde = Date.parse(c.atualizadoEm) || agora();
    const acoes = ((mem[c.id] || {}).acoes || []).filter((t) => agora() - Date.parse(t) < JANELA_MS);
    let volta = desde + ESPERA_MS;
    if (acoes.length) volta = Math.max(volta, Date.parse(acoes[acoes.length - 1]) + ENTRE_ACOES_MS);
    const esgotado = acoes.length >= MAX_NA_JANELA;
    if (esgotado) volta = Date.parse(acoes[0]) + JANELA_MS;
    return { c, tipo, desde, acoes, volta, esgotado, pronto: !esgotado && agora() >= volta };
  }).sort((a, b) => a.volta - b.volta);
}

async function passadaParadas(memoria, { seco = false } = {}) {
  memoria.paradas = memoria.paradas || {};
  const itens = planoParadas(memoria);
  let acao = null;
  let feitas = 0;
  for (const x of itens) {
    const m = memoria.paradas[x.c.id] || { acoes: [] };
    if (x.esgotado) {
      if (!m.avisouEsgotado) { log(`${x.c.id} parou ${MAX_NA_JANELA} vezes em 2 h; deixo para o usuário até ${hora(x.volta)}`); m.avisouEsgotado = true; memoria.paradas[x.c.id] = m; }
      continue;
    }
    if (!x.pronto) continue;
    if (seco) { log(`[seco] ${x.tipo === 'espera' ? 'empurraria' : 'retomaria'} ${x.c.id} (${x.c.status}: ${String(x.c.motivo || '').slice(0, 80)})`); continue; }
    if (!acao) ({ acao } = require(path.join(RAIZ, '.claude', 'office', 'lancar.js')));
    if (feitas++ > 0) await new Promise((r) => setTimeout(r, ENTRE_RETOMADAS_MS));
    m.acoes = [...x.acoes, new Date().toISOString()];
    m.avisouEsgotado = false;
    memoria.paradas[x.c.id] = m;
    try {
      if (x.tipo === 'espera') await acao('mensagem', { contextoId: x.c.id, texto: empurrao() });
      else await acao('retomar', { contextoId: x.c.id });
      log(`${x.tipo === 'espera' ? 'empurrei' : 'retomei'} ${x.c.id} (${x.c.status} desde ${hora(x.desde)}${x.c.motivo ? `: ${String(x.c.motivo).slice(0, 80)}` : ''})`);
    } catch (e) {
      log(`não consegui ${x.tipo === 'espera' ? 'empurrar' : 'retomar'} ${x.c.id}: ${e.message}`);
      if (/fora do ar|não respondeu|token do Office/.test(e.message)) break;
    }
  }
  for (const id of Object.keys(memoria.paradas)) {
    const a = memoria.paradas[id].acoes || [];
    if (!a.length || agora() - Date.parse(a[a.length - 1]) > 24 * 3600 * 1000) delete memoria.paradas[id];
  }
  return itens;
}

/** Último aviso de limite que as missões receberam (stream dos turnos): diz se o crédito está liberado. */
function credito() {
  const runs = path.join(RAIZ, '.claude', 'office', 'runs');
  let arqs = [];
  try { arqs = fs.readdirSync(runs).map((d) => path.join(runs, d, 'stream.jsonl')).filter((f) => fs.existsSync(f)).map((f) => ({ f, m: fs.statSync(f).mtimeMs })).sort((a, b) => b.m - a.m).slice(0, 12); } catch { return null; }
  let melhor = null;
  for (const { f } of arqs) {
    try {
      const fd = fs.openSync(f, 'r'); const tam = fs.fstatSync(fd).size; const n = Math.min(tam, 1024 * 1024);
      const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, tam - n); fs.closeSync(fd);
      const linhas = buf.toString('utf8').split('\n').filter((l) => l.includes('"rate_limit_event"'));
      const ult = linhas.length && JSON.parse(linhas[linhas.length - 1]);
      const i = ult && ult.rate_limit_info;
      if (!i || !i.overageStatus) continue;
      const ts = Date.parse(ult.written_at) || 0;
      if (!melhor || ts > melhor.ts) melhor = { ts, status: i.overageStatus, emUso: !!(i.isUsingOverage || i.overageInUse), renova: i.overageResetsAt ? Number(i.overageResetsAt) * 1000 : null };
    } catch { /* linha cortada: ignora */ }
  }
  return melhor;
}

/** Quando cada contexto parado pode voltar e se já pode. */
function plano(memoria) {
  const k = credito();
  return contextos().filter(parouPorLimite).map((c) => {
    // janela a 100% só segura se o crédito não estiver liberado depois desta parada
    const global = k && k.ts > (Date.parse(c.atualizadoEm) || 0) && /^allowed/.test(k.status) ? 0 : esgotadoAte();
    const desde = Date.parse(c.atualizadoEm) || agora();
    const daMsg = horaDaMensagem(c.motivo, desde);
    const mem = memoria.ctx[c.id] || {};
    let volta = daMsg ? daMsg + FOLGA_MS : desde + SEM_HORA_MS;
    if (global) volta = Math.max(volta, global + FOLGA_MS);
    // já tentei depois desta parada e ele continua parado (a ação falhou): espera 30 min antes de tentar de novo
    if (mem.ultima && Date.parse(mem.ultima) >= desde) volta = Math.max(volta, Date.parse(mem.ultima) + SEM_HORA_MS);
    return { c, desde, volta, pronto: agora() >= volta, fonte: global && global + FOLGA_MS >= volta ? 'statusline' : daMsg ? 'mensagem' : 'sem hora (tenta a cada 30 min)' };
  }).sort((a, b) => a.volta - b.volta);
}

async function passada({ seco = false } = {}) {
  const memoria = lerJson(ARQ_MEMORIA, { ctx: {} });
  memoria.ctx = memoria.ctx || {};
  memoria.ultimoCiclo = new Date().toISOString();
  const itens = plano(memoria);
  const prontos = itens.filter((x) => x.pronto);
  let acao = null;
  for (const [i, x] of prontos.entries()) {
    if (seco) { log(`[seco] retomaria ${x.c.id} (${x.c.status}: ${String(x.c.motivo || '').slice(0, 80)})`); continue; }
    if (!acao) {
      try { ({ acao } = require(path.join(RAIZ, '.claude', 'office', 'lancar.js'))); } catch (e) { log(`sem lancar.js: ${e.message}`); break; }
    }
    if (i > 0) await new Promise((r) => setTimeout(r, ENTRE_RETOMADAS_MS));
    const mem = memoria.ctx[x.c.id] || { tentativas: 0 };
    mem.ultima = new Date().toISOString();
    mem.tentativas = (mem.tentativas || 0) + 1;
    memoria.ctx[x.c.id] = mem;
    try {
      await acao('retomar', { contextoId: x.c.id });
      log(`retomei ${x.c.id} (parado desde ${hora(x.desde)} por limite; renovação por ${x.fonte})`);
    } catch (e) {
      log(`não retomei ${x.c.id}: ${e.message}`);
      if (/fora do ar|não respondeu|token do Office/.test(e.message)) break; // Office fora: tenta no próximo ciclo
    }
  }
  // esquece quem já voltou a andar
  const parados = new Set(itens.map((x) => x.c.id));
  for (const id of Object.keys(memoria.ctx)) if (!parados.has(id) && agora() - Date.parse(memoria.ctx[id].ultima || 0) > 24 * 3600 * 1000) delete memoria.ctx[id];
  memoria.esperando = itens.filter((x) => !x.pronto).map((x) => ({ id: x.c.id, volta: new Date(x.volta).toISOString(), fonte: x.fonte }));
  if (paradasLigadas()) { try { await passadaParadas(memoria, { seco }); } catch (e) { log(`erro nas paradas (sigo): ${e.message}`); } }
  if (!seco) { try { fs.writeFileSync(ARQ_MEMORIA, JSON.stringify(memoria, null, 1)); } catch { /* segue */ } }
  return itens;
}

async function vigiar() {
  log(`vigia ligado (pid ${process.pid}): confere a cada ${CICLO_MS / 1000}s, sem gastar token`);
  let avisouDesligado = false;
  for (;;) {
    try {
      if (ligado()) { avisouDesligado = false; await passada(); }
      else if (!avisouDesligado) { log('desligado em orquestrador.json (retomarLimite: false); sigo vigiando o interruptor'); avisouDesligado = true; }
    } catch (e) { log(`erro na passada (sigo): ${e.message}`); }
    await new Promise((r) => setTimeout(r, CICLO_MS));
  }
}

function status() {
  const memoria = lerJson(ARQ_MEMORIA, { ctx: {} });
  const global = esgotadoAte();
  console.log(`Vigia: ${memoria.ultimoCiclo ? `última passada ${hora(Date.parse(memoria.ultimoCiclo))}` : 'ainda não passou'} · ${ligado() ? 'ligado' : 'DESLIGADO (orquestrador.json)'}`);
  console.log(`Limite (statusline): ${global ? `janela de 5 h ou da semana em 100% até ${hora(global)}` : 'com folga ou já renovado'}`);
  const k = credito();
  console.log(`Crédito (último aviso das missões, ${k ? hora(k.ts) : '–'}): ${!k ? 'sem leitura' : !/^allowed/.test(k.status) ? `ESGOTADO (${k.status})` : k.emUso ? 'liberado e em uso' : 'liberado'}${k && k.renova ? ` · renova ${new Date(k.renova).toLocaleDateString('pt-BR', { timeZone: 'UTC' })}` : ''}`);
  const itens = plano({ ctx: memoria.ctx || {} });
  if (!itens.length) console.log('Nada parado por limite.');
  for (const x of itens) console.log(`- ${x.c.id} · ${x.c.status} · volta ${x.pronto ? 'na próxima passada' : `às ${hora(x.volta)}`} (${x.fonte})`);
  const par = planoParadas(memoria);
  console.log(`Paradas sem decisão (${paradasLigadas() ? 'vigia ligado' : 'DESLIGADO em orquestrador.json'}): ${par.length ? '' : 'nenhuma'}`);
  for (const x of par) console.log(`- ${x.c.id} · ${x.c.status} · ${x.esgotado ? `parou ${MAX_NA_JANELA}x em 2 h, fica com você até ${hora(x.volta)}` : `${x.tipo === 'espera' ? 'empurrão' : 'retomada'} ${x.pronto ? 'na próxima passada' : `às ${hora(x.volta)}`}`}${x.acoes.length ? ` (${x.acoes.length} nas últimas 2 h)` : ''}`);
}

const nomeServico = () => `orq-retomar-${path.basename(RAIZ).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`;

/** Serviço do systemd do usuário: sobe com a sessão e volta sozinho se cair (Restart=always). */
function instalar({ seco = false } = {}) {
  const nome = nomeServico();
  const script = path.join(RAIZ, 'scripts', 'retomar-limite.js');
  const unidade = [
    '[Unit]',
    'Description=Orquestrador: retoma as missões do Office quando o limite de uso renova (sem gastar token)',
    '', '[Service]', 'Type=simple',
    `WorkingDirectory=${RAIZ}`,
    `ExecStart="${process.execPath}" "${script}" vigiar`,
    'Restart=always', 'RestartSec=15',
    '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n');
  if (seco) { console.log(`# ~/.config/systemd/user/${nome}.service\n${unidade}`); return; }
  let systemd = false;
  try { systemd = fs.readFileSync('/proc/1/comm', 'utf8').trim() === 'systemd'; } catch { /* não é Linux */ }
  if (!systemd) {
    console.log(`Sem systemd aqui. Rode em segundo plano por outro meio (no Windows, o Agendador de Tarefas ao fazer logon):\n  "${process.execPath}" "${script}" vigiar`);
    process.exitCode = 1; return;
  }
  const { execFileSync } = require('child_process');
  const dir = path.join(os.homedir(), '.config', 'systemd', 'user');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${nome}.service`), unidade);
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'enable', '--now', `${nome}.service`], { stdio: 'inherit' });
  console.log(`Serviço ${nome} ligado. Ver: systemctl --user status ${nome}. Para subir junto com a máquina, sem login: loginctl enable-linger $USER`);
}

function desinstalar() {
  const nome = nomeServico();
  const { execFileSync } = require('child_process');
  try { execFileSync('systemctl', ['--user', 'disable', '--now', `${nome}.service`], { stdio: 'inherit' }); } catch { /* já parado */ }
  try { fs.unlinkSync(path.join(os.homedir(), '.config', 'systemd', 'user', `${nome}.service`)); } catch { /* não existia */ }
  try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' }); } catch { /* sem systemd */ }
  console.log(`Serviço ${nome} removido.`);
}

if (require.main === module) {
  const cmd = process.argv[2] || 'status';
  if (cmd === 'vigiar') vigiar();
  else if (cmd === 'instalar') instalar({ seco: process.argv.includes('--seco') });
  else if (cmd === 'desinstalar') desinstalar();
  else if (cmd === 'uma-vez') passada({ seco: process.argv.includes('--seco') }).then((l) => console.log(`${l.length} parado(s) por limite`));
  else if (cmd === 'teste') {
    // autoteste da leitura da hora
    const d = new Date(2026, 10, 30, 13, 27).getTime(); // hora local: o teste vale em qualquer fuso
    const casos = [
      ["your 5-hour limit resets 2:10pm (UTC)", d, '30/11, 14:10'],
      ["Claude usage limit reached. Your limit will reset at 7pm", d, '30/11, 19:00'],
      ['resets 9am', d, '01/12, 09:00'],
      ['your weekly limit resets Dec 3, 10am', d, '03/12, 10:00'],
      ['sem hora nenhuma', d, null],
    ];
    let ok = true;
    for (const [t, base, esperado] of casos) {
      const r = horaDaMensagem(t, base); const s = r ? hora(r) : null;
      const bate = s === esperado; ok = ok && bate;
      console.log(`${bate ? 'ok ' : 'ERRO'} ${t} → ${s}`);
    }
    console.log(['sua conta bateu: You\'ve hit your individual spend limit · run /usage-credits', 'Claude AI usage limit reached|1733'].every((t) => LIMITE.test(t)) && !LIMITE.test('turno passou do limite de 120 min') ? 'ok  reconhece a mensagem de limite e ignora o limite de duração do turno' : (ok = false, 'ERRO regex'));
    process.exitCode = ok ? 0 : 1;
  } else status();
}

module.exports = { parouPorLimite, horaDaMensagem, plano, tipoParada, planoParadas };
