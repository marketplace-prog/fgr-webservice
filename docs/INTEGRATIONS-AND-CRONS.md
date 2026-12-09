# Integrações, Webhooks e Tarefas Agendadas (Crons)

> Este é o documento operacional mais crítico do `fgr-webservice`. Ele especifica detalhadamente os contratos de entrada, processamento, efeitos colaterais e modos de teste de cada integração.

---

## 1. Tabela Resumo das Integrações

| Nome / Recurso                     | Rota / Arquivo                                                            | Método              | Chamador                                            | Autenticação                                     | Efeito Colateral                                                |
| :--------------------------------- | :------------------------------------------------------------------------ | :------------------ | :-------------------------------------------------- | :----------------------------------------------- | :-------------------------------------------------------------- |
| **Novo Pedido Magazord**           | `/api/webhook/pedido-registrado`                                          | `POST`              | Magazord Webhook Engine                             | Aberta _(TODO: confirmar segredo)_               | Embed Discord (`DISCORD_WEBHOOK_NOVOS_PEDIDOS`)                 |
| **Atualização de Pedido**          | `/api/webhook/pedido-alterado`                                            | `POST`              | Magazord Webhook Engine                             | Aberta _(TODO: confirmar segredo)_               | Embed Discord (`DISCORD_WEBHOOK_ATUALIZACOES`)                  |
| **Checagem de Estoque (Cron)**     | `/api/cron/check-stock`                                                   | `GET`               | Vercel Cron (`0 10 * * *`, 07:00 BRT)               | Bearer Token _(TODO: validar CRON_SECRET)_       | Embed Discord (`DISCORD_WEBHOOK_ESTOQUE_BAIXO`)                 |
| **Verificar Estoque Agora**        | `/api/inventory/check-single`                                             | `POST`              | Painel Web (Autenticado)                            | Cookie / Sessão Supabase                         | Atualiza linha e alerta Discord se $\le$ mínimo                 |
| **Health Check**                   | `/api/health`                                                             | `GET`               | Monitoramento externo / Uptime                      | Nenhuma (Pública)                                | Retorna `{ status: 'ok', time }`                                |
| **Cadastro de lead da landing**    | `/api/public/landing-leads`                                               | `POST`              | Landing pública / Web Component                     | Validação Zod server-side + service role         | Grava lead em `landing_page_leads`                              |
| **Rastreio de Frete Storefront**   | `public/track-shipping-request.js`                                        | N/A                 | Script no browser do cliente                        | Nenhuma                                          | Evento `calculate_shipping` no GA4 dataLayer                    |
| **OAuth Mercado Livre**            | `/api/mercadolivre/auth-url` e `/api/mercadolivre/callback`               | `GET`               | Painel Web (Autenticado)                            | Sessão Supabase + cookie `ml_oauth_state`        | Salva tokens OAuth em `ml_connections` e sincroniza             |
| **Dashboard & Sync Mercado Livre** | `/api/mercadolivre/dashboard` (`GET`) / `/api/mercadolivre/sync` (`POST`) | `GET`/`POST`        | Painel Web (Autenticado)                            | Sessão Supabase                                  | Consulta/atualiza pedidos, anúncios, ADS e canal `mercadolivre` |
| **Faturamento ML ➔ Magazord**      | `scripts/ml-billing-worker.ts` e `/api/ml-billing/*`                      | Loop / `GET`/`POST` | Worker local (`bun run billing:start`) e Painel Web | Service role (worker) / Sessão Supabase (painel) | Emite NF-e na Magazord e grava `ml_billing_shipments`           |
| **Sync Mercado Livre (Cron)**      | `/api/cron/sync-mercadolivre`                                             | `GET`               | Vercel Cron (`0 11 * * *`, 08:00 BRT)               | `serverSupabaseServiceRole`                      | Sincroniza últimos 14 dias do ML e atualiza faturamento         |

### Sincronização gerencial Mercado Livre

