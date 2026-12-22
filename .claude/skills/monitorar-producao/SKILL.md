---
name: monitorar-producao
description: Monitora a tarefa em produção depois da GMUD, só com leitura, comparando erros e comportamento com o antes. Use só no passo monitoramento do fluxo em equipe.
---

# monitorar-producao

1. Onde olhar: o mesmo do `validar-homolog`, no ambiente de produção, e os dados da mudança em `gmud.md` do ciclo.
2. Só leitura. Problema em produção: avise na hora, com a evidência e o rollback do `plano.md`; quem age é o usuário.
3. Confirme a versão que está no ar e vigie pela janela combinada (padrão 30 minutos), comparando com um período igual de antes da mudança quando a fonte permitir.
4. Grave em `monitoramento.md` do ciclo: versão, janela, erros novos, o que foi comparado e o veredito (estável, com ressalva ou problema).
