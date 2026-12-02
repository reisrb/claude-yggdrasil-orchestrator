// vmtela.js — aba VM: a VM como executor do orquestrador (scripts/vm.sh). Mostra CPU, memória, disco e carga com
// a última hora, as instâncias orq-* (log, reiniciar, parar), os processos e as últimas execuções do executor.
// Os dados vêm do servidor (/vm), que lê a VM pelo SSH; nada é exposto em porta nova.
import { dialogo, confirmar } from './dialogo.js';

const OLHAR_MS = 15000;
const ALERTA = 85;
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
const cor = (p) => (p == null ? 'var(--cinza)' : p >= ALERTA ? 'var(--vermelho)' : p >= 60 ? 'var(--amarelo)' : 'var(--verde)');
function duracao(s) {
  if (!s && s !== 0) return '—';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}min` : `${m}min`;
}
/** "Mon 2026-12-01 13:53:48 -03" (systemd) ou data do JS → "01/12 13:53". */
function quando(s) {
  if (!s) return '—';
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/);
  if (m) return `${m[3]}/${m[2]} ${m[4]}`;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? String(s).slice(0, 16) : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
const hora = (ts) => { try { return new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch { return ''; } };

/** Gráfico pequeno (SVG) da última hora: valores de 0 a 100. */
function grafico(pontos, campo) {
  const NS = 'http://www.w3.org/2000/svg', L = 160, A = 36;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${L} ${A}`); svg.setAttribute('class', 'vm-graf'); svg.setAttribute('preserveAspectRatio', 'none');
  const vals = pontos.map((p) => p[campo]).filter((v) => v != null);
  if (vals.length < 2) return svg;
  const passo = L / (vals.length - 1);
  const pts = vals.map((v, i) => `${(i * passo).toFixed(1)},${(A - 2 - (Math.min(100, v) / 100) * (A - 4)).toFixed(1)}`).join(' ');
  const area = document.createElementNS(NS, 'polygon');
  area.setAttribute('points', `0,${A} ${pts} ${L},${A}`); area.setAttribute('class', 'vm-graf-area');
  const linha = document.createElementNS(NS, 'polyline');
  linha.setAttribute('points', pts); linha.setAttribute('class', 'vm-graf-linha'); linha.style.stroke = cor(vals[vals.length - 1]);
  svg.append(area, linha);
  return svg;
}

