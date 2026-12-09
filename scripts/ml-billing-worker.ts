/**
 * Worker local da automação de faturamento Mercado Livre -> Magazord.
 *   bun run billing:start
 * Roda em processo contínuo (não na Vercel). Lê/grava a fila no Supabase.
 */
import { loadMlBillingConfig } from '../server/ml-billing/config'
import { runFulfillmentCycle } from '../server/ml-billing/fulfillment'
import { runIngest } from '../server/ml-billing/ingest'
import { runInvoiceCycle } from '../server/ml-billing/invoice'
import { logger } from '../server/ml-billing/logger'
import { startLoop } from '../server/ml-billing/runner'

const config = loadMlBillingConfig()

if (!config.ML_BILLING_INVOICE_ENABLED) {
  logger.warn(
    {},
    'ML_BILLING_INVOICE_ENABLED=false: modo seguro, nenhuma NF-e será emitida (só validação).',
  )
}

if (!config.ML_BILLING_PRINT_ENABLED) {
  logger.warn(
    {},
    'ML_BILLING_PRINT_ENABLED=false: envios ficam em "Pronto para imprimir" (imprima pelo menu).',
  )
}

const stops = [
  startLoop('ingest', config.ML_BILLING_INGEST_INTERVAL_SECONDS * 1000, () => runIngest()),
  startLoop('invoice', config.ML_BILLING_INVOICE_INTERVAL_SECONDS * 1000, () => runInvoiceCycle()),
  startLoop('fulfillment', config.ML_BILLING_FULFILLMENT_INTERVAL_SECONDS * 1000, () =>
    runFulfillmentCycle(),
  ),
]

function shutdown(signal: string) {
  logger.info({ signal }, 'Encerrando')
  stops.forEach((stop) => stop())
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