- A carga inicial busca até 90 dias. Cada chamada à rota `/api/mercadolivre/sync` processa no máximo 500 pedidos para manter o trabalho dentro do limite da função serverless e retorna `nextOrderOffset` quando há mais resultados.
- O painel continua os lotes automaticamente quando a sincronização fica parcial; o botão **Sincronizar agora** também percorre todos os offsets, mantendo fixa a data inicial durante o processo.
- Os pedidos são paginados em ordem cronológica crescente. Anúncios e Product Ads são atualizados apenas no primeiro lote; falhas na consulta de Product Ads são registradas no log do servidor e exibidas como aviso no painel. A consulta de métricas de Product Ads cobre até 60 dias.
- No dashboard, pedidos pagos e receita bruta são filtrados pela data de confirmação
  (`date_closed`) no fuso `America/Sao_Paulo`. Os limites do período são convertidos em instantes
  UTC; os valores brutos continuam somando `total_amount` de cada pedido.
- A rota de cron continua sincronizando a janela recente de 14 dias em uma chamada por execução.

## Faturamento automático Mercado Livre ➔ Magazord (worker local)

Envios de **Coletas** (`cross_docking`), **Places** (`xd_drop_off`) e **Coleta Rápida**
(`xd_same_day`) com despacho no dia são faturados na Magazord sem faturar duas vezes, com fila de
exceções e alerta. Na etapa 2 o worker confere no ML o XML que a Magazord envia sozinha e imprime
o DANFE (PDF da Magazord, via IPP na laser) e a etiqueta (ZPL do ML, via RAW 9100 na Zebra).

- **Onde roda:** processo contínuo fora da Vercel (`bun run billing:start`), em um PC/servidor da
  empresa. Não há rota de cron: os ciclos são `setInterval` sem sobreposição. A Vercel só serve a
  tela e as rotas de consulta.
- **Código:** regras puras em `shared/utils/ml-billing.ts` (testadas em `test/ml-billing.test.ts`);
  núcleo do worker em `server/ml-billing/` (pasta não roteada pelo Nitro); entradas em
  `scripts/ml-billing-worker.ts`, `scripts/ml-billing-console.ts`, `scripts/ml-billing-dry-run.ts`
  e o menu `scripts/ml-billing.ts`. Etapa 2 em `server/ml-billing/fulfillment.ts` e impressão em
  `server/ml-billing/printers.ts` (testada em `test/ml-billing-printers.test.ts`).
- **Banco:** migração `20261208160000_create_ml_billing_tables.sql` cria `ml_billing_shipments`
  (uma linha por envio: idempotência + fila) e `ml_billing_events` (auditoria). RLS habilitado,
  leitura para `authenticated`, escrita só com service role.
- **Token do ML:** usa a mesma linha de `ml_connections` do painel (conexão feita em
  `/reports/mercadolivre`). O worker renova o token quando faltam menos de 10 min e grava o novo par.
  O `refresh_token` do ML é de uso único: se receber `invalid_grant`, o worker relê a linha e usa o
  token que outro processo (painel/cron) acabou de gravar. Não conecte o worker a outra concessão do
  mesmo app.

### Fluxo

```
 a cada 2,5 min                         a cada 1 min
┌──────────────┐  READY_TO_INVOICE  ┌───────────────────────────────┐
│ ingest       │ ─────────────────▶ │ invoice                       │
│ ML /orders   │  (despacho hoje)   │ reconfirma ML → acha pedido   │
│ → /shipments │                    │ Magazord → já tem NF? → valida│
│ → /sla       │  PENDING_SLA       │ → fatura → AWAITING_NFE       │
└──────────────┘  (despacho futuro) │ → chave da NF → INVOICED      │
                                    └──────────────┬────────────────┘
                                                   │ 4xx/422, NF denegada,
                                                   ▼ timeout, falhas repetidas
                                             ERROR_MANUAL + alerta

 a cada 30 s (fulfillment)
 INVOICED ──▶ XML_SENT ──────────▶ READY_TO_PRINT ──────────────▶ PRINTED
  (ML mostra a chave   (ML libera a etiqueta:   (DANFE PDF Magazord → IPP laser;
   da NF / saiu de      substatus ready_to_print)  etiqueta ZPL do ML → RAW 9100 Zebra)
   invoice_pending)
  XML não chega em ML_BILLING_XML_WAIT_TIMEOUT_MINUTES, envio cancelado com NF,
  falha de impressão após as tentativas → ERROR_MANUAL + alerta
```

