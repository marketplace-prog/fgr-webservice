/* eslint-disable no-console -- saída de linha de comando */
/**
 * Mostra o que a ingestão faria agora, sem gravar nada e sem chamar a Magazord.
 *   bun run billing:dry-run
 */
import { loadMlBillingConfig } from '../server/ml-billing/config'
import { runIngest } from '../server/ml-billing/ingest'
import { mlBillingLocalDate } from '../shared/utils/ml-billing'

const config = loadMlBillingConfig()
const fmt = (iso: string | null) => (iso ? mlBillingLocalDate(new Date(iso)) : '-')

try {
  const { ordersFound, shipmentsChecked, report } = await runIngest({ dryRun: true })
  console.log(
    `\nPedidos pagos nos últimos ${config.ML_BILLING_LOOKBACK_DAYS} dias: ${ordersFound} | envios avaliados: ${shipmentsChecked}\n`,
  )
  for (const decision of ['READY_TO_INVOICE', 'PENDING_SLA', 'WAIT', 'SKIP'] as const) {
    const rows = report.filter((r) => r.decision === decision)
    if (!rows.length) continue
    console.log(`== ${decision} (${rows.length}) ==`)
    console.table(
      rows.map((r) => ({
        envio: r.shipmentId,
        pack: r.packId ?? '-',
        pedidos: r.orderIds.join(','),
        logistica: r.logisticType ?? '-',
        status: r.mlStatus,
        despacho: fmt(r.expectedDate),
        motivo: r.reason ?? '',
      })),
    )
  }
  console.log('READY_TO_INVOICE = seria faturado hoje. Nada foi gravado.\n')
} catch (e) {
  console.error('\nErro:', e instanceof Error ? e.message : e)
  process.exitCode = 1
}
