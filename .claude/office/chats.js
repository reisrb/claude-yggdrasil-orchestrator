// chats.js — Chats livres com o orquestrador: uma aba por conversa, renomear, salvar e fechar,
// reabrir os salvos, excluir e exportar em Markdown. Cada chat é um contexto do fluxo virtual
// "chat" (sem fluxo nem repositório): a mesma sessão do Claude é retomada a cada mensagem.

import { confirmar } from './dialogo.js';
import { criarTerminal } from './terminal.js';
import { md } from './markdown.js';
import { ligarImagens } from './imagens.js';

const CHAT = 'chat';

export function criarChats(raiz, { api, toast, esc, hora, ha, guardado, refrescar, registro }) {
  raiz.innerHTML = `
    <div class="ch-barra">
      <div class="ch-abas" role="tablist" aria-label="Chats abertos"></div>
      <button type="button" class="btn mini ch-bt-salvos" data-ch="salvos" title="Chats salvos">🗂 Salvos <span class="ch-n"></span></button>
    </div>
    <div class="ch-area">
      <section class="ch-conversa">
        <header class="ch-topo">
          <div class="ch-titulo"></div>
          <div class="ch-acoes">
            <button type="button" class="btn mini" data-ch="renomear" title="Renomear (ou dois cliques na aba)">✎ Renomear</button>
            <button type="button" class="btn mini" data-ch="exportar" title="Baixar a conversa em Markdown">⇩ Exportar .md</button>
            <button type="button" class="btn mini" data-ch="terminal" title="Alterna entre a conversa e o terminal deste chat (ferramentas, comandos e saídas)">Terminal</button>
            <button type="button" class="btn mini" data-ch="salvar" title="Fecha a aba e guarda em Salvos">Salvar e fechar</button>
            <button type="button" class="btn mini perigo" data-ch="excluir" title="Tira o chat da lista">Excluir</button>
          </div>
        </header>
        <div class="ch-msgs" aria-live="polite"></div>
        <button type="button" class="ir-fim" data-ir-fim hidden title="Ir para a última mensagem">↓</button>
        <div class="ch-term" hidden></div>
        <form class="ch-composer">
          <div class="caixa-texto"><div class="foco" hidden aria-live="polite"></div>
            <textarea rows="3" maxlength="8000" placeholder="Escreva…"></textarea></div>
          <div class="ch-pe"><span class="sel-modelo" data-modelo-box hidden title="Modelo e esforço deste chat: num chat novo, valem desde a primeira mensagem; num em andamento, a partir da próxima resposta"><select data-modelo-sel aria-label="Modelo deste chat"></select><select data-esforco-sel aria-label="Esforço deste chat"></select></span><small class="ch-dica">Enter envia · Shift+Enter quebra linha</small>
            <span class="composer-botoes">
              <button class="btn" type="button" data-imagem title="Anexar imagem (ou cole com Ctrl+V, ou arraste para a caixa de texto)">🖼</button>
              <button class="btn" type="button" data-registrar hidden title="Registra o que foi feito nesta conversa desde o último registro (no destino do time)">📝 Registrar</button>
              <button class="btn" type="button" data-corrigir hidden aria-pressed="false" title="Marca o foco em Corrigir: o próximo Enviar interrompe a resposta atual e manda o seu texto no lugar (sem texto, só interrompe). Clique de novo, ou Esc, para voltar. Atalho: Ctrl+Enter manda direto como correção.">✋ Corrigir</button>
              <button class="btn" type="button" data-paralelo hidden aria-pressed="false" title="Marca o foco numa cópia: o que você enviar vai para ela, que responde agora sem interromper a resposta em andamento. As decisões ela encaminha. Clique de novo, ou Esc, para voltar.">💬 Paralelo</button>
              <button class="btn primario" type="submit">Enviar</button>
            </span></div>
        </form>
      </section>
      <aside class="ch-salvos" hidden>
        <h3>Chats salvos</h3>
        <ul></ul>
      </aside>
    </div>`;

  const abas = raiz.querySelector('.ch-abas');
  const msgsBox = raiz.querySelector('.ch-msgs');
  const tituloBox = raiz.querySelector('.ch-titulo');
  const acoes = raiz.querySelector('.ch-acoes');
  const form = raiz.querySelector('.ch-composer');
  const area = form.querySelector('textarea');
  const enviarBt = form.querySelector('button[type=submit]');
  ligarImagens(area, { api, toast, botao: form.querySelector('[data-imagem]') });
  const corrigirBt = form.querySelector('[data-corrigir]');
  const registrarBt = form.querySelector('[data-registrar]');
  const paraleloBt = form.querySelector('[data-paralelo]');
  const focoBox = form.querySelector('.foco');
  let foco = 'lider'; // para quem vai o Enviar com a resposta em andamento: 'lider', 'paralelo' ou 'corrigir'
  let focoId = null;
  const salvosBox = raiz.querySelector('.ch-salvos');
  const termBox = raiz.querySelector('.ch-term');
  const term = criarTerminal(termBox, {});
  let modoTerm = guardado.ler('orq.chat.terminal', false); // mostra o terminal no lugar da conversa
  let iniciado = false;

  let dados = null;
  let ativo = guardado.ler('orq.chat.ativo', null); // id do chat na tela, ou 'novo'
  let assinatura = '';
  let assinaturaAbas = '';
  let enviando = false;
  let editando = false;
  const rascunhos = new Map(); // texto não enviado por aba
  const recemCriados = new Set(); // chats criados que o /state ainda não trouxe (não podem sumir da tela)

  const nomeOrq = () => (dados && dados.config && dados.config.nome) || 'orquestrador';
  const chats = () => (dados ? dados.state.contextos.filter((c) => c.fluxoId === CHAT) : []);
  const abertos = () => chats().filter((c) => !['PARADO', 'CONCLUIDO'].includes(c.status)).sort((a, b) => a.criadoEm.localeCompare(b.criadoEm));
  const salvos = () => chats().filter((c) => ['PARADO', 'CONCLUIDO'].includes(c.status)).sort((a, b) => b.atualizadoEm.localeCompare(a.atualizadoEm));
  const doId = (id) => chats().find((c) => c.id === id) || null;
  const existe = (id) => !!doId(id) || recemCriados.has(id);
  const nomeDe = (c) => c.titulo || c.repo.replace(/^chat-/, '').replace(/-\d{6}$/, '').replace(/-/g, ' ') || 'chat';

  /** Conversa × terminal do chat ativo: o terminal lê o transcript real da sessão. */
  function aplicarModo() {
    const id = ativo && ativo !== 'novo' && existe(ativo) ? ativo : null;
    const mostrar = modoTerm && !!id;
    msgsBox.hidden = mostrar;
    termBox.hidden = !mostrar;
    const bt = acoes.querySelector('[data-ch="terminal"]');
    bt.textContent = modoTerm ? '💬 Conversa' : '⌨ Terminal';
    bt.classList.toggle('ativo', modoTerm);
    if (mostrar) { term.conectar(id); term.irParaOFim(); } else term.desconectar(); // sempre na última atualização
    if (!mostrar) { msgsBox.scrollTop = msgsBox.scrollHeight; requestAnimationFrame(() => { msgsBox.scrollTop = msgsBox.scrollHeight; }); } // a conversa volta na última mensagem
  }

  /** Mantém o endereço apontando para o chat na tela (sem disparar troca de rota). */
  function marcarEndereco() {
    const alvo = ativo && ativo !== 'novo' ? `#/chats?id=${encodeURIComponent(ativo)}` : '#/chats';
    if (location.hash.startsWith('#/chats') && location.hash !== alvo) history.replaceState(null, '', alvo);
  }

  function definirAtivo(id) {
    if (ativo && ativo !== id) rascunhos.set(ativo, area.value);
    ativo = id;
    guardado.gravar('orq.chat.ativo', id);
    marcarEndereco();
    aplicarModo();
    area.value = rascunhos.get(id) || '';
    assinatura = ''; assinaturaAbas = '';
    desenhar();
    carregarMensagens();
    setTimeout(() => area.focus(), 0);
  }

  /* -------------------------------------------------------------- desenho */
  function ponto(c) {
    if (c.status === 'TRABALHANDO') return `<span class="ch-dot pensando" title="${esc(nomeOrq())} está respondendo"></span>`;
    if (c.status === 'ERRO') return '<span class="ch-dot erro" title="erro no turno"></span>';
    if (c.status === 'PAUSADO_LIMITE') return '<span class="ch-dot pausa" title="pausado pelo limite de uso"></span>';
    if (c.status === 'PAUSADO') return '<span class="ch-dot pausa" title="pausado por você"></span>';
    if (c.status === 'PRECISA_DE_VOCE' && !(c.pergunta && c.pergunta.silencioso) && c.id !== ativo) return '<span class="ch-dot vez" title="respondeu"></span>';
    return '';
  }

  function desenharAbas() {
    const lista = abertos();
    const extra = ativo && ativo !== 'novo' && !lista.some((c) => c.id === ativo) ? doId(ativo) : null; // salvo em leitura
    const criando = ativo && recemCriados.has(ativo) && !doId(ativo);
    const assin = JSON.stringify([ativo, lista.map((c) => [c.id, c.status, c.titulo, c.pergunta && c.pergunta.id]), extra && extra.id, criando]);
    if (assin === assinaturaAbas) return;
    assinaturaAbas = assin;
    abas.innerHTML = [
      ...lista.map((c) => `<button type="button" role="tab" class="ch-aba${c.id === ativo ? ' sel' : ''}" data-id="${esc(c.id)}" aria-selected="${c.id === ativo}" title="${esc(nomeDe(c))} · dois cliques para renomear">
        ${ponto(c)}<span class="ch-nome">${esc(nomeDe(c))}</span><span class="ch-x" data-fechar="${esc(c.id)}" title="Salvar e fechar">×</span></button>`),
      extra ? `<button type="button" role="tab" class="ch-aba sel salvo" data-id="${esc(extra.id)}" title="Chat salvo: escrever reabre"><span class="ch-nome">🗂 ${esc(nomeDe(extra))}</span></button>` : '',
      criando ? '<button type="button" role="tab" class="ch-aba sel"><span class="ch-dot pensando"></span><span class="ch-nome">abrindo…</span></button>' : '',
      !criando && (ativo === 'novo' || (!lista.length && !extra)) ? '<button type="button" role="tab" class="ch-aba sel novo-ch"><span class="ch-nome">Novo chat</span></button>' : '',
      '<button type="button" class="ch-aba mais" data-novo title="Novo chat">＋</button>',
    ].join('');
  }

  function desenharSalvos() {
    const lista = salvos();
    raiz.querySelector('.ch-n').textContent = lista.length ? `(${lista.length})` : '';
    if (salvosBox.hidden) return;
    salvosBox.querySelector('ul').innerHTML = lista.map((c) => `<li class="${c.id === ativo ? 'sel' : ''}" data-ver="${esc(c.id)}">
        <div class="ch-s-nome">${esc(nomeDe(c))}</div>
        <small>${esc(ha(c.atualizadoEm))} · ${c.metricas.turnos} turno(s) · US$ ${c.metricas.custoUsd.toFixed(3)}</small>
        <div class="ch-s-acoes"><button type="button" class="btn mini" data-reabrir="${esc(c.id)}">Reabrir</button>
          <button type="button" class="btn mini perigo" data-excluir="${esc(c.id)}">Excluir</button></div>
      </li>`).join('') || '<li class="vazio">Nenhum chat salvo. O × da aba salva e fecha.</li>';
  }

  function desenharTopo() {
    if (editando) return;
    const c = ativo && ativo !== 'novo' ? doId(ativo) : null;
    acoes.hidden = !c;
    if (!c && ativo && recemCriados.has(ativo)) { tituloBox.innerHTML = `<b>Abrindo o chat…</b> <small>${esc(nomeOrq())} já recebeu sua mensagem</small>`; return; }
    if (!c) { tituloBox.innerHTML = '<b>Novo chat</b> <small>escreva a primeira mensagem; o título sai dela e dá para renomear depois</small>'; return; }
    const estado = { EM_ESPERA: 'em espera', TRABALHANDO: 'respondendo…', PRECISA_DE_VOCE: 'sua vez', PARADO: 'salvo (escrever reabre)', ERRO: 'erro', PAUSADO: 'pausado', PAUSADO_LIMITE: 'pausado (limite)' }[c.status] || c.status;
    tituloBox.innerHTML = `<b class="ch-nome-topo" title="dois cliques para renomear">${esc(nomeDe(c))}</b> <span class="chip st-${c.status}">${esc(estado)}</span>
      <small>${c.metricas.turnos} turno(s) · US$ ${c.metricas.custoUsd.toFixed(3)}${c.motivo && c.status === 'ERRO' ? ` · ${esc(c.motivo)}` : ''}</small>`;
    acoes.querySelector('[data-ch="salvar"]').hidden = c.status === 'PARADO';
  }

  function desenhar() {
    if (!dados) return;
    for (const id of recemCriados) if (doId(id)) recemCriados.delete(id); // o servidor já trouxe
    if (ativo && ativo !== 'novo' && !existe(ativo)) ativo = null; // excluído
    if (!ativo) { const a = abertos(); ativo = a.length ? a[a.length - 1].id : 'novo'; marcarEndereco(); }
    desenharAbas();
    desenharSalvos();
    desenharTopo();
    const c = ativo !== 'novo' ? doId(ativo) : null;
    const ocupado = enviando || (!c && recemCriados.has(ativo)); // respondendo, o Enviar põe na fila (⏱)
    enviarBt.disabled = !!ocupado;
    corrigirBt.hidden = !(c && c.status === 'TRABALHANDO');
    paraleloBt.hidden = corrigirBt.hidden;
    paraleloBt.disabled = enviando;
    registrarBt.hidden = !c;
    if (c) {
      const b = registro.botao(c);
      registrarBt.textContent = b.texto;
      registrarBt.className = `btn ${b.classe}`.trim();
      registrarBt.title = b.dica || 'Registra o que foi feito nesta conversa: uma cópia da sessão prepara o rascunho, em paralelo, e você aprova antes de gravar';
    }
    corrigirBt.disabled = enviando;
    if (focoId !== ativo) { focoId = ativo; foco = 'lider'; } // outro chat: volta para o orquestrador
    else if (foco !== 'lider' && paraleloBt.hidden) { foco = 'lider'; toast(`${nomeOrq()} terminou a resposta: o foco voltou para ele.`); }
    desenharFoco();
    desenharModelo(c);
  }

  /* Modelo e esforço do chat (sem Fable: o servidor nem oferece). No chat novo, a escolha vai junto com a 1ª mensagem. */
  const modeloBox = raiz.querySelector('[data-modelo-box]');
  const modeloSel = raiz.querySelector('[data-modelo-sel]');
  const esforcoSel = raiz.querySelector('[data-esforco-sel]');
  let escolhaNovo = { model: null, effort: null };
  let modeloPendente = null;
  function desenharModelo(c) {
    const m = dados && dados.config && dados.config.modelos;
    modeloBox.hidden = !m || !!(c && (c.noTerminal || c.origem === 'terminal'));
    if (modeloBox.hidden) return;
    const nome = (v, lista) => (lista.find(([x]) => x === v) || [v, v])[1];
    const om = `<option value="">modelo padrão · ${esc(nome(m.padrao.model || 'sonnet', m.lista))}</option>${m.lista.map(([v, r]) => `<option value="${esc(v)}">${esc(r)}</option>`).join('')}`;
    const oe = `<option value="">esforço padrão${m.padrao.effort ? ` · ${esc(nome(m.padrao.effort, m.esforcos))}` : ''}</option>${m.esforcos.map(([v, r]) => `<option value="${esc(v)}">esforço ${esc(r)}</option>`).join('')}`;
    if (modeloBox.dataset.chave !== om + oe) { modeloBox.dataset.chave = om + oe; modeloSel.innerHTML = om; esforcoSel.innerHTML = oe; }
    const p = c && modeloPendente && modeloPendente.ctx === c.id && Date.now() < modeloPendente.ate ? modeloPendente : null;
    const atual = c ? (p || c.modelo || {}) : escolhaNovo;
    if (document.activeElement !== modeloSel) modeloSel.value = atual.model || '';
    if (document.activeElement !== esforcoSel) esforcoSel.value = atual.effort || '';
  }
  async function trocarModelo() {
    const model = modeloSel.value || null, effort = esforcoSel.value || null;
    const c = ativo && ativo !== 'novo' ? doId(ativo) : null;
    if (!c) { escolhaNovo = { model, effort }; return; } // chat novo: vai junto com a primeira mensagem
    modeloPendente = { ctx: c.id, model, effort, ate: Date.now() + 6000 };
    try {
      const r = await api('/modelo', { contextoId: c.id, model, effort });
      toast(`Modelo deste chat: ${r.rotulo}.${r.emTurno ? ' Vale a partir da próxima resposta.' : ''}`);
    } catch (e) { modeloPendente = null; toast(e.message, true); } finally { assinatura = ''; carregarMensagens(); if (refrescar) refrescar(); }
  }
  modeloSel.addEventListener('change', trocarModelo);
  esforcoSel.addEventListener('change', trocarModelo);

  /*
   * Foco do composer: com a resposta em andamento, o Enviar vai para o orquestrador (padrão), para a 💬 cópia
   * ou como ✋ Corrigir. O botão fica marcado e a caixa mostra o foco até desmarcar (clique de novo, ✕ ou Esc).
   */
  function desenharFoco() {
    const c = ativo && ativo !== 'novo' ? doId(ativo) : null;
    const com = !paraleloBt.hidden;
    const f = {
      lider: { para: esc(nomeOrq()), dica: 'recebe no próximo passo, sem parar', enviar: `${nomeOrq()} recebe no próximo passo, sem parar a resposta (fila ⏱)` },
      paralelo: { para: `💬 cópia de ${esc(nomeOrq())}`, dica: 'responde agora', enviar: 'Vai para a cópia, que responde agora; as decisões ela encaminha' },
      corrigir: { para: '✋ Corrigir', dica: 'interrompe a resposta', enviar: 'Interrompe a resposta e manda o texto no lugar (vazio, só interrompe)' },
    }[foco];
    form.dataset.foco = com ? foco : '';
    for (const [bt, id] of [[paraleloBt, 'paralelo'], [corrigirBt, 'corrigir']]) {
      bt.classList.toggle('marcado', com && foco === id);
      bt.setAttribute('aria-pressed', String(com && foco === id));
    }
    enviarBt.title = com ? f.enviar : 'Envia a mensagem';
    area.placeholder = !c ? 'Sobre o que você quer conversar? (a primeira mensagem abre o chat)'
      : com && foco === 'paralelo' ? `Pergunte ou decida com a cópia de ${nomeOrq()}: ela responde agora e encaminha as decisões…`
        : com && foco === 'corrigir' ? `Escreva a correção: ${nomeOrq()} para agora e recebe o seu texto no lugar (vazio, só interrompe)…`
          : c.status === 'TRABALHANDO' ? `${nomeOrq()} está respondendo… a mensagem chega no próximo passo, sem parar`
            : c.status === 'PARADO' ? 'Chat salvo: escrever aqui reabre a conversa'
              : `Escreva para ${nomeOrq()}…`;
    raiz.querySelector('.ch-dica').textContent = !com ? `Enter envia · Shift+Enter quebra linha · ${nomeOrq()} responde aqui, com as skills e as regras do projeto`
      : foco === 'lider' ? 'Enter envia · Ctrl+Enter ✋ corrige · Alt+Enter 💬 em paralelo' : 'Enter envia · Ctrl+Enter ✋ corrige · Esc volta';
    const chave = com ? `${foco}|${nomeOrq()}` : '';
    focoBox.hidden = !com;
    if (focoBox.dataset.chave === chave) return;
    focoBox.dataset.chave = chave;
    focoBox.innerHTML = com ? `<span>Para: <b>${f.para}</b> · ${f.dica}</span>${foco === 'lider' ? ''
      : `<button type="button" class="foco-x" data-foco-voltar title="Volta a falar com ${esc(nomeOrq())} (Esc)">✕ voltar</button>`}` : '';
  }
  function definirFoco(novo) {
    foco = novo; focoId = ativo;
    desenharFoco();
    area.focus();
  }

  async function carregarMensagens() {
    const id = ativo && ativo !== 'novo' ? ativo : null;
    const c = id ? doId(id) : null;
    if (!c && !(id && recemCriados.has(id))) {
      msgsBox.innerHTML = `<div class="ch-vazio"><p><b>Chat livre com ${esc(nomeOrq())}.</b></p><p>Pergunte sobre o projeto, as skills do time ou peça uma análise. Ele roda na pasta do orquestrador, com as mesmas regras e guardas: push, MR e merge continuam com você.</p></div>`;
      assinatura = 'novo';
      return;
    }
    let msgs = [];
    try { msgs = (await api(`/contextos/${encodeURIComponent(id)}/conversa`)).mensagens || []; } catch { return; }
    if (id !== ativo) return; // trocou de aba enquanto carregava
    const status = c ? c.status : 'TRABALHANDO';
    const fila = (c && c.fila) || []; // mensagens esperando o orquestrador terminar a resposta
    const assin = `${id}|${msgs.length}|${status}|${fila.map((f) => f.id).join(',')}|${c && c.paralelo ? 'p' : ''}`;
    if (assin === assinatura) return;
    assinatura = assin;
    const outro = msgsBox.dataset.id !== id; // trocou de chat: abre na última mensagem
    msgsBox.dataset.id = id;
    const noFim = outro || msgsBox.scrollHeight - msgsBox.scrollTop - msgsBox.clientHeight < 80; // decide antes de redesenhar
    const topoAntes = msgsBox.scrollTop, qtdAntes = outro ? Infinity : Number(msgsBox.dataset.qtd || 0);
    msgsBox.dataset.qtd = msgs.length;
    msgsBox.innerHTML = msgs.map((m) => {
      const quem = m.quem === 'voce' ? `Você${marca(m)}` : m.quem === 'agente' ? esc(nomeOrq()) : m.quem === 'paralelo' ? (m.registro ? `📝 registro · gravado pela cópia de ${esc(nomeOrq())}` : `💬 cópia de ${esc(nomeOrq())}`) : '';
      return `<div class="ch-msg ${esc(m.quem)}${m.paralelo || m.quem === 'paralelo' ? ' paralelo' : ''}">${quem ? `<div class="ch-quem">${quem} <span>${esc(hora(m.ts))}</span></div>` : ''}<div class="ch-texto">${md(m.texto)}</div></div>`;
    }).join('') + (status === 'TRABALHANDO' ? `<div class="ch-msg agente digitando"><div class="ch-quem">${esc(nomeOrq())}</div><div class="ch-texto"><span class="ch-pontos"><i></i><i></i><i></i></span></div></div>` : '')
      + fila.map((f) => `<div class="ch-msg voce na-fila"><div class="ch-quem">Você${f.deParalelo ? ' · 📨 decisão da conversa paralela' : ''} <span title="Na fila: ${esc(nomeOrq())} recebe no próximo passo, sem parar a resposta (ou quando ela terminar)">⏱ aguardando · ${esc(hora(f.desde))}</span> <button type="button" class="fila-cancelar" data-fila-cancelar="${esc(f.id)}" title="Cancela o envio: ${esc(nomeOrq())} ainda não recebeu (o texto volta para a caixa)">✕</button><button type="button" class="fila-agora" data-fila-enviar title="Interrompe a resposta e manda agora o que está na fila">➤</button></div><div class="ch-texto">${md(f.texto)}</div></div>`).join('')
      + (c && c.paralelo ? `<div class="ch-msg paralelo digitando"><div class="ch-quem">💬 cópia de ${esc(nomeOrq())}${c.paralelo.naFila ? ` (+${c.paralelo.naFila} na fila)` : ''}</div><div class="ch-texto"><span class="ch-pontos"><i></i><i></i><i></i></span></div></div>` : '');
    if (noFim || enviando) msgsBox.scrollTop = msgsBox.scrollHeight;
    else msgsBox.scrollTop = topoAntes; // lendo mais acima: fica onde estava
    atualizarIrFim(!noFim && !enviando && msgs.length > qtdAntes);
  }

  /** ↓ descer até a última mensagem: aparece quando você está lendo mais acima, e avisa se chegou mensagem nova. */
  const irFimBt = raiz.querySelector('[data-ir-fim]');
  function atualizarIrFim(novas = false) {
    const longe = !msgsBox.hidden && msgsBox.scrollHeight - msgsBox.scrollTop - msgsBox.clientHeight > 150;
    if (!longe) irFimBt.classList.remove('novas');
    else if (novas) irFimBt.classList.add('novas');
    irFimBt.hidden = !longe;
    irFimBt.textContent = irFimBt.classList.contains('novas') ? '↓ novas mensagens' : '↓';
  }
  msgsBox.addEventListener('scroll', () => atualizarIrFim(), { passive: true });
  irFimBt.addEventListener('click', () => { msgsBox.scrollTop = msgsBox.scrollHeight; requestAnimationFrame(() => atualizarIrFim()); });

  /** Etiqueta da mensagem do usuário: conversa paralela, entregue sem parar, decisão encaminhada. */
  function marca(m) {
    if (m.registro) return m.quem === 'paralelo' ? '' : ' · 📝 registro em paralelo';
    if (m.paralelo) return ' · 💬 conversa paralela';
    if (m.deParalelo) return ` · 📨 decisão da conversa paralela${m.guardado ? ' (vai no próximo turno)' : ''}`;
    if (m.entregueNoTurno) return ' · 📨 entregue sem parar a resposta';
    return '';
  }

  /* -------------------------------------------------------------- ações */
  /** 💬 Paralelo: uma cópia responde agora, sem interromper a resposta em andamento. */
  async function conversarParalelo() {
    const id = ativo;
    const msg = area.value.trim();
    if (!id || id === 'novo' || !msg || enviando || paraleloBt.hidden) return;
    enviando = true; paraleloBt.disabled = true;
    msgsBox.insertAdjacentHTML('beforeend', `<div class="ch-msg voce paralelo"><div class="ch-quem">Você · 💬 conversa paralela <span>enviando…</span></div><div class="ch-texto">${md(msg)}</div></div>`);
    msgsBox.scrollTop = msgsBox.scrollHeight;
    area.value = '';
    try {
      const r = await api('/paralelo', { contextoId: id, texto: msg });
      rascunhos.delete(id);
      if (r.naFila) toast('A cópia ainda está respondendo a anterior: esta vai logo em seguida.');
    } catch (e) { area.value = msg; toast(e.message, true); } finally {
      enviando = false; assinatura = '';
      desenhar(); carregarMensagens();
      if (refrescar) refrescar();
    }
  }
  paraleloBt.addEventListener('click', () => definirFoco(foco === 'paralelo' ? 'lider' : 'paralelo'));
  focoBox.addEventListener('click', (e) => { if (e.target.closest('[data-foco-voltar]')) definirFoco('lider'); });

  /** Corrigir: interrompe a resposta em andamento e manda o texto como correção (sem texto, só interrompe). */
  async function corrigir() {
    const id = ativo;
    const c = id && id !== 'novo' ? doId(id) : null;
    if (!c || enviando) return;
    const msg = area.value.trim();
    enviando = true; corrigirBt.disabled = true;
    if (msg) {
      msgsBox.insertAdjacentHTML('beforeend', `<div class="ch-msg voce"><div class="ch-quem">Você <span>corrigindo…</span></div><div class="ch-texto">${md(msg)}</div></div>`);
      msgsBox.scrollTop = msgsBox.scrollHeight;
      area.value = '';
    }
    try {
      await api('/corrigir', { contextoId: id, texto: msg || undefined });
      rascunhos.delete(id);
      foco = 'lider'; // a correção já foi: o próximo Enviar volta a ser normal
      toast(msg ? `${nomeOrq()} parou e vai seguir com a sua correção.` : `${nomeOrq()} parou. Escreva a correção e envie.`);
    } catch (e) {
      if (msg) area.value = msg;
      toast(e.message, true);
    } finally {
      enviando = false; assinatura = ''; assinaturaAbas = '';
      desenhar(); carregarMensagens();
      if (refrescar) refrescar();
      if (!msg) area.focus();
    }
  }
  corrigirBt.addEventListener('click', () => definirFoco(foco === 'corrigir' ? 'lider' : 'corrigir'));

  /** 📝 Registrar: popup do que vai acontecer; com o ok, uma cópia da sessão prepara o rascunho em paralelo (registro.js). */
  registrarBt.addEventListener('click', () => {
    const c = ativo && ativo !== 'novo' ? doId(ativo) : null;
    if (c) registro.pedir(c);
  });

  /** ✕ numa mensagem da fila: cancela o envio se ainda não chegou; o texto volta para a caixa. */
  msgsBox.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-fila-cancelar]');
    if (!b || !ativo || ativo === 'novo') return;
    b.disabled = true;
    try {
      const r = await api('/fila-cancelar', { contextoId: ativo, itemId: b.dataset.filaCancelar });
      const devolveu = !r.registro && r.texto && !area.value.trim();
      if (devolveu) { area.value = r.texto; area.focus(); }
      toast(devolveu ? 'Envio cancelado: a mensagem voltou para a caixa de texto.' : `Envio cancelado: ${nomeOrq()} não recebeu.`);
    } catch (err) { b.disabled = false; toast(err.message, true); } finally { assinatura = ''; carregarMensagens(); if (refrescar) refrescar(); }
  });

  /** Seta ➤ numa mensagem da fila: interrompe a resposta e entrega agora o que está na fila. */
  msgsBox.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-fila-enviar]') || !ativo || ativo === 'novo') return;
    try {
      const r = await api('/fila-enviar', { contextoId: ativo });
      toast(r.vazia ? 'A fila já tinha sido entregue.' : `${nomeOrq()} parou e recebe agora o que estava na fila.`);
    } catch (err) { toast(err.message, true); } finally { assinatura = ''; carregarMensagens(); if (refrescar) refrescar(); }
  });

  async function enviar() {
    if (foco === 'paralelo' && !paraleloBt.hidden) return conversarParalelo();
    if (foco === 'corrigir' && !corrigirBt.hidden) return corrigir();
    const msg = area.value.trim();
    if (!msg || enviando) return;
    enviando = true; enviarBt.disabled = true;
    msgsBox.insertAdjacentHTML('beforeend', `<div class="ch-msg voce"><div class="ch-quem">Você <span>enviando…</span></div><div class="ch-texto">${md(msg)}</div></div>`);
    msgsBox.scrollTop = msgsBox.scrollHeight;
    area.value = '';
    try {
      if (!ativo || ativo === 'novo') {
        const r = await api('/chat', { texto: msg, ...escolhaNovo });
        escolhaNovo = { model: null, effort: null };
        rascunhos.delete('novo');
        recemCriados.add(r.contextoId);
        ativo = r.contextoId; guardado.gravar('orq.chat.ativo', ativo);
        marcarEndereco();
        aplicarModo();
      } else {
        const r = await api('/mensagem', { contextoId: ativo, texto: msg });
        if (r.enfileirada) toast(`${nomeOrq()} está respondendo: sua mensagem ficou na fila (⏱) e chega no próximo passo, sem parar. ➤ interrompe e manda agora.`);
      }
      rascunhos.delete(ativo);
    } catch (e) {
      area.value = msg;
      toast(e.message, true);
    } finally {
      enviando = false; assinatura = ''; assinaturaAbas = '';
      desenhar(); carregarMensagens();
      if (refrescar) refrescar(); // pede o estado na hora (o chat novo e o "respondendo…")
    }
  }

  function renomear(id) {
    const c = doId(id);
    if (!c) return;
    editando = true;
    const atual = nomeDe(c);
    tituloBox.innerHTML = `<input class="ch-renomear" type="text" maxlength="60" value="${esc(atual)}" aria-label="Novo título"> <small>Enter salva · Esc cancela</small>`;
    const inp = tituloBox.querySelector('input');
    inp.focus(); inp.select();
    let feito = false;
    const fim = async (salvar) => {
      if (feito) return; feito = true; editando = false;
      const novo = inp.value.trim();
      if (salvar && novo && novo !== atual) {
        try { await api('/chat-renomear', { contextoId: id, titulo: novo }); c.titulo = novo; } catch (e) { toast(e.message, true); }
      }
      assinaturaAbas = ''; desenhar();
    };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fim(true); } if (e.key === 'Escape') fim(false); });
    inp.addEventListener('blur', () => fim(true));
  }

  async function exportar(id) {
    const c = doId(id);
    if (!c) return;
    let msgs = [];
    try { msgs = (await api(`/contextos/${encodeURIComponent(c.id)}/conversa`)).mensagens || []; } catch (e) { toast(e.message, true); return; }
    const linhas = [`# ${nomeDe(c)}`, '', `Chat livre com ${nomeOrq()} · aberto em ${new Date(c.criadoEm).toLocaleString('pt-BR')} · ${c.metricas.turnos} turno(s) · US$ ${c.metricas.custoUsd.toFixed(3)}`, `Sessão: \`claude --resume ${c.sessionId}\``, ''];
    for (const m of msgs) {
      if (m.quem === 'sistema') { linhas.push(`> ${m.texto}`, ''); continue; }
      linhas.push(`**${m.quem === 'voce' ? 'Você' : m.quem === 'paralelo' ? `💬 cópia de ${nomeOrq()}` : nomeOrq()}** · ${new Date(m.ts).toLocaleString('pt-BR')}`, '', m.texto, '');
    }
    const blob = new Blob([linhas.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `chat-${nomeDe(c).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chat'}-${c.criadoEm.slice(0, 10)}.md`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  async function acao(rota, id, depois) {
    try { await api(rota, { contextoId: id }); if (depois) depois(); } catch (e) { toast(e.message, true); }
    guardado.gravar('orq.chat.ativo', ativo); marcarEndereco();
    assinaturaAbas = ''; assinatura = ''; desenhar(); carregarMensagens();
    if (refrescar) refrescar();
  }

  /* -------------------------------------------------------------- eventos */
  form.addEventListener('submit', (e) => { e.preventDefault(); enviar(); });
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && foco !== 'lider' && !paraleloBt.hidden) { e.preventDefault(); definirFoco('lider'); return; }
    if (e.key === 'Enter' && e.altKey && !paraleloBt.hidden) { e.preventDefault(); conversarParalelo(); return; }
    // Enter envia · Shift+Enter quebra a linha · Ctrl+Enter manda como ✋ Corrigir (prioridade: interrompe a resposta);
    // sem resposta em andamento, Ctrl+Enter só envia. Durante a composição de acento (IME), o Enter fica com o teclado.
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if ((e.ctrlKey || e.metaKey) && !corrigirBt.hidden) return corrigir();
    enviar();
  });

  abas.addEventListener('click', (e) => {
    const x = e.target.closest('[data-fechar]');
    if (x) { e.stopPropagation(); const id = x.dataset.fechar; return acao('/chat-salvar', id, () => { if (ativo === id) { const a = abertos().filter((c) => c.id !== id); ativo = a.length ? a[a.length - 1].id : 'novo'; } toast('Chat salvo. Está em Salvos.'); }); }
    if (e.target.closest('[data-novo]')) return definirAtivo('novo');
    const aba = e.target.closest('.ch-aba[data-id]');
    if (aba) definirAtivo(aba.dataset.id);
  });
  abas.addEventListener('dblclick', (e) => { const aba = e.target.closest('.ch-aba[data-id]'); if (aba) { if (ativo !== aba.dataset.id) definirAtivo(aba.dataset.id); renomear(aba.dataset.id); } });
  tituloBox.addEventListener('dblclick', (e) => { if (e.target.closest('.ch-nome-topo') && ativo && ativo !== 'novo') renomear(ativo); });

  raiz.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ch]');
    if (b) {
      const qual = b.dataset.ch;
      if (qual === 'salvos') { salvosBox.hidden = !salvosBox.hidden; b.classList.toggle('ativo', !salvosBox.hidden); desenharSalvos(); return; }
      if (!ativo || ativo === 'novo') return;
      if (qual === 'renomear') return renomear(ativo);
      if (qual === 'exportar') return exportar(ativo);
      if (qual === 'terminal') { modoTerm = !modoTerm; guardado.gravar('orq.chat.terminal', modoTerm); aplicarModo(); if (modoTerm) term.irParaOFim(); return; }
      if (qual === 'salvar') return acao('/chat-salvar', ativo, () => { toast('Chat salvo. Está em Salvos.'); const a = abertos().filter((c) => c.id !== ativo); ativo = a.length ? a[a.length - 1].id : 'novo'; });
      if (qual === 'excluir') {
        const c = doId(ativo);
        if (!(await confirmar({ titulo: `Excluir "${c ? nomeDe(c) : 'este chat'}"?`, texto: 'Ele sai das abas e dos salvos. A conversa continua no histórico do Claude Code (claude --resume).', ok: 'Excluir', perigo: true }))) return;
        const id = ativo; return acao('/chat-excluir', id, () => { if (ativo === id) ativo = null; });
      }
    }
    const r = e.target.closest('[data-reabrir]');
    if (r) { const id = r.dataset.reabrir; return acao('/chat-reabrir', id, () => { ativo = id; guardado.gravar('orq.chat.ativo', id); }); }
    const ex = e.target.closest('[data-excluir]');
    if (ex) { const cx = doId(ex.dataset.excluir); if (!(await confirmar({ titulo: `Excluir "${cx ? nomeDe(cx) : 'este chat'}"?`, texto: 'Ele sai dos salvos. A conversa continua no histórico do Claude Code (claude --resume).', ok: 'Excluir', perigo: true }))) return; const id = ex.dataset.excluir; return acao('/chat-excluir', id, () => { if (ativo === id) ativo = null; }); }
    const ver = e.target.closest('[data-ver]');
    if (ver) definirAtivo(ver.dataset.ver);
  });

  return {
    atualizar(d) {
      const antes = ativo; dados = d; desenhar();
      if (!iniciado || ativo !== antes || (modoTerm && termBox.hidden && existe(ativo))) { iniciado = true; aplicarModo(); }
      carregarMensagens();
    },
    esconder() { term.desconectar(); },
    ativoId() { return ativo && ativo !== 'novo' ? ativo : null; },
    abrir(id) {
      if (!dados) { ativo = id; guardado.gravar('orq.chat.ativo', id); return; } // link direto antes do 1º estado: vale quando ele chegar
      if (id === 'novo' || doId(id)) definirAtivo(id);
    },
    ativoId: () => ativo,
  };
}