- **Entra no fluxo:** logística permitida, `ready_to_ship/invoice_pending` e `expected_date` do SLA
  hoje ou antes (fuso de São Paulo). Sem SLA calculado, fatura para não perder o prazo.
- **Ignorado (`SKIPPED`):** fulfillment, outras logísticas, cancelados, já despachados e envios cuja
  NF já foi importada. `buffering`/`pending`/`handling` são reavaliados a cada ciclo.
- **Carrinho (pack):** uma linha por envio; o pedido Magazord é procurado por `codigoMarketplace`
  = `pack_id` e depois por cada `order_id`.
- **Idempotência:** `ml_shipment_id` é único e cada etapa pega a linha com trava atômica
  (`locked_until`). Antes de faturar o pedido é consultado na Magazord: com NF (situação 6/7/8 e
  chave) ou em "Faturamento Iniciado" (23) não é faturado de novo. Se o POST de faturamento der
  timeout/5xx, **o POST não é repetido**: o envio vai para `AWAITING_NFE`; sem NF até
  `ML_BILLING_NFE_WAIT_TIMEOUT_MINUTES` vira exceção.
- **Inscrição Estadual não confirmada:** com `ML_BILLING_MZ_PERMITE_IE_NAO_CONFIRMADA=true` o
  faturamento envia `permiteProsseguirComInscricaoEstadualNaoConfirmada: true` e a Magazord prossegue
  quando a SEFAZ não confirma a IE de um cliente PJ (equivale a "Sim, continuar" na tela da
  Magazord). Com `false`, esse caso vira exceção (422).
- **Modo seguro:** com `ML_BILLING_INVOICE_ENABLED=false` (padrão) tudo roda, inclusive o
  `validate` da Magazord; só o faturamento não acontece. O que seria feito fica em
  `dry_run_result` e no histórico.
- **XML (etapa 2):** a Magazord envia o XML ao ML automaticamente após a autorização. O worker só
  confere (`/shipments/:id/invoice_data` com a mesma chave, ou envio fora de `invoice_pending`).
  A API da Magazord não oferece download do XML; se ele não chegar no prazo, vira exceção para
  envio manual pelo painel do ML.
- **Impressão:** baixa o DANFE (`GET /v2/faturamento/notaFiscal/:id/danfe/pdf`, base64) e a
  etiqueta (`GET /shipment_labels?response_type=zpl2`, zip com o ZPL) **antes** de imprimir; manda o
  DANFE e depois a etiqueta. Baixar a etiqueta marca o envio como `printed` no ML. Falha antes de
  imprimir repete com backoff; se o DANFE saiu e a etiqueta falhou, vira exceção (sem reimprimir o
  DANFE sozinho). Com `ML_BILLING_PRINT_ENABLED=false` os envios param em `READY_TO_PRINT` e são
  impressos pelo menu. Envios já despachados por fora vão direto para `PRINTED` sem imprimir.
- **Margem do DANFE:** o PDF da Magazord vai até a borda do A4 e a laser não imprime ~4 mm da borda
  (a HP ignora `print-scaling` em PDF direto). Antes de imprimir, o worker reduz e centraliza cada
  página com `pdf-lib`, deixando `ML_BILLING_DANFE_MARGIN_MM` (padrão 6 mm) livres em volta.
- **Reprocessar exceção com NF-e emitida** volta para `INVOICED` (confere XML e imprime), nunca
  para faturar de novo.

### Rotas do painel (sessão Supabase obrigatória)

| Rota                                           | Método | Efeito                                                                      |
| :--------------------------------------------- | :----- | :-------------------------------------------------------------------------- |
| `/api/ml-billing/summary`                      | `GET`  | Contagem por status e última atividade                                      |
| `/api/ml-billing/shipments?status=&limit=`     | `GET`  | Lista envios (sem `status`, exclui `SKIPPED`)                               |
| `/api/ml-billing/shipments/:shipmentId/events` | `GET`  | Histórico de um envio                                                       |
| `/api/ml-billing/shipments/:shipmentId/retry`  | `POST` | `ERROR_MANUAL` ➔ `READY_TO_INVOICE` (ou `INVOICED` se já tem NF-e) + evento |