export function criarVm(raiz, { api, toast, esc }) {
  raiz.innerHTML = `
    <div class="mc-barra">
      <div class="mc-cab"><h2 class="mc-titulo">VM</h2><small class="mc-meta vm-meta">Lendo a VM…</small></div>
      <div class="mc-ferr"><button class="btn vm-atualizar" type="button" title="Lê a VM agora (ela também se atualiza sozinha)">Atualizar</button></div>
    </div>
    <div class="mc-corpo vm-corpo">
      <div class="mc-aviso" hidden></div>
      <div class="vm-cartoes"></div>
      <div class="mc-sec vm-sec"><div class="mc-rot">Instâncias na VM</div><div class="vm-inst"></div></div>
      <div class="vm-duas">
        <div class="mc-sec vm-sec"><div class="mc-rot">Últimas execuções do executor</div><ul class="vm-exec"></ul></div>
        <div class="mc-sec vm-sec"><div class="mc-rot">Processos (mais memória)</div><div class="vm-procs"></div></div>
      </div>
      <small class="mc-fonte vm-fonte"></small>
    </div>`;
  const $ = (s) => raiz.querySelector(s);
  let visivel = false, relogio = null, dados = null;

  function aviso(txt, ruim) { const a = $('.mc-aviso'); a.hidden = !txt; a.textContent = txt || ''; a.classList.toggle('ruim', !!ruim); }

  function cartao(rot, valor, detalhe, pct, campo) {
    const c = el('div', `vm-cartao${pct != null && pct >= ALERTA ? ' alerta' : ''}`);
    c.append(el('div', 'vm-rot', rot), el('div', 'vm-valor', valor), el('div', 'vm-det', detalhe));
    const b = el('div', 'vm-barra'), f = el('span'); f.style.width = `${Math.min(100, pct || 0)}%`; f.style.background = cor(pct); b.append(f);
    c.append(b);
    if (campo) c.append(grafico((dados && dados.historico) || [], campo));
    return c;
  }

  function desenhar() {
    const d = dados;
    if (!d) return;
    const a = d.atual;
    if (d.configurada === false) {
      $('.vm-meta').textContent = 'nenhuma VM configurada';
      aviso('Para rodar o Maven pesado numa VM: crie um alias com chave no ~/.ssh/config e ponha em orquestrador.json "vm": { "host": "<alias>", "executor": true }. Depois, scripts/vm.sh preparar.', false);
      return;
    }
    $('.vm-meta').textContent = d.conectado
      ? `${a.usuario}@${a.host} · ligada há ${duracao(a.uptimeSeg)} · executor ${d.executor ? 'ligado' : 'desligado'} · lida às ${hora(d.lidoEm)}`
      : d.ocioso ? 'conexão fechada (sem uso)' : `fora do ar${d.lidoEm ? ` · tentativa às ${hora(d.lidoEm)}` : ''}`;
    if (d.conectado === false && d.ocioso) aviso('Conexão com a VM fechada por falta de uso. Ela abre sozinha quando algo for rodar lá (e com esta aba aberta).', false);
    else if (d.conectado === false) aviso(`A VM não respondeu pelo SSH (${d.hostAlias}): ${d.erro || 'sem detalhe'}. O Maven pesado roda aqui até ela voltar.`, true);
    else if (d.alerta) aviso(`Atenção: CPU, memória ou disco da VM acima de ${ALERTA}%.`, true);
    else aviso('');
    const cs = $('.vm-cartoes'); cs.replaceChildren();
    if (a) {
      cs.append(
        cartao('CPU', a.cpu == null ? '…' : `${a.cpu}%`, `${a.ncpu} vCPU`, a.cpu, 'cpu'),
        cartao('Memória', a.mem == null ? '—' : `${a.mem}%`, `${(a.memUsadaMB / 1024).toFixed(1)} de ${(a.memTotalMB / 1024).toFixed(1)} GB`, a.mem, 'mem'),
        cartao('Disco (HOME)', a.disco == null ? '—' : `${a.disco}%`, `${a.discoUsadoGB} de ${a.discoTotalGB} GB · espelhos ${a.espelhoMB} MB`, a.disco, 'disco'),
        cartao('Carga', (a.carga || []).map((x) => x.toFixed(2)).join('  '), '1, 5 e 15 min', a.ncpu ? Math.round(100 * (a.carga[0] || 0) / a.ncpu) : null, null),
      );
    }
    // instâncias
    const inst = $('.vm-inst'); inst.replaceChildren();
    if (!d.instancias || !d.instancias.length) inst.append(el('div', 'mc-vazio', 'Nenhuma instância rodando. O orquestrador sobe com scripts/vm.sh subir <nome> -- <comando>.'));
    else {
      const t = el('table', 'vm-tab');
      t.innerHTML = '<thead><tr><th>Instância</th><th>Estado</th><th>Portas</th><th>Memória</th><th>CPU</th><th>Desde</th><th></th></tr></thead>';
      const tb = el('tbody');
      for (const i of d.instancias) {
        const tr = el('tr');
        const ativo = i.estado === 'active';
        tr.append(el('td', 'vm-nome', i.nome), el('td', `vm-est ${ativo ? 'ok' : 'off'}`, `${i.estado}${i.sub ? ` · ${i.sub}` : ''}`),
          el('td', null, i.portas.length ? i.portas.join(', ') : '—'), el('td', null, i.memMB == null ? '—' : `${i.memMB} MB`),
          el('td', null, i.cpuSeg == null ? '—' : `${i.cpuSeg} s`), el('td', null, quando(i.desde)));
        const ac = el('td', 'vm-acoes');
        const bt = (rot, fn, cls) => { const b = el('button', `btn mini${cls ? ` ${cls}` : ''}`, rot); b.type = 'button'; b.onclick = fn; return b; };
        ac.append(bt('log', () => verLog(i.nome)), bt('reiniciar', () => agir('vmReiniciar', i.nome, 'Reiniciar')), bt('parar', () => agir('vmParar', i.nome, 'Parar', true), 'perigo'));
        tr.append(ac); tb.append(tr);
      }
      t.append(tb); inst.append(t);
    }
    // execuções do executor
    const ex = $('.vm-exec'); ex.replaceChildren();
    if (!(d.execucoes || []).length) ex.append(el('li', 'mc-vazio', 'Nenhuma ainda. O Maven pesado das missões (compile, test, package, verify) passa por aqui.'));
    for (const e of d.execucoes || []) {
      const li = el('li', /falhou|local/.test(e.texto) ? 'vm-ex-falha' : 'vm-ex-ok');
      li.append(el('span', 'vm-ts', e.ts.slice(5, 16)), el('span', null, e.texto));
      ex.append(li);
    }
    // processos
    const pr = $('.vm-procs'); pr.replaceChildren();
    const t2 = el('table', 'vm-tab');
    t2.innerHTML = '<thead><tr><th>PID</th><th>Comando</th><th>Mem.</th><th>CPU</th><th>Tempo</th></tr></thead>';
    const tb2 = el('tbody');
    for (const p of (d.processos || []).filter((x) => x.comando !== 'ps')) {
      const tr = el('tr');
      tr.append(el('td', null, p.pid), el('td', 'vm-nome', p.comando), el('td', null, `${p.memMB} MB`), el('td', null, `${p.cpu}%`), el('td', null, duracao(p.segundos)));
      tb2.append(tr);
    }
    t2.append(tb2); pr.append(t2);
    $('.vm-fonte').textContent = `Lida pelo SSH${d.hostAlias ? ` (${d.hostAlias})` : ''}, só leitura · a cada 15 s com esta aba aberta · executor: orquestrador.json → vm.executor (true liga, false desliga)`;
  }

  async function verLog(nome) {
    try {
      const r = await api('/vmLog', { nome });
      await dialogo({ titulo: `Log · ${nome}`, icone: '🖥', largo: true, html: `<pre class="vm-log">${esc(r.texto || '(vazio)')}</pre>`, botoes: [{ rotulo: 'Fechar', valor: 'ok', classe: 'primario' }] });
    } catch (e) { toast(e.message, true); }
  }
  async function agir(rota, nome, verbo, perigo) {
    if (!(await confirmar({ titulo: `${verbo} ${nome}?`, texto: `${verbo} a instância ${nome} na VM.`, ok: verbo, perigo }))) return;
    try { await api(`/${rota}`, { nome }); toast(`${verbo}: ${nome}`); carregar(true); } catch (e) { toast(e.message, true); }
  }

  async function carregar(forcar) {
    const bt = $('.vm-atualizar');
    if (forcar) { bt.disabled = true; bt.textContent = 'Lendo…'; }
    try {
      const r = await fetch(`/vm${forcar ? '?forcar=1' : ''}`, { cache: 'no-store' });
      if (r.status === 404) throw new Error('O servidor do Office ainda não tem a aba VM: ele precisa reiniciar (bandeja, "Reiniciar o servidor").');
      dados = await r.json();
      desenhar();
    } catch (e) { aviso(e.message, true); } finally { bt.disabled = false; bt.textContent = 'Atualizar'; }
  }
  function olhar() {
    clearTimeout(relogio);
    if (!visivel) return;
    relogio = setTimeout(async () => { if (!document.hidden) await carregar(false); olhar(); }, OLHAR_MS);
  }
  $('.vm-atualizar').onclick = () => carregar(true);
  document.addEventListener('visibilitychange', () => { if (visivel && !document.hidden) carregar(false); });

  return {
    mostrar() { visivel = true; carregar(!dados); olhar(); },
    esconder() { visivel = false; clearTimeout(relogio); },
  };
}
