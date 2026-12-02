'use strict';
// vm.js — aba VM do Office: a VM como executor do orquestrador (scripts/vm.sh). Lê a VM pelo SSH que já existe
// (alias de orquestrador.json → vm.host, ControlMaster), só lendo: CPU, memória, disco, carga, as instâncias orq-* e os
// processos do usuário. A cada 15 s com a aba aberta (ou instância rodando); sem a aba, só se a conexão já estiver aberta
// (conexão sob demanda). Sem vm.host no orquestrador.json, nada é lido. Nenhuma porta nova; nada é instalado na VM.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const HIST_MAX = 240;            // 1 h de pontos a cada 15 s
const VISTO_MS = 90000;          // a aba pediu o /vm há menos disto: lê a cada 15 s
const ALERTA = 85;               // % de CPU, memória ou disco

// Só leitura. Cada bloco começa com "##<nome>" para o parser.
const SCRIPT = String.raw`
echo "##host"; hostname; whoami
echo "##uptime"; cut -d' ' -f1 /proc/uptime
echo "##load"; cut -d' ' -f1-3 /proc/loadavg
echo "##ncpu"; nproc
echo "##stat"; head -1 /proc/stat
echo "##mem"; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
echo "##disco"; df -Pk "$HOME" | tail -1
echo "##unidades"; systemctl --user list-units 'orq-*' --all --no-legend --plain 2>/dev/null
for u in $(systemctl --user list-units 'orq-*' --all --no-legend --plain 2>/dev/null | awk '{print $1}'); do
  echo "##show $u"; systemctl --user show "$u" -p MemoryCurrent -p CPUUsageNSec -p ActiveEnterTimestamp -p MainPID -p ActiveState -p SubState
done
echo "##portas"; ss -ltnpH 2>/dev/null | awk '{print $4, $6}'
echo "##procs"; ps -u "$(id -u)" -o pid=,pcpu=,rss=,etimes=,comm= --sort=-rss | head -8
echo "##espelho"; du -sk "$HOME/orq-vm/espelho" 2>/dev/null | cut -f1
`;