### Operação

1. Configure no `.env` da máquina do worker: `SUPABASE_URL`, `NUXT_SUPABASE_SECRET_KEY`,
   `ML_CLIENT_ID`, `ML_CLIENT_SECRET`, `MAGAZORD_API_*` e as variáveis `ML_BILLING_*` do
   `.env.example` (`ML_BILLING_MZ_ENTIDADE_FATURAMENTO_ID` é obrigatória para faturar).
2. Aplique a migração no Supabase e conecte o ML em `/reports/mercadolivre`, se ainda não estiver.
3. `bun run billing:dry-run` mostra o que seria faturado hoje, sem gravar nada.
4. `bun run billing:console` sobe o worker em modo seguro com um painel no terminal: estado e
   contagem regressiva dos ciclos, fila no Supabase, validade do token do ML e atividade recente.
   Atalhos: `c` captura agora, `f` fatura agora, `i` confere XML/imprime, `d` dry-run, `p` pausa/retoma, `l` limpa a
   atividade, `q` sai. `bun run billing:start` roda os mesmos ciclos só com log em JSON (para
   rodar como serviço). Rode apenas um dos dois por vez. Acompanhe também `/reports/ml-billing` e
   `logs/ml-billing.log` por alguns dias e compare com o painel do ML.
5. Troque `ML_BILLING_INVOICE_ENABLED=true`, reinicie e acompanhe o primeiro pedido até `INVOICED`.
6. `bun run billing` abre um menu que reúne tudo: console ao vivo, faturar um envio (pelo ID do
   envio, pack ou pedido do ML, com opção de antecipar o SLA ou reprocessar uma exceção), faturar
   em lote (tudo que está pronto ou uma lista colada de IDs), dry-run e worker contínuo. Ele usa as
   mesmas travas e transições do worker e pede confirmação antes de emitir qualquer NF-e.
   A opção 6 imprime ou reimprime DANFE e etiqueta (um envio ou todos os pendentes, incluindo os que
   ainda aguardam a NF-e). Ao fim de um faturamento em lote o menu espera as NF-e serem autorizadas
   (até 3 min) e oferece imprimir; o que não fechar nesse prazo só anda com o worker/console rodando.
7. Impressoras: preencha `ML_BILLING_DANFE_PRINTER_IPP_URL` (laser que aceite PDF por IPP, ex.
   `http://IP:631/ipp/print`) e `ML_BILLING_LABEL_PRINTER_HOST` (Zebra ZPL, porta 9100). Use IP
   fixo ou reserva no DHCP para as duas. Depois ligue `ML_BILLING_PRINT_ENABLED=true` e reinicie.

> A partir de **01/01/2027** o ML compara o valor da NF-e com o valor pago pelo comprador: diferenças
> acima do limite bloqueiam a importação. Isso afeta a etapa 2 e pode exigir ajuste do valor na
> emissão da Magazord (acréscimos de parcelamento).

## Base de integração Firebird

- **Driver:** `node-firebird` conecta ao banco no servidor Nitro e no script de geração.
- **Schemas:** `shared/schemas/firebird.schema.ts` contém um schema Zod para cada tabela de usuário
  encontrada no catálogo. Os campos mantêm os nomes originais em maiúsculas do banco; campos
  anuláveis aceitam `null`. `FirebirdTableRow<'PRODUTO'>` infere o tipo de uma tabela.
- **Atualização dos schemas:** execute `bun run generate:firebird-schemas` com as variáveis
  `FIREBIRD_*` configuradas no ambiente. O script lê apenas os catálogos de sistema (não registros
  de negócio) e exclui tabelas de sistema e views.
- **Contratos TypeScript:** `shared/types/firebird.ts` define configuração de conexão,
  valores/parâmetros SQL, resultados, metadados de tabelas/índices/chaves estrangeiras e
  procedures, transações e erros.
- **Configuração privada do servidor:** `FIREBIRD_HOST`, `FIREBIRD_PORT`,
  `FIREBIRD_DATABASE`, `FIREBIRD_USER`, `FIREBIRD_PASSWORD`, `FIREBIRD_ROLE` e
  `FIREBIRD_CHARSET` são carregados pelo `runtimeConfig.firebird`. Não os mova para
  `runtimeConfig.public`, nem inclua valores reais em arquivos versionados.
