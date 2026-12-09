import { ML_BILLING_STATUS, type MlBillingShipmentsResponse } from '~~/shared/types/ml-billing'
import { isMlBillingStatus } from '~~/shared/utils/ml-billing'
import { requireMlBillingAccess } from '~~/server/utils/ml-billing-auth'

const COLUMNS =
  'id, ml_shipment_id, ml_pack_id, ml_order_ids, mz_codigo_pedido, mz_pedido_rastreio_id, logistic_type, ml_status, ml_substatus, sla_expected_date, sla_status, workflow_status, attempts, next_attempt_at, invoice_requested_at, nfe_chave, nfe_numero, nfe_id, last_error, dry_run_result, printed_at, created_at, updated_at'

export default defineEventHandler(async (event): Promise<MlBillingShipmentsResponse> => {
  const { supabase } = await requireMlBillingAccess(event)
  const query = getQuery(event)
  const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500)

  let request = supabase
    .from('ml_billing_shipments')
    .select(COLUMNS)
    .order('updated_at', { ascending: false })
    .limit(limit)

  if (query.status !== undefined && query.status !== '') {
    if (!isMlBillingStatus(query.status)) {
      throw createError({ statusCode: 400, message: 'Status de faturamento inválido.' })
    }
    request = request.eq('workflow_status', query.status)
  } else {
    request = request.neq('workflow_status', ML_BILLING_STATUS.SKIPPED)
  }

  const { data, error } = await request
  if (error) {
    throw createError({ statusCode: 500, message: `Erro ao listar envios: ${error.message}` })
  }
  return { shipments: data }
})
