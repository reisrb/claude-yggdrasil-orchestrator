---
name: validar-homolog
description: Acompanha a validação de uma tarefa em homologação, só com leitura, vigiando os logs, e monta a evidência para o usuário validar. Use só no passo homolog do fluxo em equipe.
---

# validar-homolog

1. Onde olhar: `projetos/<id>/contexto.md` ou `specs/<alvo>/<ciclo>/pedido.md` (aplicação, fonte dos logs, como acessar). Sem isso, devolva a dúvida; não adivinhe ambiente nem aplicação.
2. Só leitura em homologação: logs, status e consultas. Nada de deploy, restart, escrita em banco ou chamada que mude dado sem o usuário pedir.
3. Confirme que a versão no ambiente é a desta tarefa (commit, tag ou imagem), com evidência.
4. Vigie os logs pela janela combinada (padrão 15 minutos) e procure erro novo, exceção, reinício e o comportamento de cada critério `CAn`.
5. Grave em `homolog.md` do ciclo: ambiente, versão, janela, o que foi visto por critério e os erros (sem segredo nem dado pessoal). Falta de tráfego é "sem evidência", não "passou".