- **Inventário atual:** o banco consultado expõe 385 tabelas de usuário com 8.451 colunas. As
  validações são baseadas nos tipos e nulabilidade reportados pelo catálogo Firebird; constraints
  entre linhas, regras de negócio e tabelas futuras precisam ser validadas separadamente.
- **Acesso de rede:** o host Firebird precisa estar acessível a partir do runtime Nitro. Em deploy
  serverless, valide conectividade e disponibilidade do arquivo do banco no ambiente de execução
  antes de implementar operações.

## Cadastro de Lead — Landing Page de Redes

- **Página pública:** `/lp/redes-de-futebol`; não exige autenticação.
- A rota define title, description, keywords, robots, canonical, Open Graph e Twitter Card em português; parâmetros de incorporação e campanha não entram na URL canônica.
- A página não renderiza cabeçalho nem rodapé para ser incorporada ao site principal. Inclui FAQ de medidas, recuos, malhas, materiais, fabricação e envio.
- O seletor de malha aceita 10, 12, 13, 15 e 16 cm; a opção 15 × 15 cm é indicada no FAQ para futebol society / suíço.
- **Web Component:** `GET /web-components/redes-de-futebol.js`, gerado pelo comando `bun run build:web-component`. Ele carrega a landing inteira (hero, destaques, formulário e FAQ) dentro do iframe e ajusta sua altura conforme o conteúdo. Para incorporar:

  ```html
  <redes-de-futebol></redes-de-futebol>
  <script src="https://SEU-DOMINIO/web-components/redes-de-futebol.js"></script>
  ```

  Para servir o bundle em CDN separada, configure `base-url` no elemento com a origem do serviço.
  Como todas as landing pages são incorporadas por iframe, CTAs para seções internas devem pedir ao
  componente, via `postMessage`, que role a página hospedeira; não dependa de âncoras dentro do
  iframe. O componente valida a origem e o iframe remetente antes de rolar. Consulte
  [`docs/UI-PATTERNS.md`](./UI-PATTERNS.md) para o padrão obrigatório.

- **Endpoint:** `POST /api/public/landing-leads`, chamado pelo formulário na landing incorporada ou acessada diretamente.
- **Validação:** `shared/schemas/landing-page-lead.schema.ts` valida os campos no navegador e novamente no Nitro. Um honeypot simples rejeita envios automatizados que preencham o campo oculto.
- **Banco:** migração `20261020174130_create_landing_page_leads.sql` cria `public.landing_page_leads`, habilita RLS, revoga escrita pública e permite leitura apenas a usuários com `app_metadata.role = 'admin'`. A escrita usa a service role exclusivamente no servidor.
- **Conversão:** após a inserção no banco, o cliente abre o WhatsApp `+55 47 9215-4477` com uma mensagem formatada com o nome da pessoa, medidas e especificações do pedido; o protocolo não é incluído na mensagem. Se a persistência falhar, o formulário informa o erro e não redireciona.
- **Privacidade e deploy:** o formulário registra consentimento, domínio de referência e UTMs. O Web Component encaminha as UTMs da página hospedeira para o iframe. Configure `NUXT_SUPABASE_SECRET_KEY` (ou `NUXT_SUPABASE_SERVICE_KEY` para uma chave legada `service_role`) somente como segredo de servidor. Não use a chave pública `SUPABASE_KEY` nessa configuração. Antes de campanha pública, defina uma política de retenção de leads e proteção contra abuso compatível com a infraestrutura de deploy.

---

## 2. Webhook: Pedido Registrado (Magazord ➔ Discord)

- **Arquivo fonte:** [`server/api/webhook/pedido-registrado.post.ts`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/api/webhook/pedido-registrado.post.ts)
- **Endpoint:** `POST /api/webhook/pedido-registrado`
- **Origem da chamada:** Disparado pelos servidores da Magazord quando uma nova venda é concluída na loja ou marketplace.
- **Autenticação:** Atualmente não há validação de token ou assinatura HMAC no endpoint.
  > _TODO: confirmar com o time se a Magazord oferece headers de autorização ou token secreto para proteção contra chamadas não autorizadas._

