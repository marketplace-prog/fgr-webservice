# Regra: Fluxo de Trabalho em Equipe para Agentes

Estas regras se aplicam a agentes que planejam, implementam, revisam ou integram mudanças neste repositório.

## Antes de editar

- Leia `AGENTS.md` e as regras em `.agents/rules/` relevantes à tarefa; consulte `docs/` para o comportamento existente.
- Verifique `git status` e o diff antes de começar. Preserve alterações locais do usuário e de outros agentes; nunca descarte, sobrescreva ou inclua trabalho alheio sem autorização.
- Confirme o escopo e identifique arquivos compartilhados. Divida trabalho paralelo em tarefas independentes, com limites de arquivos claros; combine mudanças concorrentes antes de tocar nos mesmos arquivos.
- Faça perguntas somente quando uma decisão pendente mudar materialmente a solução. Registre suposições relevantes no PR.

## Implementação e colaboração

- Trabalhe em branch própria baseada na `main` atualizada, com nome curto como `fix/mercadolivre-datas` ou `feat/inventory-filters`. Nunca faça push direto para `main`.
- Prefira mudanças pequenas e coesas. Siga o estilo e as APIs existentes; evite refatorações fora do escopo.
- Para mudança de comportamento, escreva testes de regressão próximos ao código e atualize `docs/` e `AGENTS.md` quando arquitetura, stack, diretórios, schemas ou integrações mudarem.
- Não edite arquivos gerados, dependências ou configuração de deploy sem necessidade para o objetivo. Nunca exponha segredos em código, logs, commits ou comentários.
- Use commits Conventional Commits, por exemplo `fix(revenue): alinhar vendas pela data de fechamento`.

## Validação e entrega

- Execute `bun run test`, `bun run typecheck`, `bunx eslint app server shared test` e `bunx prettier --check app server shared test`; relate no PR qualquer comando que não pôde executar e o motivo.
- Revise o diff final para detectar arquivos fora do escopo, segredos, logs temporários e mudanças não intencionais.
- Abra ou atualize um Pull Request para `main`, com contexto, solução, evidências de validação, riscos relevantes e screenshots para UI. Aguarde CI e revisão antes do merge.
- Não faça merge, publicação ou deploy manual como substituto do fluxo: merges em `main` acionam o deploy automático da Vercel.
