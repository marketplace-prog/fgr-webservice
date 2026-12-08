# GEMINI.md

> Diretrizes para Gemini / Antigravity ao trabalhar no repositório **fgr-webservice**.

A fonte única de verdade sobre arquitetura, convenções, stack e regras do projeto está no arquivo:
👉 **[AGENTS.md](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/AGENTS.md)**

---

## ⚡ Comandos e Regras Rápidas

- **Desenvolvimento em Equipe & Pull Requests (Obrigatório):**
  - Toda nova feature, correção ou alteração de comportamento **DEVE** ser feita em branch própria (`feat/...`, `fix/...`, `docs/...`) a partir da `main` atualizada e entregue via **Pull Request** usando [`.github/pull_request_template.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.github/pull_request_template.md).
  - **Nunca** faça commit ou push direto em `main` (branch de produção com deploy automático na Vercel).
  - Antes de editar, verifique `git status` e preserve alterações locais do usuário e de outros agentes; alinhe divisões de arquivos em trabalho paralelo.
  - Siga integralmente [`.agents/rules/team-workflow.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.agents/rules/team-workflow.md) e [`CONTRIBUTING.md`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/CONTRIBUTING.md).
- **Ambiente & Runtime:** Este projeto é executado com **Bun** sobre **Nuxt 4** e **Vue 3.5**.
  - Execute comandos somente com `bun` (`bun run dev`, `bun run build`, `bun run test`, `bun run typecheck`, `bun run lint:fix`).
  - Nunca rode `npm`, `yarn` ou `pnpm` (quebraria o `bun.lock`).
- **Segurança no Supabase:**
  - NUNCA exponha chaves `service_role` ou segredos no frontend.
  - Toda tabela criada no PostgreSQL deve possuir RLS (Row Level Security) ativado e policies explícitas.
- **Padrão de Componentes:**
  - Em arquivos `.vue`, use `<script setup lang="ts">`.
  - Respeite a ordem de blocos: script, template e style.
  - Combine classes Tailwind com `cn()` de `~/lib/utils`.
- **Rotas de Servidor & Nitro:**
  - O backend do Nitro reside em `server/api/`.
  - Consulte [docs/PITFALLS.md](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/docs/PITFALLS.md) para verificar a discrepância do arquivo `app/server/api/cron/check-stock.ts`.
- **Regras de IA:** Regras temáticas granulares estão disponíveis em [`.agents/rules/`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.agents/rules) e espelhadas em [`.agent/rules/`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/.agent/rules).
- **Checklist pré-PR:** Execute `bun run test`, `bun run typecheck`, `bunx eslint app server shared test` e `bunx prettier --check app server shared test`, revise o `git diff` e aguarde o CI e a revisão antes do merge.