### Payload Esperado

O endpoint aceita o payload enviado diretamente na raiz do JSON ou envelopado sob a propriedade `payload`:

```ts
MagazordPedidoPayload | { payload: MagazordPedidoPayload }
```

**Campos principais processados:**

- `codigo`: Código público do pedido (ex: `"11997"`).
- `origem`: Canal de origem (`1`: site, `2`: marketplace, `3`: manual). A origem aparece explicitamente no título e nos campos do embed; pedidos manuais não são apresentados como e-commerce.
- `dataHora`: Data e hora da compra (formato Magazord normalizado por `parseMagazordDate`).
- `pedidoSituacao`: ID numérico do status do pedido (mapeado para cor do Discord por `getStatusColor`).
- `pedidoSituacaoDescricao`: Descrição legível do status.
- `pessoaNome`: Nome do cliente (processado por `getFirstName` para privacidade).
- `bairro`, `cidadeNome`, `estadoSigla`: Destino simplificado.
- `formaPagamentoNome`, `condicaoPagamentoNome`, `condicaoPagamentoParcelas`: Dados do checkout.
- `valorProduto`, `valorFrete`, `valorDesconto`, `valorTotal`, `valorTotalFinal`: Totais monetários formatados por `formatCurrency`.
- `marketplaceNome`, `lojaMarketplaceNome`, `lojaNome`: Identificação do canal de venda.
- `codigoVendedor`: Identificação do vendedor em pedidos manuais.
- `codigoMarketplace`: Referência do pedido original em pedidos de marketplace.
- `pedidoTrackingSource`: Fonte de tráfego em pedidos do site, quando informada.
- `valorAcrescimo`, `valorPresente`: Componentes adicionais exibidos no fechamento.
- `arrayPedidoRastreio[0]`:
  - `valorFreteTransportadora`: Custo real cobrado pela transportadora.
  - `pedidoItem[]`: Lista de produtos (`quantidade`, `produtoNome`, `descricao`, `valorItem`).

### Lógica de Inteligência de Negócio (`generateInsights`)

O sistema analisa os dados financeiros e operacionais do pedido e monta um bloco analítico no Discord:

1. **Subsídio de Frete:** Alerta se a loja absorveu o frete (`valorFrete = 0` e `valorFreteTransportadora > 0`).
2. **Frete Deficitário:** Alerta se o valor pago pelo cliente for inferior ao custo real da etiqueta da transportadora.
3. **Desconto Agressivo:** Emite alerta se o desconto for superior a **15%** do valor dos produtos.
4. **Cupom de Desconto:** Registra qual cupom garantiu a conversão.
5. **Volume de Carrinho:** Identifica pedidos de apenas 1 item (oportunidade de cross-sell) ou cestas robustas ($\ge 4$ itens).
6. **Pagamento e liquidez:** Destaca vendas via PIX (liquidez imediata) ou compras em $\ge 6\times$ (atenção a custos de antecipação).
7. **Atribuição:** Mostra a fonte de tráfego em pedidos do site e o vendedor em pedidos manuais, quando esses dados existem no payload.

> Os alertas usam somente os dados recebidos no webhook. A ausência de alertas não significa que a margem foi analisada ou que o pedido é necessariamente saudável; o payload não inclui, por exemplo, o custo dos produtos.

### Efeitos Colaterais & Notificação no Discord

- Despacha um embed HTTP POST via `$fetch` para a URL configurada em `DISCORD_WEBHOOK_NOVOS_PEDIDOS`.
- Campos formatados e protegidos com `truncate()` para respeitar o limite estrito de 1024 caracteres da API do Discord.

### Respostas HTTP e Tratamento de Erro

- `200 OK`: `{ success: true, message: 'Webhook do pedido #... encaminhado com sucesso.' }`
- `400 Bad Request`: Payload ausente ou sem o campo `codigo`.
- `500 Internal Server Error`: Variável `DISCORD_WEBHOOK_NOVOS_PEDIDOS` não configurada no `runtimeConfig`.
- `502 Bad Gateway`: Erro ao contatar a API do Discord.

