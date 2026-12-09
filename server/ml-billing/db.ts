import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { Database, Json } from '../../shared/types/database.types'
import type { MlBillingShipmentUpdate, MlBillingStatus } from '../../shared/types/ml-billing'
import { assertTransition } from '../../shared/utils/ml-billing'
import { loadMlBillingConfig } from './config'

export type BillingDb = SupabaseClient<Database>

let client: BillingDb | null = null

/** Cliente service_role (ignora RLS). Uso exclusivo no worker local. */
export function billingDb(): BillingDb {
  if (client) return client
  const config = loadMlBillingConfig()
  client = createClient<Database>(config.SUPABASE_URL, config.SUPABASE_SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  return client
}

export function dbError(action: string, error: { message: string }): Error {
  return new Error(`Supabase (${action}): ${error.message}`)
}

/** Converte um valor qualquer em JSON seguro para colunas jsonb (limita o tamanho). */
export function toJson(value: unknown, maxChars = 20_000): Json {
  if (value === undefined) return null
  const text = JSON.stringify(value) ?? 'null'
  if (text.length <= maxChars) return JSON.parse(text) as Json
  return { truncated: true, preview: text.slice(0, maxChars) }
}

/** Registra um evento de auditoria; nunca derruba o fluxo se falhar. */
export async function logEvent(
  mlShipmentId: string | null,
  type: string,
  message: string,
  payload?: unknown,
): Promise<void> {
  try {
    await billingDb()
      .from('ml_billing_events')
      .insert({
        ml_shipment_id: mlShipmentId,
        type,
        message,
        payload: payload === undefined ? null : toJson(payload),
      })
  } catch {
    // auditoria é melhor-esforço
  }
}

const DEFAULT_LOCK_MS = 5 * 60_000

/**
 * Pega a linha de forma atômica: só um worker consegue mudar de `from` para `to`
 * enquanto a trava estiver livre. Retorna false se outro processo chegou antes.
 */
export async function claim(
  id: number,
  from: MlBillingStatus,
  to: MlBillingStatus,
  lockMs = DEFAULT_LOCK_MS,
): Promise<boolean> {
  assertTransition(from, to)
  const now = new Date()
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .update({ workflow_status: to, locked_until: new Date(now.getTime() + lockMs).toISOString() })
    .eq('id', id)
    .eq('workflow_status', from)
    .or(`locked_until.is.null,locked_until.lt."${now.toISOString()}"`)
    .select('id')
  if (error) throw dbError('claim', error)
  return data.length === 1
}

/** Muda o status (só se ainda estiver em `from`) e libera a trava. */
export async function transition(
  id: number,
  from: MlBillingStatus,
  to: MlBillingStatus,
  data: MlBillingShipmentUpdate = {},
): Promise<boolean> {
  assertTransition(from, to)
  const { data: rows, error } = await billingDb()
    .from('ml_billing_shipments')
    .update({ ...data, workflow_status: to, locked_until: null })
    .eq('id', id)
    .eq('workflow_status', from)
    .select('id')
  if (error) throw dbError('transition', error)
  return rows.length === 1
}
