---
name: novo-projeto
description: Acopla um projeto ao orquestrador (pasta projetos/<id>/ com contexto, regras, fluxos, skills e repos próprios), com ou sem código. Use quando o usuário disser "/novo-projeto", "acopla o projeto X", "adiciona um projeto" ou "quero trabalhar num projeto novo aqui".
---

# /novo-projeto

1. Pergunte uma coisa por vez: o nome do projeto; se tem código (quais repositórios, e de onde clonar) ou não; o que há para fazer; regras próprias; skills que ele usa.
2. Rode `node scripts/projeto.js novo <id> --nome "<nome>" [--repos a,b] [--sem-codigo]`.
3. Preencha `projetos/<id>/contexto.md` e `regras.md` só com o que o usuário contou.
4. Repositórios: clone ou copie para `repos/<nome>` (nunca invente URL).
5. Skills do projeto: copie para `projetos/<id>/.claude/skills/` sem alterar, e liste em `projetos/<id>/skills-origem.json` as que não se editam.
6. Fluxos: só os que o usuário descrever, em `projetos/<id>/fluxos/<fluxo>.json` (mesmo formato de `time/fluxos/`, com id único na instância). Fluxo sem código usa `"alvo": "projeto"`.
7. O Office recarrega sozinho. No terminal, as skills do projeto pedem `/add-dir projetos/<id>`.