### Teste Local via cURL

```bash
curl -X POST http://localhost:3000/api/webhook/pedido-registrado \
  -H "Content-Type: application/json" \
  -d '{
    "codigo": "TEST-1001",
    "dataHora": "2026-10-19 09:00:00-03",
    "pedidoSituacao": 4,
    "pedidoSituacaoDescricao": "Aprovado",
    "pessoaNome": "Alessandro Silva",
    "bairro": "Centro",
    "cidadeNome": "São Paulo",
    "estadoSigla": "SP",
    "formaPagamentoNome": "PIX",
    "condicaoPagamentoParcelas": 1,
    "valorProduto": "250.00",
    "valorFrete": "0.00",
    "valorDesconto": "0.00",
    "valorTotal": "250.00",
    "arrayPedidoRastreio": [
      {
        "valorFreteTransportadora": "22.50",
        "pedidoItem": [
          { "quantidade": 1, "produtoNome": "Camisa Oficial FGR", "valorItem": "250.00" }
        ]
      }
    ]
  }'
```

---

## 3. Webhook: Pedido Alterado / Status (Magazord ➔ Discord)

- **Arquivo fonte:** [`server/api/webhook/pedido-alterado.post.ts`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/api/webhook/pedido-alterado.post.ts)
- **Endpoint:** `POST /api/webhook/pedido-alterado`
- **Origem da chamada:** Disparado pela Magazord sempre que a situação de um pedido avança ou muda (ex: aprovado, faturado, em transporte, entregue, cancelado).
- **Autenticação:** Aberta _(TODO: confirmar com o time)_.
- **Efeito colateral:** Dispara embed no canal de atualizações do Discord (`DISCORD_WEBHOOK_ATUALIZACOES`).

### Campos Processados

- `codigo`: Código do pedido.
- `pedidoSituacaoDescricao` / `pedidoSituacaoDescricaoDetalhada`: Novo status.
- `pessoaNome`: Primeiro nome do comprador.
- `arrayPedidoRastreio[0]`: Extrai `codigoRastreio`, link de acompanhamento e nome da transportadora. Se houver link, formata como Markdown clicável.
- `valorTotalFinal` ou `valorTotal`: Valor final da transação.

### Teste Local via cURL

```bash
curl -X POST http://localhost:3000/api/webhook/pedido-alterado \
  -H "Content-Type: application/json" \
  -d '{
    "codigo": "TEST-1001",
    "dataHora": "2026-10-19 10:15:00-03",
    "pedidoSituacao": 7,
    "pedidoSituacaoDescricao": "Transporte",
    "pedidoSituacaoDescricaoDetalhada": "Mercadoria despachada na transportadora",
    "pessoaNome": "Alessandro Silva",
    "valorTotal": "250.00",
    "arrayPedidoRastreio": [
      {
        "codigoRastreio": "QB123456789BR",
        "link": "https://rastreamento.correios.com.br",
        "transportadoraNome": "Correios Sedex"
      }
    ]
  }'
```

---

## 4. Cron Job: Verificação de Estoque Mínimo (`check-stock`)

- **Arquivo fonte oficial:** [`server/api/cron/check-stock.get.ts`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/api/cron/check-stock.get.ts) (com re-export de compatibilidade em `app/server/api/cron/check-stock.ts`).
- **Rota configurada no Vercel:** `/api/cron/check-stock`
- **Agendamento:** `0 10 * * *` (uma vez ao dia, às 07:00 no horário de Brasília/UTC-3; o Vercel Cron usa UTC) definido em [vercel.json](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/vercel.json).
- **Chamador:** Vercel Cron Scheduler via requisição HTTP `GET`.
- **Autenticação:** A Vercel envia o cabeçalho `Authorization: Bearer <CRON_SECRET>`.
  > _TODO: confirmar com o time a adição da validação do header `CRON_SECRET` para impedir que terceiros invoquem o endpoint manualmente._
- **Webhook de Destino:** `DISCORD_WEBHOOK_ESTOQUE_BAIXO` (configurado em `runtimeConfig.discord.estoque_baixo`).

### Fluxo de Execução

