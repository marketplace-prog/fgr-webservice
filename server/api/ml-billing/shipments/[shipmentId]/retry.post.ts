import { ML_BILLING_STATUS } from '~~/shared/types/ml-billing'
import { assertTransition } from '~~/shared/utils/ml-billing'
import { requireMlBillingAccess } from '~~/server/utils/ml-billing-auth'

/** Reprocessa uma exceção depois de corrigida (ex.: IE ajustada na Magazord). */
export default defineEventHandler(async (event) => {
  const { supabase, user } = await requireMlBillingAccess(event)
  const shipmentId = getRouterParam(event, 'shipmentId')
  if (!shipmentId) throw createError({ statusCode: 400, message: 'Envio não informado.' })

  const { data: row, error } = await supabase
    .from('ml_billing_shipments')
    .select('id, workflow_status, nfe_chave')
    .eq('ml_shipment_id', shipmentId)
    .maybeSingle()
  if (error) {
    throw createError({ statusCode: 500, message: `Erro ao consultar envio: ${error.message}` })
  }
  if (!row) throw createError({ statusCode: 404, message: 'Envio não encontrado.' })
  if (row.workflow_status !== ML_BILLING_STATUS.ERROR_MANUAL) {
    throw createError({
      statusCode: 409,
      message: `Só é possível reprocessar envios em exceção (atual: ${row.workflow_status}).`,
    })
  }

  // com NF-e já emitida volta para conferência do XML e impressão, nunca para faturar de novo
  const target = row.nfe_chave ? ML_BILLING_STATUS.INVOICED : ML_BILLING_STATUS.READY_TO_INVOICE
  assertTransition(ML_BILLING_STATUS.ERROR_MANUAL, target)
  const { data: updated, error: updateError } = await supabase
    .from('ml_billing_shipments')
    .update({
      workflow_status: target,
      attempts: 0,
      next_attempt_at: null,
      locked_until: null,
      last_error: null,
    })
    .eq('id', row.id)
    .eq('workflow_status', ML_BILLING_STATUS.ERROR_MANUAL)
    .select('id')
  if (updateError) {
    throw createError({ statusCode: 500, message: `Erro ao reprocessar: ${updateError.message}` })
  }
  if (!updated.length) {
    throw createError({
      statusCode: 409,
      message: 'O status mudou durante a operação; tente de novo.',
    })
  }

  await supabase.from('ml_billing_events').insert({
    ml_shipment_id: shipmentId,
    type: 'MANUAL_RETRY',
    message: `Reprocessamento manual${user?.email ? ` por ${user.email}` : ''}`,
  })

  return { ok: true }
})
