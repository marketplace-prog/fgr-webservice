import type { H3Event } from 'h3'
import { serverSupabaseServiceRole, serverSupabaseUser } from '#supabase/server'
import type { Database } from '~~/shared/types/database.types'

/** Exige sessão no painel e devolve o cliente service_role para as tabelas de faturamento ML. */
export async function requireMlBillingAccess(event: H3Event) {
  const user = await serverSupabaseUser(event)
  if (!user) {
    throw createError({
      statusCode: 401,
      message: 'Autenticação necessária para acessar o faturamento Mercado Livre.',
    })
  }
  return { supabase: serverSupabaseServiceRole<Database>(event), user }
}
