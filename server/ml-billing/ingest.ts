import {
  ML_BILLING_STATUS as WS,
  type MlBillingMlShipment,
  type MlBillingShipmentGroup,
  type MlBillingStatus,
} from '../../shared/types/ml-billing'
import {
  ML_BILLING_REEVALUABLE,
  evaluateShipment,
  groupOrdersByShipment,
  isMlBillingStatus,
  logisticTypeOf,
  slaDecision,
} from '../../shared/utils/ml-billing'
import type { Database } from '../../shared/types/database.types'
import { loadMlBillingConfig } from './config'
import { billingDb, dbError, logEvent } from './db'
import { errorMessage, logger } from './logger'
import { getSellerId, getShipment, getSla, searchPaidOrders } from './mercadolivre'

type ShipmentInsert = Database['public']['Tables']['ml_billing_shipments']['Insert']

export interface IngestReportRow {
  shipmentId: string
  packId: string | null
  orderIds: string[]
  logisticType: string | null
  mlStatus: string
  decision: 'READY_TO_INVOICE' | 'PENDING_SLA' | 'SKIP' | 'WAIT'
  reason?: string
  expectedDate: string | null
}

export interface IngestResult {
  ordersFound: number
  shipmentsChecked: number
  report: IngestReportRow[]
}

function shipmentFields(s: MlBillingMlShipment) {
  return { logistic_type: logisticTypeOf(s), ml_status: s.status, ml_substatus: s.substatus }
}

/**
 * Busca pedidos pagos recentes, consolida por envio e decide quem entra no
 * fluxo de faturamento. Idempotente: a chave é o ml_shipment_id e só linhas em
 * PENDING_SLA/READY_TO_INVOICE são reavaliadas.
 * Com dryRun = true não grava nada (só devolve o relatório).
 */
export async function runIngest({ dryRun = false } = {}): Promise<IngestResult> {
  const config = loadMlBillingConfig()
  const db = billingDb()
  const now = new Date()
  const sellerId = await getSellerId()
  const from = new Date(now.getTime() - config.ML_BILLING_LOOKBACK_DAYS * 86_400_000)
  const orders = await searchPaidOrders(sellerId, from)
  const groups = new Map(groupOrdersByShipment(orders).map((g) => [g.shipmentId, g]))

  // Linhas antigas ainda aguardando SLA também são reavaliadas, mesmo fora da janela de busca.
  const { data: pending, error: pendingError } = await db
    .from('ml_billing_shipments')
    .select('ml_shipment_id, ml_pack_id, ml_order_ids')
    .in('workflow_status', ML_BILLING_REEVALUABLE)
  if (pendingError) throw dbError('pendentes', pendingError)
  for (const row of pending) {
    if (!groups.has(row.ml_shipment_id)) {
      groups.set(row.ml_shipment_id, {
        shipmentId: row.ml_shipment_id,
        packId: row.ml_pack_id,
        orderIds: row.ml_order_ids,
      })
    }
  }

  const existing = new Map<string, MlBillingStatus>()
  const ids = [...groups.keys()]
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db
      .from('ml_billing_shipments')
      .select('ml_shipment_id, workflow_status')
      .in('ml_shipment_id', ids.slice(i, i + 200))
    if (error) throw dbError('existentes', error)
    for (const r of data) {
      if (isMlBillingStatus(r.workflow_status)) existing.set(r.ml_shipment_id, r.workflow_status)
    }
  }

  const report: IngestReportRow[] = []
  let checked = 0

  for (const g of groups.values()) {
    const current = existing.get(g.shipmentId)
    if (current && !ML_BILLING_REEVALUABLE.includes(current)) continue // em andamento ou finalizado

    try {
      checked++
      report.push(await evaluateGroup(g, current, now, dryRun))
    } catch (e) {
      logger.error({ shipmentId: g.shipmentId, err: errorMessage(e) }, 'Falha ao avaliar envio')
    }
  }

  logger.info(
    { orders: orders.length, shipments: groups.size, checked, dryRun },
    'Ingestão concluída',
  )
  return { ordersFound: orders.length, shipmentsChecked: checked, report }
}

async function evaluateGroup(
  g: MlBillingShipmentGroup,
  current: MlBillingStatus | undefined,
  now: Date,
  dryRun: boolean,
): Promise<IngestReportRow> {
  const config = loadMlBillingConfig()
  const shipment = await getShipment(g.shipmentId)
  const decision = evaluateShipment(shipment, config.ML_BILLING_LOGISTIC_TYPES)
  const base = {
    shipmentId: g.shipmentId,
    packId: g.packId,
    orderIds: g.orderIds,
    logisticType: logisticTypeOf(shipment),
    mlStatus: `${shipment.status}/${shipment.substatus ?? '-'}`,
  }

  if (decision.kind === 'wait') {
    return { ...base, decision: 'WAIT', reason: decision.reason, expectedDate: null }
  }

  if (decision.kind === 'skip') {
    if (!dryRun) {
      const data = { ...shipmentFields(shipment), last_error: decision.reason }
      if (current) {
        const { error } = await billingDb()
          .from('ml_billing_shipments')
          .update({ ...data, workflow_status: WS.SKIPPED })
          .eq('ml_shipment_id', g.shipmentId)
          .in('workflow_status', ML_BILLING_REEVALUABLE)
        if (error) throw dbError('skip', error)
        await logEvent(g.shipmentId, WS.SKIPPED, decision.reason)
      } else {
        // grava como SKIPPED para não consultar de novo a cada ciclo
        await insertIgnoringDuplicate({
          ml_shipment_id: g.shipmentId,
          ml_pack_id: g.packId,
          ml_order_ids: g.orderIds,
          workflow_status: WS.SKIPPED,
          ...data,
        })
      }
    }
    return { ...base, decision: 'SKIP', reason: decision.reason, expectedDate: null }
  }

  // elegível: decide pelo SLA de despacho
  const sla = await getSla(g.shipmentId)
  const { due, expectedDate } = slaDecision(sla, now)
  const target = due ? WS.READY_TO_INVOICE : WS.PENDING_SLA
  const expectedIso = expectedDate?.toISOString() ?? null

  if (!dryRun) {
    const data = {
      ...shipmentFields(shipment),
      ml_pack_id: g.packId,
      ml_order_ids: g.orderIds,
      sla_expected_date: expectedIso,
      sla_status: sla?.status ?? null,
    }
    if (current) {
      const { data: updated, error } = await billingDb()
        .from('ml_billing_shipments')
        .update({ ...data, workflow_status: target })
        .eq('ml_shipment_id', g.shipmentId)
        .in('workflow_status', ML_BILLING_REEVALUABLE)
        .select('id')
      if (error) throw dbError('reavaliação', error)
      if (updated.length && current !== target) {
        await logEvent(g.shipmentId, target, `SLA ${expectedIso ?? 'n/d'}`)
      }
    } else {
      const created = await insertIgnoringDuplicate({
        ml_shipment_id: g.shipmentId,
        workflow_status: target,
        ...data,
      })
      if (created) await logEvent(g.shipmentId, target, `Novo envio; SLA ${expectedIso ?? 'n/d'}`)
    }
  }

  return { ...base, decision: target, expectedDate: expectedIso }
}

async function insertIgnoringDuplicate(row: ShipmentInsert): Promise<boolean> {
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .upsert(row, { onConflict: 'ml_shipment_id', ignoreDuplicates: true })
    .select('id')
  if (error) throw dbError('insert', error)
  return data.length > 0
}
