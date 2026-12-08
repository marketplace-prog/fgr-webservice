# CLAUDE.md

> Diretrizes para o Claude Code ao trabalhar no repositório **fgr-webservice**.

A fonte única de verdade sobre arquitetura, convenções, stack e regras do projeto está no arquivo:
👉 **[AGENTS.md](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/AGENTS.md)**

---

## ⚡ Comandos e Regras Rápidas

- **Desenvolvimento em Equipe & Pull Requests (Obrigatório):**
  - Toda nova feature, correção ou alteração de comportamento **DEVE** ser feita em branch própria (`feat/...`, `fix/...`, `docs/...`) a partir da `main` atualizada e entregue via **Pull Request** usando [`.github/pull_request_template.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.github/pull_request_template.md).
  - **Nunca** faça commit ou push direto em `main` (branch de produção com deploy automático na Vercel).
  - Antes de editar, verifique `git status` e preserve alterações locais do usuário e de outros agentes; divida trabalho paralelo sem sobreposição de arquivos.
  - Siga integralmente [`.claude/rules/team-workflow.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.claude/rules/team-workflow.md), [`.agents/rules/team-workflow.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.agents/rules/team-workflow.md) e [`CONTRIBUTING.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/CONTRIBUTING.md).
- **Gerenciador de Pacotes:** Use EXCLUSIVAMENTE o `bun`. Nunca utilize `npm`, `yarn` ou `pnpm`.
  - Instalar: `bun install`
  - Dev server: `bun run dev`
  - Testes: `bun run test`
  - Build: `bun run build`
  - Checagem de tipos: `bun run typecheck`
  - Lint e formatação: `bun run lint:fix` e `bun run format`
- **Sintaxe Vue:** Sempre utilize `<script setup lang="ts">` com ordem de blocos: `<script>`, `<template>`, `<style>`.
- **Estilização:** Use os tokens semânticos do Tailwind CSS v4 definidos em `app/assets/css/tailwind.css`. Nunca use cores hexadecimais arbitrárias.
- **Tabelas:** Ao trabalhar com `@tanstack/vue-table`, registre as features necessárias em `app/components/monitored-inventory/features.ts` para respeitar o tree-shaking da v9.
- **Webhooks & Integrações:** Consulte [docs/INTEGRATIONS-AND-CRONS.md](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/docs/INTEGRATIONS-AND-CRONS.md) e [docs/PITFALLS.md](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/docs/PITFALLS.md) antes de alterar rotas de webhook ou cron jobs.
- **Checklist final pré-PR:** Antes de abrir o PR ou reportar conclusão, execute obrigatoriamente `bun run test`, `bun run typecheck`, `bunx eslint app server shared test` e `bunx prettier --check app server shared test`.