function criarVm({ config, simular = false }) {
  let estado = { conectado: null, lidoEm: 0, erro: null, atual: null, historico: [], instancias: [], processos: [], alerta: false };
  let statAnterior = null, relogio = null, lendo = null, vistoEm = 0;
  const host = () => ((config().vm || {}).host || '');
  const ligado = () => (config().vm || {}).executor === true; // desligado por padrão: o molde não supõe VM nenhuma

  function rodar(cmd, args, timeout) {
    return new Promise((ok) => execFile(cmd, args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (err, out, errOut) =>
      ok({ rc: err ? (err.code || 1) : 0, saida: String(out || ''), erro: String(errOut || (err && err.message) || ''), estourou: !!(err && err.killed) })));
  }

  function blocos(txt) {
    const b = {}; let cur = null;
    for (const l of txt.split('\n')) {
      if (l.startsWith('##')) { cur = l.slice(2).trim(); b[cur] = []; continue; }
      if (cur && l.trim()) b[cur].push(l.trim());
    }
    return b;
  }
  const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

  function interpretar(txt) {
    const b = blocos(txt);
    // CPU: diferença entre duas leituras do /proc/stat
    const st = (b.stat && b.stat[0] || '').split(/\s+/).slice(1).map(n);
    const total = st.reduce((a, x) => a + x, 0), ocioso = (st[3] || 0) + (st[4] || 0);
    let cpu = null;
    if (statAnterior && total > statAnterior.total) cpu = Math.round(100 * (1 - (ocioso - statAnterior.ocioso) / (total - statAnterior.total)));
    statAnterior = { total, ocioso };
    const mem = Object.fromEntries((b.mem || []).map((l) => { const [k, v] = l.split(/:\s+/); return [k, n(String(v).split(' ')[0])]; }));
    const memTotal = mem.MemTotal || 0, memUsada = memTotal - (mem.MemAvailable || 0);
    const d = (b.disco && b.disco[0] || '').split(/\s+/);
    const discoTotal = n(d[1]), discoUsado = n(d[2]);
    const portas = (b.portas || []).map((l) => { const [end, proc] = l.split(' '); const pid = ((proc || '').match(/pid=(\d+)/) || [])[1]; return { porta: n(end.split(':').pop()), pid: pid ? n(pid) : null }; });
    const instancias = (b.unidades || []).map((l) => {
      const [unidade] = l.split(/\s+/);
      const s = Object.fromEntries((b[`show ${unidade}`] || []).map((x) => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));
      const pid = n(s.MainPID);
      return {
        unidade, nome: unidade.replace(/^orq-/, '').replace(/\.service$/, ''), estado: s.ActiveState || '?', sub: s.SubState || '',
        memMB: /^\d+$/.test(s.MemoryCurrent || '') ? Math.round(n(s.MemoryCurrent) / 1048576) : null,
        cpuSeg: /^\d+$/.test(s.CPUUsageNSec || '') ? Math.round(n(s.CPUUsageNSec) / 1e9) : null,
        desde: s.ActiveEnterTimestamp || null, pid: pid || null,
        portas: portas.filter((p) => pid && p.pid === pid).map((p) => p.porta),
      };
    });
    const processos = (b.procs || []).map((l) => { const [pid, pcpu, rss, et, ...c] = l.split(/\s+/); return { pid: n(pid), cpu: n(pcpu), memMB: Math.round(n(rss) / 1024), segundos: n(et), comando: c.join(' ') }; });
    const atual = {
      host: (b.host || [])[0] || '?', usuario: (b.host || [])[1] || '?', uptimeSeg: Math.round(n((b.uptime || [])[0])),
      carga: ((b.load || [])[0] || '').split(' ').map(n), ncpu: n((b.ncpu || [])[0]),
      cpu, memTotalMB: Math.round(memTotal / 1024), memUsadaMB: Math.round(memUsada / 1024), mem: memTotal ? Math.round(100 * memUsada / memTotal) : null,
      discoTotalGB: Math.round(discoTotal / 1048576), discoUsadoGB: Math.round(discoUsado / 1048576), disco: discoTotal ? Math.round(100 * discoUsado / discoTotal) : null,
      espelhoMB: Math.round(n((b.espelho || [])[0]) / 1024),
    };
    return { atual, instancias, processos };
  }

  function execucoes() {   // as últimas execuções do executor (scripts/vm.sh registra em aprendizado/vm-executor.log)
    try {
      return fs.readFileSync(path.join(RAIZ, 'aprendizado', 'vm-executor.log'), 'utf8').trim().split('\n').slice(-10).reverse()
        .map((l) => { const [ts, ...r] = l.split('\t'); return { ts, texto: r.join(' ') }; });
    } catch { return []; }
  }

  async function lerAgora() {
    if (!simular && !host()) return estado; // sem VM configurada
    if (simular) {
      const t = Date.now(), cpu = 20 + Math.round(15 * Math.sin(t / 60000)), mem = 41;
      estado = { ...estado, conectado: true, lidoEm: t, erro: null, alerta: false,
        atual: { host: 'vm-demo', usuario: 'simulacao', uptimeSeg: 86400 * 3, carga: [0.4, 0.3, 0.2], ncpu: 4, cpu, memTotalMB: 15360, memUsadaMB: 6300, mem, discoTotalGB: 295, discoUsadoGB: 9, disco: 3, espelhoMB: 120 },
        instancias: [{ unidade: 'orq-demo.service', nome: 'demo', estado: 'active', sub: 'running', memMB: 412, cpuSeg: 37, desde: new Date(t - 3600000).toString(), pid: 4242, portas: [18080] }],
        processos: [{ pid: 4242, cpu: 3.1, memMB: 412, segundos: 3600, comando: 'java' }] };
      estado.historico = [...estado.historico, { t, cpu, mem, disco: 3 }].slice(-HIST_MAX);
      return estado;
    }
    const r = await rodar('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host(), SCRIPT], 12000);
    if (r.rc !== 0) {
      estado = { ...estado, conectado: false, ocioso: false, lidoEm: Date.now(), erro: r.estourou ? 'a VM não respondeu em 12 s' : (r.erro.split('\n').find((l) => l.trim()) || `ssh saiu com ${r.rc}`).slice(0, 200) };
      return estado;
    }
    const x = interpretar(r.saida);
    const ponto = { t: Date.now(), cpu: x.atual.cpu, mem: x.atual.mem, disco: x.atual.disco };
    const historico = [...estado.historico, ponto].slice(-HIST_MAX);
    const alerta = [x.atual.cpu, x.atual.mem, x.atual.disco].some((v) => v != null && v >= ALERTA);
    estado = { conectado: true, lidoEm: Date.now(), erro: null, ...x, historico, alerta };
    return estado;
  }

  function ler({ forcar = false } = {}) {
    vistoEm = Date.now();
    if (forcar || !estado.lidoEm) { if (!lendo) lendo = lerAgora().finally(() => { lendo = null; }); return lendo.then(() => publico()); }
    return Promise.resolve(publico());
  }
  function publico() { return { ...estado, configurada: simular || !!host(), executor: ligado(), hostAlias: host(), execucoes: execucoes() }; }

  function intervalo() { return Date.now() - vistoEm < VISTO_MS || estado.instancias.some((i) => i.estado === 'active') ? 15000 : 60000; }
  function iniciar() {
    if (relogio) return;
    const tique = async () => {
      try {
        if (!simular && !host()) { estado = { ...estado, conectado: null, configurada: false }; return; }
        // conexão sob demanda: sem a aba aberta, só lê se a conexão já estiver aberta por quem
        // está usando a VM; ler com ela fechada abriria (e manteria viva) uma conexão que ninguém pediu
        const vista = Date.now() - vistoEm < VISTO_MS;
        const aberta = simular || vista || (await rodar('ssh', ['-O', 'check', host()], 5000)).rc === 0;
        if (!aberta) estado = { ...estado, conectado: false, ocioso: true, erro: 'conexão fechada por falta de uso; abre quando algo rodar na VM ou com esta aba aberta' };
        else if (!lendo) { lendo = lerAgora().finally(() => { lendo = null; }); await lendo; }
      } catch { /* fica o último estado */ } finally {
        relogio = setTimeout(tique, intervalo()); relogio.unref();
      }
    };
    relogio = setTimeout(tique, 2000); relogio.unref();
  }

  /** Ações da aba: só nas instâncias orq-* que a última leitura conhece. */
  async function acao(qual, nome) {
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(String(nome || ''))) throw Object.assign(new Error('instância inválida'), { codigo: 400 });
    if (!estado.instancias.some((i) => i.nome === nome)) throw Object.assign(new Error(`a instância ${nome} não está na VM (atualize a aba)`), { codigo: 404 });
    if (simular) return { ok: true, texto: `(simulação) ${qual} ${nome}` };
    const r = await rodar('bash', [path.join(RAIZ, 'scripts', 'vm.sh'), qual, nome, ...(qual === 'log' ? ['-n', '200'] : [])], 30000);
    if (r.rc !== 0) throw Object.assign(new Error((r.erro || r.saida).trim().slice(0, 300) || `vm.sh ${qual} falhou`), { codigo: 502 });
    if (qual !== 'log') setTimeout(() => ler({ forcar: true }).catch(() => {}), 1500);
    return { ok: true, texto: r.saida.slice(-60000) };
  }

  return { iniciar, ler, acao, resumo: () => ({ conectado: estado.conectado, alerta: estado.alerta, configurada: simular || !!host() }) };
}

module.exports = { criarVm, SCRIPT };
