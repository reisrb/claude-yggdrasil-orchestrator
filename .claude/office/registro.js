// registro.js — os dois popups do 📝 Registrar, na Conversa e nos Chats.
//   1. Pedido: o que o botão faz (a anotação de orquestrador.json → registro) e se a pessoa concorda.
//   2. Rascunho: o que a cópia da sessão vai gravar, formatado e com rolagem: Aprovar, Ajustar, Descartar ou Decidir depois.
// A cópia roda em paralelo no servidor (nada para); o rascunho abre sozinho quando fica pronto na conversa que está na tela.
// 📝 Registrar geral (botão ao lado de "+ Nova missão"): os mesmos popups, com o contexto fictício "_geral": uma sessão
// nova junta num rascunho só o que aconteceu em todas as conversas desde o último registro de cada uma.
import { dialogo, confirmar } from './dialogo.js';
import { md } from './markdown.js';

export function criarRegistro({ api, toast, esc, rotulo, depois }) {
  let cfg = { configurado: false, resumo: '', onde: [] };
  const abertos = new Set(); // contextos com o popup do rascunho na tela
  const vistos = new Map(); // contexto -> versão do rascunho já mostrada (não reabre sozinho)
  const avisados = new Map(); // contexto -> versão já avisada por toast (estava em outra tela)
  const quando = (ts) => new Date(ts).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  const fim = () => { if (depois) depois(); };
  const GERAL = '_geral';
  const nome = (c) => (c.geral ? 'todas as conversas' : rotulo(c));
  let geralEstado = { atual: null, ultimo: null, erro: null }; // último registroGeral do /state
  const geralC = () => ({ id: GERAL, geral: true, registro: geralEstado.atual });
  let geralVisto = false; // primeira leitura do /state nesta tela

  /** Popup 1: o que vai acontecer e onde grava; com o ok, a cópia começa a preparar o rascunho. */
  async function pedir(c) {
    const r = c.registro;
    if (r && r.fase === 'pronto') return verRascunho(c, true);
    if (r) return emAndamento(c);
    const desde = c.ultimoRegistro ? `desde o último registro (${quando(c.ultimoRegistro.ts)})` : 'desde o início desta conversa';
    const html = `<p class="dlg-lead">${esc(cfg.resumo)}</p>
      <h4>Onde grava</h4><ul>${cfg.onde.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>
      <h4>Como funciona</h4><ol>
        <li>Uma <b>cópia desta sessão</b> prepara o rascunho do que foi feito ${esc(desde)}, <b>em paralelo</b>: o que está rodando não para e não recebe nada.</li>
        <li>O rascunho abre aqui, formatado, para você ler e <b>aprovar</b>, pedir <b>ajuste</b> ou <b>descartar</b>.</li>
        <li>Só com a sua aprovação a cópia grava. Até lá, nada sai daqui.</li>
      </ol>
      ${cfg.configurado ? '' : '<p class="dlg-nota">Para gravar em outro lugar (por exemplo, numa skill sua de tarefas), configure <code>registro</code> no <code>orquestrador.json</code>: veja o README.</p>'}`;
    const v = await dialogo({
      titulo: `📝 Registrar · ${rotulo(c)}`, icone: '📝', html,
      botoes: [{ rotulo: 'Cancelar', valor: 'nao' }, { rotulo: 'Preparar o rascunho', valor: 'sim', classe: 'primario' }],
    });
    if (v !== 'sim') return;
    try {
      const resp = await api('/registrar', { contextoId: c.id });
      toast(resp.jaExistia ? '📝 Já há um registro em andamento nesta conversa.' : '📝 Preparando o rascunho numa cópia desta sessão, em paralelo. Ele abre aqui quando ficar pronto.');
    } catch (e) { toast(e.message, true); } finally { fim(); }
  }

  /** Clique no botão enquanto a cópia prepara ou grava: mostra a fase e deixa descartar o preparo. */
  async function emAndamento(c) {
    if (c.registro.fase === 'gravando') return toast(c.geral ? '📝 Gravando o registro geral aprovado: o resultado abre aqui quando terminar.' : '📝 Gravando o registro aprovado: a cópia mostra na conversa o que gravou.');
    const v = await dialogo({
      titulo: `📝 Registrar · ${nome(c)}`, icone: '📝',
      html: c.geral
        ? `<p class="dlg-lead">Uma sessão está juntando o que foi feito em ${c.registro.n} conversa(s) num rascunho só, em paralelo. Ele abre aqui quando ficar pronto.</p>`
        : '<p class="dlg-lead">Uma cópia desta sessão está preparando o rascunho, em paralelo. Ele abre aqui quando ficar pronto.</p>',
      botoes: [{ rotulo: 'Descartar o registro', valor: 'descartar', classe: 'perigo' }, { rotulo: 'Continuar esperando', valor: 'ok', classe: 'primario' }],
    });
    if (v === 'descartar') await descartar(c);
  }

  async function descartar(c) {
    try { await api('/registro-descartar', { contextoId: c.id }); if (c.geral) geralEstado = { ...geralEstado, atual: null }; toast('📝 Registro descartado: nada foi gravado.'); } catch (e) { toast(e.message, true); } finally { fim(); }
  }

  /** Popup 2: o rascunho formatado, com rolagem, e a decisão. */
  async function verRascunho(c, peloBotao = false) {
    const r = c.registro;
    if (!r || r.fase !== 'pronto' || abertos.has(c.id)) return;
    abertos.add(c.id);
    vistos.set(c.id, r.versao);
    try {
      const v = await dialogo({
        titulo: `📝 Rascunho do registro · ${nome(c)}`, icone: '📝', largo: true,
        html: `<p class="dlg-lead">É isto que ${c.geral ? `vai ser gravado, num registro só, de ${r.n} conversa(s)` : 'a cópia vai gravar'}${r.versao > 1 ? ` (versão ${r.versao}, com o seu ajuste)` : ''}. Leia e decida: nada foi gravado ainda.</p>
          ${r.erro ? `<p class="dlg-nota">⚠ ${esc(r.erro)}</p>` : ''}
          <div class="dlg-rolagem md" tabindex="0">${md(r.rascunho || '')}</div>`,
        botoes: [
          { rotulo: 'Descartar', valor: 'descartar', classe: 'perigo' },
          { rotulo: 'Decidir depois', valor: 'depois' },
          { rotulo: 'Ajustar…', valor: 'ajustar' },
          { rotulo: 'Aprovar e gravar', valor: 'aprovar', classe: 'primario' },
        ],
      });
      if (v === 'aprovar') {
        await api('/registro-aprovar', { contextoId: c.id, versao: r.versao });
        toast(c.geral ? '📝 Aprovado: gravando o registro geral, em paralelo. O resultado abre aqui quando terminar.' : '📝 Aprovado: a cópia está gravando, em paralelo. O que ela gravou aparece na conversa.');
      } else if (v === 'ajustar') {
        const a = await dialogo({
          titulo: 'O que ajustar no rascunho?', icone: '✎',
          html: '<p class="dlg-lead">A cópia refaz o rascunho com o seu pedido e mostra de novo antes de gravar.</p>',
          campo: { rotulo: 'Seu ajuste', placeholder: 'ex.: tire a parte da autoavaliação; cite o MR !123; junte as duas decisões numa linha' },
          botoes: [{ rotulo: 'Voltar ao rascunho', valor: 'voltar' }, { rotulo: 'Refazer o rascunho', valor: 'refazer', classe: 'primario', precisaTexto: true }],
        });
        if (a && a.valor === 'refazer' && a.texto) {
          await api('/registro-ajustar', { contextoId: c.id, texto: a.texto });
          toast('📝 Refazendo o rascunho com o seu ajuste. Ele abre de novo quando ficar pronto.');
        } else {
          abertos.delete(c.id);
          return verRascunho(c, peloBotao); // voltou sem ajustar: o rascunho reabre
        }
      } else if (v === 'descartar') {
        if (await confirmar({ titulo: 'Descartar o rascunho?', texto: 'Nada é gravado e a cópia da sessão é apagada. Para registrar depois, clique em 📝 Registrar de novo.', ok: 'Descartar', perigo: true })) await descartar(c);
      } else if (!peloBotao) {
        toast(c.geral ? '📝 O rascunho do registro geral fica esperando: abra em 📝 Ver rascunho, ao lado de "+ Nova missão".' : '📝 O rascunho fica esperando: abra em 📝 Ver rascunho quando quiser.');
      }
    } catch (e) { toast(e.message, true); } finally { abertos.delete(c.id); fim(); }
  }

  /** Popup 1 do geral: quais conversas entram e desde quando; com o ok, a sessão prepara o rascunho. */
  async function pedirGeral() {
    const c = geralC(), r = c.registro;
    if (r && r.fase === 'pronto') return verRascunho(c, true);
    if (r) return emAndamento(c);
    let p;
    try { p = await api('/registro-geral/previa'); } catch (e) { return toast(/não encontrado/i.test(e.message) ? 'O servidor do Office precisa reiniciar para o 📝 Registrar geral (bandeja, "Reiniciar o servidor").' : e.message, true); }
    const lista = p.conversas || [];
    const ult = p.ultimo ? `<p class="dlg-nota">Último registro geral: ${esc(quando(p.ultimo.ts))}, "${esc(p.ultimo.resumo)}".</p>` : '';
    const fora = (p.comRegistroProprio || []).length ? `<p class="dlg-nota">Fora deste: ${p.comRegistroProprio.map(esc).join(', ')} (já têm o 📝 da própria conversa em andamento).</p>` : '';
    if (!lista.length) {
      await dialogo({ titulo: '📝 Registrar · todas as conversas', icone: '📝', html: `<p class="dlg-lead">Nada novo para registrar: nenhuma conversa tem mensagem depois do último registro dela.</p>${ult}${fora}`, botoes: [{ rotulo: 'Ok', valor: 'ok', classe: 'primario' }] });
      return;
    }
    const itens = lista.map((x) => `<li><b>${esc(x.titulo)}</b> <small>(${esc(x.tipo)})</small>: ${x.mensagens} mensagem(ns), ${x.suas} sua(s), ${x.nunca ? `desde o início (${esc(quando(x.desde))})` : `desde ${esc(quando(x.desde))}`}</li>`).join('');
    const html = `<p class="dlg-lead">Um registro só, em vez de conversa por conversa. ${esc(cfg.resumo)}</p>
      <h4>Entram ${lista.length} conversa(s)</h4><ul>${itens}</ul>${fora}
      <h4>Onde grava</h4><ul>${cfg.onde.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>
      <h4>Como funciona</h4><ol>
        <li>Uma <b>sessão nova</b> lê o que aconteceu em cada conversa desde o último registro dela e monta <b>um rascunho só</b>, em paralelo: nada que está rodando para.</li>
        <li>O rascunho abre aqui para você <b>aprovar</b>, pedir <b>ajuste</b> ou <b>descartar</b>. Até lá, nada sai daqui.</li>
        <li>Gravado, cada conversa incluída fica marcada como registrada: o 📝 dela passa a contar dali.</li>
      </ol>${ult}`;
    const v = await dialogo({ titulo: '📝 Registrar · todas as conversas', icone: '📝', largo: true, html,
      botoes: [{ rotulo: 'Cancelar', valor: 'nao' }, { rotulo: 'Preparar o rascunho', valor: 'sim', classe: 'primario' }] });
    if (v !== 'sim') return;
    try {
      const resp = await api('/registrar', { contextoId: GERAL });
      toast(resp.jaExistia ? '📝 Já há um registro geral em andamento.' : `📝 Juntando ${resp.n} conversa(s) num rascunho só, em paralelo. Ele abre aqui quando ficar pronto.`);
    } catch (e) { toast(e.message, true); } finally { fim(); }
  }

  return {
    pedirGeral,
    /** Rótulo e dica do botão 📝 do topo conforme a fase do registro geral. */
    botaoGeral() {
      const r = geralEstado.atual;
      if (!r) return { texto: '📝 Registrar', classe: '', dica: 'Um registro só, de todas as conversas, desde o último registro de cada uma' };
      if (r.fase === 'pronto') return { texto: '📝 Ver rascunho', classe: 'registro-pronto', dica: 'O rascunho do registro geral está pronto: leia e aprove' };
      return { texto: r.fase === 'gravando' ? '📝 Gravando…' : '📝 Preparando…', classe: 'registro-andando', dica: r.fase === 'gravando' ? 'Gravando o registro geral aprovado' : `Juntando ${r.n} conversa(s) num rascunho só` };
    },
    /** Estado novo do registro geral: o rascunho pronto abre sozinho (uma vez por versão); o resultado gravado também. */
    observarGeral(rg) {
      geralEstado = rg || { atual: null, ultimo: null, erro: null };
      const r = geralEstado.atual, u = geralEstado.ultimo, e = geralEstado.erro;
      if (!geralVisto) { geralVisto = true; avisados.set(GERAL, u ? u.ts : null); avisados.set(`${GERAL}:erro`, e ? e.ts : null); } // ao abrir a tela, o que já passou não reaparece
      if (r && r.fase === 'pronto' && vistos.get(GERAL) !== r.versao) verRascunho(geralC());
      if (!r) vistos.delete(GERAL);
      if (r && r.erro && avisados.get(`${GERAL}:rascunho`) !== r.erro) { avisados.set(`${GERAL}:rascunho`, r.erro); toast(`📝 ${r.erro}`, true); }
      if (u && avisados.get(GERAL) !== u.ts) {
        avisados.set(GERAL, u.ts);
        dialogo({ titulo: '📝 Registro geral gravado', icone: '📝', largo: true,
          html: `<p class="dlg-lead">${esc(u.resumo)} · ${u.n} conversa(s) marcadas como registradas${u.custoUsd ? ` · US$ ${u.custoUsd.toFixed(2)}` : ''}.</p><div class="dlg-rolagem md" tabindex="0">${md(u.texto || '')}</div>`,
          botoes: [{ rotulo: 'Ok', valor: 'ok', classe: 'primario' }] });
      }
      if (e && avisados.get(`${GERAL}:erro`) !== e.ts) { avisados.set(`${GERAL}:erro`, e.ts); toast(`📝 ${e.texto}`, true); }
    },
    configurar(novo) { if (novo) cfg = { configurado: !!novo.configurado, resumo: novo.resumo || '', onde: novo.onde || [] }; },
    pedir,
    /** Rótulo e dica do botão 📝 conforme a fase do registro do contexto. */
    botao(c) {
      const r = c && c.registro;
      if (!r) return { texto: '📝 Registrar', classe: '' };
      if (r.fase === 'pronto') return { texto: '📝 Ver rascunho', classe: 'registro-pronto', dica: 'O rascunho do registro está pronto: leia e aprove' };
      return { texto: r.fase === 'gravando' ? '📝 Gravando…' : '📝 Preparando…', classe: 'registro-andando', dica: r.fase === 'gravando' ? 'A cópia está gravando o registro aprovado' : 'Uma cópia desta sessão prepara o rascunho, em paralelo' };
    },
    /** Rascunho novo: abre sozinho na conversa que está na tela (uma vez por versão); das outras, avisa uma vez. */
    observar(contextos, naTela) {
      for (const c of contextos || []) {
        const r = c.registro;
        if (!r || r.fase !== 'pronto') { if (!r) { vistos.delete(c.id); avisados.delete(c.id); } continue; }
        if (vistos.get(c.id) === r.versao) continue;
        if (c.id === naTela) { verRascunho(c); continue; }
        if (avisados.get(c.id) !== r.versao) { avisados.set(c.id, r.versao); toast(`📝 O rascunho do registro de ${rotulo(c)} está pronto: abra a conversa para aprovar.`); }
      }
    },
  };
}
