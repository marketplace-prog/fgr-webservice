import { ML_BILLING_STATUS as WS, type MlBillingShipmentRow } from '../../shared/types/ml-billing'
import { billingDb, dbError, logEvent, transition } from './db'

/**
 * Ações manuais do menu de faturamento (scripts/ml-billing.ts).
 * Todas passam pelas mesmas transições validadas do fluxo automático.
 */

/** Busca envios pelo ID do envio, do pack ou de um dos pedidos do Mercado Livre. */
export async function findShipmentRows(mlId: string): Promise<MlBillingShipmentRow[]> {
  if (!/^\d+$/.test(mlId)) return []
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .or(`ml_shipment_id.eq.${mlId},ml_pack_id.eq.${mlId},ml_order_ids.cs.{${mlId}}`)
    .order('created_at', { ascending: true })
  if (error) throw dbError('buscar envio', error)
  return data
}

export async function reloadShipment(id: number): Promise<MlBillingShipmentRow | null> {
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .eq('id', id)
    .maybeSingle()
  if (error) throw dbError('recarregar envio', error)
  return data
}

/** Statuses que o operador pode liberar manualmente para faturamento imediato. */
export const MANUAL_RELEASABLE = [WS.PENDING_SLA, WS.ERROR_MANUAL] as const

/**
 * Move um envio em PENDING_SLA (antecipar o SLA) ou ERROR_MANUAL (reprocessar
 * depois de corrigido) de volta ao fluxo. Exceção com NF-e já emitida volta para
 * INVOICED (confere o XML e imprime), nunca para faturar de novo.
 * Retorna false se o status mudou no meio.
 */
export async function releaseForInvoicing(row: MlBillingShipmentRow): Promise<boolean> {
  const from = row.workflow_status
  if (from !== WS.PENDING_SLA && from !== WS.ERROR_MANUAL) return false
  const to = from === WS.ERROR_MANUAL && row.nfe_chave ? WS.INVOICED : WS.READY_TO_INVOICE
  const ok = await transition(row.id, from, to, {
    attempts: 0,
    next_attempt_at: null,
    last_error: null,
  })
  if (ok) {
    const msg =
      from === WS.PENDING_SLA
        ? 'Faturamento antecipado manualmente pelo console (SLA ainda não vencido)'
        : to === WS.INVOICED
          ? 'Reprocessamento manual pelo console (NF-e já emitida: volta para conferência/impressão)'
          : 'Reprocessamento manual pelo console'
    await logEvent(row.ml_shipment_id, 'MANUAL_RETRY', msg)
  }
  return ok
}

/** Encerra uma exceção de impressão depois que o operador reimprimiu o que faltava. */
export async function markPrintedManually(row: MlBillingShipmentRow): Promise<boolean> {
  if (row.workflow_status !== WS.ERROR_MANUAL || !row.nfe_chave) return false
  const ok = await transition(row.id, WS.ERROR_MANUAL, WS.PRINTED, {
    printed_at: new Date().toISOString(),
    last_error: null,
    next_attempt_at: null,
  })
  if (ok) await logEvent(row.ml_shipment_id, WS.PRINTED, 'Marcado como impresso manualmente')
  return ok
}
