import {
  ML_BILLING_STATUS,
  type MlBillingStatus,
  type MlBillingSummaryResponse,
} from '~~/shared/types/ml-billing'
import { requireMlBillingAccess } from '~~/server/utils/ml-billing-auth'

export default defineEventHandler(async (event): Promise<MlBillingSummaryResponse> => {
  const { supabase } = await requireMlBillingAccess(event)
  const statuses = Object.values(ML_BILLING_STATUS)

  const [counts, last] = await Promise.all([
    Promise.all(
      statuses.map(async (status) => {
        const { count, error } = await supabase
          .from('ml_billing_shipments')
          .select('id', { count: 'exact', head: true })
          .eq('workflow_status', status)
        if (error) {
          throw createError({ statusCode: 500, message: `Erro ao contar envios: ${error.message}` })
        }
        return [status, count ?? 0] as const
      }),
    ),
    supabase
      .from('ml_billing_shipments')
      .select('updated_at')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])

  if (last.error) {
    throw createError({
      statusCode: 500,
      message: `Erro ao consultar envios: ${last.error.message}`,
    })
  }

  return {
    counts: Object.fromEntries(counts) as Partial<Record<MlBillingStatus, number>>,
    lastActivityAt: last.data?.updated_at ?? null,
  }
})
