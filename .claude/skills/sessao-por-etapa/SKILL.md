---
name: sessao-por-etapa
description: Confere se a troca de sessão por etapa (orquestrador.json → sessao.novaPorEtapa) está funcionando e se nada se perdeu na passagem. Mostra, por missão, a sessão atual, o contexto relido por chamada, o custo e quando vem a próxima troca. Para cada troca já feita, mostra a retomada pelos arquivos, etapa refeita, pergunta repetida, correção do usuário, o que estava em risco e a economia de tokens e de custo. Registra o veredito em aprendizado/sessao-por-etapa.md. Use quando o usuário disser "/sessao-por-etapa", "a troca de sessão está funcionando?", "perdeu algo na troca de sessão", "confere a sessão nova", "quanto economizou a troca de sessão" ou "monitora a sessão por etapa".
---

# /sessao-por-etapa [contexto]

Só lê as missões. Não mexe no estado do Office. Não retoma a sessão antiga. Não liga nem desliga a troca por conta própria.

**Duas trocas:** por etapa (`sessao.novaPorEtapa`, quando uma etapa fecha) e por tamanho (`sessao.novaPorTamanho`, quando a última chamada da sessão passa do limite em tokens, mesmo no meio da etapa). Na troca por tamanho não há etapa fechada: o script não confere a gravação antes de fechar. Confira com mais cuidado se a sessão nova retomou do ponto em que parou, sem recomeçar a etapa nem relançar o que já rodava; a passagem leva as últimas falas da conversa para isso.

**O Office já confere sozinho, sem gastar token:** ao fim de cada turno de missão com a troca ligada, o servidor roda o `conferir.js --registrar` num processo à parte (`conferirTrocaDeSessao` no `server.js`). Quando a última troca ganha um veredito, ou o veredito muda, o Office anota o resultado na conversa da missão e o registra em `aprendizado/sessao-por-etapa.md`. Esta skill é a conferência a fundo: chame-a quando a nota disser ATENÇÃO ou PROBLEMA, ou quando o usuário pedir.

1. **Rode o script.** Ele não gasta token, então o usuário também pode rodar com `!`:
   `node .claude/skills/sessao-por-etapa/conferir.js`
   Para uma missão só, use `--contexto <id>`.

2. **Confira cada sinal antes de mostrar.** O script aponta o sinal; você confere a evidência. Leia só o trecho necessário, buscando pelo assunto. Não leia o transcript inteiro: o de antes da troca pode ter centenas de milhares de tokens.
   - **Pergunta repetida:** leia a pergunta nova, a antiga e a resposta antiga.
     - É perda se a sessão nova perguntou o que já estava decidido.
     - Não é perda se o cenário mudou (etapa nova, fato novo).
   - **Correção do usuário:** leia a mensagem e o que veio antes dela na conversa (`.claude/office/runs/<id>/conversa.jsonl`). Um "de novo" num pedido comum ("roda de novo o teste") não é perda.
   - **Etapa refeita:** veja no transcript da sessão nova por que a etapa voltou a ACTIVE: foi pedido do usuário ou a sessão não sabia que a etapa estava feita? O transcript fica em `~/.claude/projects/<raiz do orquestrador com - no lugar de / e .>/<sessão>.jsonl`.
   - **Em risco:** para cada mensagem livre do usuário antes da troca, veja se a sessão nova a respeitou, no que fez e no que perguntou depois. Decisão dada só na conversa e ignorada depois da troca é perda.
   - **Não leu a passagem, ou etapa fechada sem resumo:** confirme nas primeiras chamadas da sessão nova.

3. **Mostre ao usuário** em texto normal, claro:
   - **Estado geral, numa linha:** se a troca está ligada e se o Office precisa reiniciar para valer a versão atual do `server.js`.
   - **Uma tabela por missão:** etapa atual, contexto relido por chamada, custo da sessão e quando vem a próxima troca.
   - **Cada troca:** o veredito, o que se perdeu de fato depois da sua conferência e a economia (contexto antes e depois, custo).

   | Veredito | Quando |
   |---|---|
   | OK | Nenhum sinal de perda. |
   | ATENÇÃO | Algum sinal para conferir. |
   | PROBLEMA | Passagem não entregue ou etapa refeita. |
   | CEDO | A sessão nova tem menos de 5 chamadas; confira de novo depois. |

4. **Sugira o ajuste, sem aplicar.** Só mude arquivo com o ok explícito do usuário.
   - **Faltou gravar antes de fechar a etapa:** reforce a regra do líder (seção "Sessão nova por etapa" do `nucleo.md`; numa instância, a camada `time/` pode acrescentar o que gravar).
   - **Faltou algo na passagem:** ajuste o `promptPassagem` do `.claude/office/server.js`, que é o que a sessão nova recebe. A mudança só vale depois de reiniciar o Office.
   - **PROBLEMA em mais de uma troca:** proponha desligar a troca que falhou (`sessao.novaPorEtapa: false` ou `sessao.novaPorTamanho: 0`).
   - **Troca por tamanho com retomada ruim:** proponha subir o limite (`sessao.novaPorTamanho`) em vez de desligar.

5. **Registre o resultado** com:
   `node .claude/skills/sessao-por-etapa/conferir.js --registrar`
   - O script acrescenta em `aprendizado/sessao-por-etapa.md` as trocas com veredito final que ainda não estão lá. O texto sai dele.
   - Se a sua conferência do passo 2 mudou a leitura de um sinal (por exemplo, a "correção" era um pedido comum), acrescente na entrada, logo abaixo do veredito, uma linha `- **Conferência:** <o que você viu>`.

**Para acompanhar de tempos em tempos:** numa sessão do terminal, `/loop 2h /sessao-por-etapa`. Também dá para rodar `!node .claude/skills/sessao-por-etapa/conferir.js` quando quiser, sem gastar token.