1. **Acesso ao Banco via Supabase:**
   - Instancia o cliente com `serverSupabaseServiceRole(event)`.
   - Lê todos os monitores ativos na tabela `stock_monitors`:
     ```ts
     const { data: monitors } = await supabase
       .from('stock_monitors')
       .select('*')
       .eq('is_active', true)
     ```
2. **Consulta de Estoque Real no Magazord:**
   - Para cada monitor, invoca [`processMonitorCheck()`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/utils/stock-service.ts) que consulta [`fetchMagazordStock(monitor.sku, monitor.sku_type)`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/utils/stock-service.ts).
   - Consulta `GET /api/v1/listEstoque`, filtrando por `produto` para variação e `produtoPai` para produto pai (`sku_type`).
   - Soma `quantidadeDisponivelVenda` de todas as páginas (até 100 itens por chamada) para obter o saldo disponível total.
   - A chamada usa HTTP Basic Auth com Base64 de `token:senha` e exige HTTPS; falhas de configuração ou consulta não são substituídas por valores simulados.
   - Referência: [Documentação Magazord — Consulta de Estoque](https://docs.api.magazord.com.br/api/list-estoque/).
3. **Avaliação da Condição e Alerta:**
   - Se `currentStock <= monitor.min_quantity`, dispara [`sendStockDiscordAlert()`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/utils/stock-service.ts).
   - Atualiza `current_stock`, `last_checked_at` e `last_alerted_at` no Supabase.

### Verificação Sob Demanda no Painel Web

- **Endpoint:** `POST /api/inventory/check-single` ([`server/api/inventory/check-single.post.ts`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/server/api/inventory/check-single.post.ts))
- Permite que o operador force a checagem imediata de um SKU no painel clicando em "Verificar", disparando o alerta no Discord se o estoque estiver baixo e atualizando a linha da tabela em tempo real sem esperar o próximo ciclo do cron.

---

### Busca do Nome do Produto por SKU

- **Endpoint:** `GET /api/inventory/product-by-sku`
- **Autenticação:** Sessão ativa do Supabase.
- **Credenciais:** `MAGAZORD_API_URL`, `MAGAZORD_API_TOKEN` e `MAGAZORD_API_PASSWORD`, mantidas exclusivamente no servidor.
- **Autorização Magazord:** Todas as chamadas REST devem enviar `Authorization: Basic ${base64(token + ':' + senha)}` e usar HTTPS. O cabeçalho é gerado no servidor e nunca deve ser registrado em logs.
- **Consulta de variação:** `/v3/produtos/derivacao/{sku}/detail`.
- **Consulta de produto pai:** `/v2/site/produto/{codigoProduto}`.
- A resposta fornece o nome obtido diretamente da Magazord para o formulário de novo monitoramento. SKUs inexistentes retornam `404`; falhas de autenticação e comunicação com a API são expostas como erros sem retornar credenciais ao cliente.

## 5. Rastreamento de Frete no E-commerce (Storefront)

- **Arquivo fonte:** [`public/track-shipping-request.js`](file:///c:/Users/marke/OneDrive/Desktop/ale/fgr-webservice/public/track-shipping-request.js)
- **Local de execução:** No navegador do cliente final, dentro da vitrine/carrinho da loja virtual Magazord.
- **Funcionamento:**
  1. Sobrescreve `window.fetch` e `XMLHttpRequest.prototype.open / send`.
  2. Monitora chamadas cuja URL contenha `checkout/cart?operation=calculaFreteProduto`.
  3. Ao interceptar o cálculo de frete, analisa todas as agências e serviços retornados para descobrir a opção de frete de menor custo.
  4. Extrai os dados do produto ativo inspecionando o `window.dataLayer` (evento `view_item` nativo).
  5. Realiza o push para o `dataLayer` do Google Analytics 4 com o evento estruturado `calculate_shipping`:
     ```js
     window.dataLayer.push({
       event: 'calculate_shipping',
       shipping_cost: menorValor,
       currency: 'BRL',
       postal_code: cepFinal,
       sku: skuProduto,
       product_name: nomeProduto,
       product_category: categoriaProduto,
       product_price: precoProduto,
       carrier: transportadora,
       delivery_days: prazoDias,
     })
     ```
