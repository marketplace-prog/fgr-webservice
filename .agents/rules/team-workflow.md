---
description: Regras obrigatórias de desenvolvimento em equipe, fluxo com Pull Request para todas as novas features e boas práticas compartilhadas entre agentes.
trigger: always_on
---

# Regra: Fluxo de Trabalho em Equipe e Pull Requests

Estas regras são obrigatórias para todos os agentes (Antigravity, Gemini, Claude Code, Codex, Cursor e similares) e colaboradores que planejam, implementam, revisam ou integram mudanças neste repositório.

> **Regra de ouro para novas features:** toda nova feature, correção ou alteração de comportamento **DEVE** ser desenvolvida em branch própria e entregue via **Pull Request (PR)** para `main`. **Nunca** faça commit ou push direto para `main` (branch de produção com deploy automático na Vercel).

## 1. Onboarding de Novos Agentes (Antes de Editar)

- Leia [`AGENTS.md`](../../AGENTS.md), [`CONTRIBUTING.md`](../../CONTRIBUTING.md), as regras temáticas em [`.agents/rules/`](../../.agents/rules/) e os documentos relevantes em `docs/` antes de planejar ou alterar código.
- Verifique `git status`, `git branch` e o diff atual antes de começar. **Preserve alterações locais** do usuário e de outros agentes; nunca descarte, sobrescreva ou inclua trabalho alheio sem autorização explícita.
- Confirme o escopo e identifique arquivos compartilhados. Em execuções paralelas com outros agentes ou desenvolvedores, divida o trabalho em tarefas independentes com limites claros de arquivos e alinhe antes de tocar nos mesmos arquivos.
- Faça perguntas somente quando uma decisão pendente mudar materialmente a solução. Registre suposições relevantes no corpo do PR.

## 2. Branch, Commits e Boas Práticas de Implementação

- Atualize a `main` local e crie uma branch curta e descritiva para a mudança: `feat/<descricao>`, `fix/<descricao>`, `docs/<descricao>` ou `chore/<descricao>`.
- Use **EXCLUSIVAMENTE `bun`** para instalar dependências e rodar scripts (nunca `npm`, `yarn` ou `pnpm`).
- Prefira mudanças pequenas, coesas e fiéis ao estilo, tokens semânticos e APIs existentes; evite refatorações fora do escopo.
- Para toda nova feature ou mudança de comportamento, adicione testes automatizados `.test.ts` próximos à lógica alterada.
- Atualize `docs/` e [`AGENTS.md`](../../AGENTS.md) no mesmo PR sempre que alterar arquitetura, stack, estrutura de diretórios, schemas, rotas, webhooks ou integrações.
- Não edite arquivos gerados, dependências ou configurações de deploy sem necessidade para o objetivo. Nunca exponha segredos, tokens, senhas ou dados reais em código, logs, commits ou comentários.
- Faça commits pequenos no padrão **Conventional Commits**, por exemplo `feat(inventory): adicionar filtro por status` ou `fix(revenue): alinhar vendas pela data de fechamento`.

## 3. Validação Obrigatória Antes do Pull Request

Antes de abrir ou atualizar o Pull Request, execute os mesmos checks exigidos pelo CI ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)):

```sh
bun run test
bun run typecheck
bunx eslint app server shared test
bunx prettier --check app server shared test
```

- Verifique também `bunx prettier --check` nos arquivos de documentação/regras alterados.
- Se algum comando não puder ser executado no ambiente, relate explicitamente no PR quais validações rodaram e o motivo do que não foi executado.
- Revise o `git diff` completo para remover arquivos fora do escopo, `console.log`, segredos e mudanças não intencionais.

## 4. Pull Request, CI e Revisão

- Abra ou atualize um Pull Request direcionado à branch `main` utilizando o template [`.github/pull_request_template.md`](../../.github/pull_request_template.md).
- Inclua no PR: contexto do problema, resumo da solução, evidências reais das validações executadas, riscos/suposições relevantes e capturas de tela (antes/depois) para mudanças visuais.
- Aguarde a aprovação do CI e a revisão da equipe antes do merge.
- **Nunca** faça merge direto, publicação ou deploy manual para contornar o fluxo de Pull Request.

## 5. Compartilhamento de Boas Práticas Entre Todos os Agentes

Ao criar ou evoluir regras de trabalho e boas práticas do time, mantenha sincronizados os arquivos descobertos pelos diferentes agentes e ferramentas:

- Fonte principal: [`AGENTS.md`](../../AGENTS.md) (seção de fluxo de equipe no topo para evitar truncamento por limite de tamanho) e [`CONTRIBUTING.md`](../../CONTRIBUTING.md).
- Regras modulares sincronizadas: `.agents/rules/team-workflow.md`, `.agent/rules/team-workflow.md` e `.claude/rules/team-workflow.md`.
- Guias rápidos por agente: [`GEMINI.md`](../../GEMINI.md) e [`CLAUDE.md`](../../CLAUDE.md).
