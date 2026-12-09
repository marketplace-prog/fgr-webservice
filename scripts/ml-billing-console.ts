/**
 * Console interativo do worker de faturamento ML -> Magazord.
 *   bun run billing:console
 * Roda os mesmos ciclos do `billing:start` e mostra, ao vivo, o estado dos ciclos,
 * a fila no Supabase, a validade do token do ML e a atividade recente.
 * Atalhos: [c] capturar agora, [f] faturar agora, [i] conferir XML/imprimir, [d] dry-run, [p] pausar, [l] limpar, [q] sair.
 */
import { ML_BILLING_STATUS as WS, type MlBillingStatus } from '../shared/types/ml-billing'
import { loadMlBillingConfig } from '../server/ml-billing/config'
import {
  renderConsole,
  summarizeFulfillment,
  summarizeIngest,
  summarizeInvoice,
  type ConsoleQueueRow,
  type ConsoleState,
} from '../server/ml-billing/console-view'
import { billingDb } from '../server/ml-billing/db'
import { runFulfillmentCycle, type FulfillmentCycleResult } from '../server/ml-billing/fulfillment'
import { runIngest, type IngestResult } from '../server/ml-billing/ingest'
import { runInvoiceCycle, type InvoiceCycleResult } from '../server/ml-billing/invoice'
import { errorMessage, logger, setLogSink, type LogEntry } from '../server/ml-billing/logger'
import { createLoop, type LoopController } from '../server/ml-billing/runner'

if (!process.stdout.isTTY || !process.stdin.isTTY) {
  process.stderr.write(
    'O console interativo precisa de um terminal. Use "bun run billing:start".\n',
  )
  process.exit(1)
}

const config = loadMlBillingConfig()
const out = process.stdout
let renderQueued = false

// --- Atividade ---------------------------------------------------------------------

const MAX_ACTIVITY = 300
let activity: LogEntry[] = []
setLogSink((entry) => {
  activity.push(entry)
  if (activity.length > MAX_ACTIVITY) activity = activity.slice(-MAX_ACTIVITY)
  scheduleRender()
})

// --- Dados do Supabase ---------------------------------------------------------------

const QUEUE_STATUSES: MlBillingStatus[] = [
  WS.ERROR_MANUAL,
  WS.READY_TO_INVOICE,
  WS.INVOICING,
  WS.AWAITING_NFE,
  WS.READY_TO_PRINT,
  WS.XML_SENT,
  WS.INVOICED,
  WS.PENDING_SLA,
]
const QUEUE_PRIORITY = new Map(QUEUE_STATUSES.map((s, i) => [s as string, i]))

let counts: ConsoleState['counts'] = null
let queue: ConsoleQueueRow[] = []
let tokenExpiresAt: Date | null = null
let sellerNickname: string | null = null
let dbError: string | null = null
let refreshing = false

async function refreshData() {
  if (refreshing) return
  refreshing = true
  try {
    const db = billingDb()
    const [countRows, queueRes, connRes] = await Promise.all([
      Promise.all(
        Object.values(WS).map(async (status) => {
          const { count, error } = await db
            .from('ml_billing_shipments')
            .select('id', { count: 'exact', head: true })
            .eq('workflow_status', status)
          if (error) throw new Error(error.message)
          return [status, count ?? 0] as const
        }),
      ),
      db
        .from('ml_billing_shipments')
        .select(
          'ml_shipment_id, workflow_status, sla_expected_date, mz_codigo_pedido, attempts, last_error, dry_run_result',
        )
        .in('workflow_status', QUEUE_STATUSES)
        .order('updated_at', { ascending: false })
        .limit(30),
      // só a validade e o apelido: nunca leia os tokens aqui
      db
        .from('ml_connections')
        .select('nickname, expires_at')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ])
    if (queueRes.error) throw new Error(queueRes.error.message)
    counts = Object.fromEntries(countRows)
    queue = queueRes.data
      .map((r) => ({
        shipmentId: r.ml_shipment_id,
        status: r.workflow_status,
        slaExpectedDate: r.sla_expected_date,
        mzCodigoPedido: r.mz_codigo_pedido,
        attempts: r.attempts,
        detail: r.last_error ?? r.dry_run_result,
      }))
      .sort((a, b) => (QUEUE_PRIORITY.get(a.status) ?? 99) - (QUEUE_PRIORITY.get(b.status) ?? 99))
    if (!connRes.error && connRes.data) {
      tokenExpiresAt = new Date(connRes.data.expires_at)
      sellerNickname = connRes.data.nickname
    }
    dbError = null
  } catch (e) {
    dbError = errorMessage(e)
  } finally {
    refreshing = false
    scheduleRender()
  }
}

// --- Ciclos --------------------------------------------------------------------------

const afterCycle =
  <T>(fn: () => Promise<T>) =>
  async () => {
    try {
      return await fn()
    } finally {
      void refreshData()
    }
  }

