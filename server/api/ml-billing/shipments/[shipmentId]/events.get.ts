import type { MlBillingEventsResponse } from '~~/shared/types/ml-billing'
import { requireMlBillingAccess } from '~~/server/utils/ml-billing-auth'

export default defineEventHandler(async (event): Promise<MlBillingEventsResponse> => {
  const { supabase } = await requireMlBillingAccess(event)
  const shipmentId = getRouterParam(event, 'shipmentId')
  if (!shipmentId) throw createError({ statusCode: 400, message: 'Envio não informado.' })

  const { data, error } = await supabase
    .from('ml_billing_events')
    .select('*')
    .eq('ml_shipment_id', shipmentId)
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) {
    throw createError({ statusCode: 500, message: `Erro ao consultar histórico: ${error.message}` })
  }
  return { events: data }
})
