# Contribuindo

## Fluxo de trabalho

1. Atualize sua branch `main` e crie uma branch curta para a mudança: `feat/descricao`, `fix/descricao` ou `docs/descricao`.
2. Faça commits pequenos com [Conventional Commits](https://www.conventionalcommits.org/), por exemplo `fix(mercadolivre): corrigir intervalo do relatório`.
3. Abra um Pull Request para `main` usando o modelo do repositório. Explique o problema, a solução e como validou; inclua capturas de tela para mudanças visuais.
4. Aguarde as verificações de CI e a revisão antes do merge. `main` é a branch de produção e publica automaticamente na Vercel; não envie mudanças diretamente para ela.

## Desenvolvimento e validação

Use exclusivamente Bun (`bun install`). Antes de solicitar revisão, execute:

```sh
bun run test
bun run typecheck
bunx eslint app server shared test
bunx prettier --check app server shared test
```

Adicione testes `.test.ts` próximos à lógica alterada. Mantenha TypeScript estrito, use `import type` para imports somente de tipos e siga o Prettier configurado (2 espaços, aspas simples, sem ponto e vírgula).

## Documentação e segurança

Atualize os documentos relevantes em `docs/` quando mudar arquitetura, integrações, crons ou fluxos de usuário. Nunca inclua credenciais, tokens ou dados reais nos commits. Consulte [AGENTS.md](./AGENTS.md) para as convenções completas do projeto.

Agentes que contribuam devem seguir também [AGENTS.md](./AGENTS.md) e [a regra compartilhada de trabalho em equipe](./.agents/rules/team-workflow.md) (espelhada em [`.agent/rules/team-workflow.md`](./.agent/rules/team-workflow.md) e [`.claude/rules/team-workflow.md`](./.claude/rules/team-workflow.md)), incluindo preservação de alterações existentes, divisão sem sobreposição, revisão do diff e entrega obrigatória via Pull Request.