const loops: { controller: LoopController; label: string; summarize: (r: unknown) => string }[] = [
  {
    label: 'Captura',
    controller: createLoop(
      'ingest',
      config.ML_BILLING_INGEST_INTERVAL_SECONDS * 1000,
      afterCycle(() => runIngest()),
    ),
    summarize: (r) => summarizeIngest(r as IngestResult),
  },
  {
    label: 'Faturamento',
    controller: createLoop(
      'invoice',
      config.ML_BILLING_INVOICE_INTERVAL_SECONDS * 1000,
      afterCycle(() => runInvoiceCycle()),
    ),
    summarize: (r) => summarizeInvoice(r as InvoiceCycleResult),
  },
  {
    label: 'Impressão',
    controller: createLoop(
      'fulfillment',
      config.ML_BILLING_FULFILLMENT_INTERVAL_SECONDS * 1000,
      afterCycle(() => runFulfillmentCycle()),
    ),
    summarize: (r) => summarizeFulfillment(r as FulfillmentCycleResult),
  },
]

let busy: string | null = null
let paused = false

async function dryRun() {
  if (busy) return
  busy = 'Dry-run em andamento: consultando ML sem gravar nada…'
  scheduleRender()
  try {
    const result = await runIngest({ dryRun: true })
    logger.info({}, `Dry-run: ${summarizeIngest(result)}`)
    for (const row of result.report.filter((r) => r.decision === 'READY_TO_INVOICE')) {
      logger.info(
        { envio: row.shipmentId, pedidos: row.orderIds.join(',') },
        'Dry-run: seria faturado hoje',
      )
    }
  } catch (e) {
    logger.error({ err: errorMessage(e) }, 'Dry-run falhou')
  } finally {
    busy = null
    scheduleRender()
  }
}

// --- Tela ----------------------------------------------------------------------------

function render() {
  renderQueued = false
  const state: ConsoleState = {
    now: new Date(),
    invoiceEnabled: config.ML_BILLING_INVOICE_ENABLED,
    printEnabled: config.ML_BILLING_PRINT_ENABLED,
    alertsConfigured: Boolean(config.ML_BILLING_ALERT_WEBHOOK_URL),
    sellerNickname,
    tokenExpiresAt,
    loops: loops.map(({ controller, label, summarize }) => ({
      label,
      running: controller.state.running,
      paused: controller.state.paused,
      lastFinishedAt: controller.state.lastFinishedAt,
      lastError: controller.state.lastError,
      summary:
        controller.state.lastResult === undefined ? null : summarize(controller.state.lastResult),
      nextRunAt: controller.state.nextRunAt,
    })),
    counts,
    queue,
    activity,
    dbError,
    busy,
  }
  const lines = renderConsole(state, out.columns ?? 100, out.rows ?? 30)
  // volta ao topo e reescreve cada linha limpando o resto (sem piscar a tela)
  out.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join('\n')}\x1b[J`)
}

function scheduleRender() {
  if (renderQueued) return
  renderQueued = true
  setTimeout(render, 50)
}

// --- Entrada e encerramento ----------------------------------------------------------

let closing = false
function shutdown() {
  if (closing) return
  closing = true
  loops.forEach(({ controller }) => controller.stop())
  clearInterval(clockTimer)
  clearInterval(dataTimer)
  setLogSink(null)
  if (process.stdin.isTTY) process.stdin.setRawMode(false)
  out.write('\x1b[?25h\x1b[?1049l') // mostra o cursor e sai da tela alternativa
  process.stdout.write('Console do faturamento encerrado.\n')
  process.exit(0)
}

process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (key: string) => {
  switch (key.toLowerCase()) {
    case 'q':
    case '\u0003': // Ctrl+C
      shutdown()
      break
    case 'c':
      logger.info({}, 'Captura disparada manualmente')
      void loops[0]!.controller.runNow()
      break
    case 'f':
      logger.info({}, 'Faturamento disparado manualmente')
      void loops[1]!.controller.runNow()
      break
    case 'i':
      logger.info({}, 'Conferência de XML e impressão disparadas manualmente')
      void loops[2]!.controller.runNow()
      break
    case 'd':
      void dryRun()
      break
    case 'p':
      paused = !paused
      loops.forEach(({ controller }) => controller.setPaused(paused))
      logger.warn(
        {},
        paused ? 'Ciclos pausados (c/f ainda executam sob demanda)' : 'Ciclos retomados',
      )
      break
    case 'l':
      activity = []
      break
  }
  scheduleRender()
})
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
out.on('resize', scheduleRender)

out.write('\x1b[?1049h\x1b[?25l\x1b[2J') // tela alternativa, esconde o cursor
if (!config.ML_BILLING_INVOICE_ENABLED) {
  logger.warn({}, 'Modo seguro: nenhuma NF-e será emitida (só validação na Magazord)')
}
const clockTimer = setInterval(render, 1000)
const dataTimer = setInterval(() => void refreshData(), 5000)
void refreshData()
render()
