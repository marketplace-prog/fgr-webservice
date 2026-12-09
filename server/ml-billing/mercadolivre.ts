import type {
  MlBillingMlInvoiceData,
  MlBillingMlOrder,
  MlBillingMlShipment,
  MlBillingMlSla,
} from '../../shared/types/ml-billing'
import { loadMlBillingConfig } from './config'
import { billingDb, dbError } from './db'
import { HttpError, requestBytes, requestJson, toHttpError, withRetry } from './http'
import { logger } from './logger'

/**
 * Cliente Mercado Livre do worker. O token vem da mesma linha de `ml_connections`
 * usada pelo painel (conexão OAuth feita em /reports/mercadolivre). O refresh_token do ML
 * é de uso único: sempre gravamos o novo e, se outro processo renovou antes, usamos o dele.
 */

const SERVICE = 'MercadoLivre'
const API_BASE = 'https://api.mercadolibre.com'
const TOKEN_URL = `${API_BASE}/oauth/token`
/** Renova o token quando faltar menos que isto para expirar. */
const REFRESH_MARGIN_MS = 10 * 60_000

interface TokenResponse {
  access_token: string
  refresh_token: string
  token_type?: string
  scope?: string
  expires_in: number
  user_id: number
}

async function readConnection() {
  const { data, error } = await billingDb()
    .from('ml_connections')
    .select('id, seller_id, access_token, refresh_token, expires_at, scope')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw dbError('ml_connections', error)
  if (!data) {
    throw new HttpError(
      'Mercado Livre não conectado. Conecte a conta em Relatórios > Mercado Livre no painel.',
      'auth',
      undefined,
      undefined,
      'ML OAuth',
    )
  }
  return data
}

type Connection = Awaited<ReturnType<typeof readConnection>>

async function refresh(connection: Connection): Promise<string> {
  const config = loadMlBillingConfig()
  let token: TokenResponse
  try {
    token = await requestJson<TokenResponse>('ML OAuth', TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: config.ML_CLIENT_ID,
        client_secret: config.ML_CLIENT_SECRET,
        refresh_token: connection.refresh_token,
      }),
    })
  } catch (e) {
    const err = toHttpError(e, 'ML OAuth')
    if (err.status === 400) {
      // invalid_grant: o painel (ou outra execução) pode ter renovado antes de nós.
      const latest = await readConnection()
      if (latest.refresh_token !== connection.refresh_token) {
        logger.info({}, 'Token do Mercado Livre já renovado por outro processo')
        return latest.access_token
      }
      throw new HttpError(
        `${err.message}. Reconecte o Mercado Livre em Relatórios > Mercado Livre no painel.`,
        'auth',
        400,
        err.data,
        'ML OAuth',
      )
    }
    throw err
  }

  const { error } = await billingDb()
    .from('ml_connections')
    .update({
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      token_type: token.token_type || 'Bearer',
      scope: token.scope ?? connection.scope,
      expires_at: new Date(Date.now() + token.expires_in * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', connection.id)
  if (error) throw dbError('ml_connections update', error)
  logger.info({}, 'Token do Mercado Livre renovado')
  return token.access_token
}

let refreshing: Promise<string> | null = null

export async function getAccessToken(force = false): Promise<string> {
  const connection = await readConnection()
  if (!force && new Date(connection.expires_at).getTime() - Date.now() > REFRESH_MARGIN_MS) {
    return connection.access_token
  }
  // single-flight: várias chamadas simultâneas compartilham o mesmo refresh
  refreshing ??= refresh(connection).finally(() => {
    refreshing = null
  })
  return refreshing
}

export async function getSellerId(): Promise<string> {
  return String((await readConnection()).seller_id)
}

async function authedGet<T>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
  headers?: Record<string, string>,
): Promise<T> {
  const send = async (token: string) =>
    requestJson<T>(SERVICE, `${API_BASE}${path}`, {
      query,
      headers: { ...headers, Authorization: `Bearer ${token}` },
    })
  try {
    return await send(await getAccessToken())
  } catch (e) {
    // token revogado/expirado antes do previsto: renova uma vez e tenta de novo
    if (e instanceof HttpError && e.status === 401) return send(await getAccessToken(true))
    throw e
  }
}

const mlGet = <T>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
  headers?: Record<string, string>,
) => withRetry(() => authedGet<T>(path, query, headers), SERVICE)

const PAGE_SIZE = 50
const MAX_ORDERS = 2000

interface OrdersSearch {
  results: MlBillingMlOrder[]
  paging: { total: number; offset: number; limit: number }
}

/** Pedidos pagos do vendedor criados a partir de `from`, mais recentes primeiro. */
export async function searchPaidOrders(sellerId: string, from: Date): Promise<MlBillingMlOrder[]> {
  const orders: MlBillingMlOrder[] = []
  let offset = 0
  for (;;) {
    const page = await mlGet<OrdersSearch>('/orders/search', {
      seller: sellerId,
      'order.status': 'paid',
      'order.date_created.from': from.toISOString().replace('Z', '-00:00'),
      sort: 'date_desc',
      offset,
      limit: PAGE_SIZE,
    })
    orders.push(...page.results)
    offset += page.results.length
    if (page.results.length === 0 || offset >= page.paging.total || offset >= MAX_ORDERS) break
  }
  return orders
}

export function getShipment(shipmentId: string): Promise<MlBillingMlShipment> {
  // x-format-new é obrigatório desde out/2025
  return mlGet<MlBillingMlShipment>(`/shipments/${shipmentId}`, undefined, {
    'x-format-new': 'true',
  })
}

/** SLA de despacho; null quando o ML não fornece (404). */
export async function getSla(shipmentId: string): Promise<MlBillingMlSla | null> {
  try {
    return await mlGet<MlBillingMlSla>(`/shipments/${shipmentId}/sla`)
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null
    throw e
  }
}

/** Dados da NF-e que o ML recebeu para o envio; null quando ainda não há (404). */
export async function getInvoiceData(shipmentId: string): Promise<MlBillingMlInvoiceData | null> {
  try {
    return await mlGet<MlBillingMlInvoiceData>(`/shipments/${shipmentId}/invoice_data/`, {
      siteId: 'MLB',
    })
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null
    throw e
  }
}

/**
 * Etiqueta do envio em ZPL (o ML responde um .zip com o .txt). Baixar a etiqueta
 * muda o substatus do envio para `printed` no ML, como no painel do vendedor.
 */
export async function getLabelZpl(shipmentId: string): Promise<Buffer> {
  const send = async (token: string) =>
    requestBytes(SERVICE, `${API_BASE}/shipment_labels`, {
      query: { shipment_ids: shipmentId, response_type: 'zpl2' },
      headers: { Authorization: `Bearer ${token}` },
    })
  return withRetry(async () => {
    try {
      return (await send(await getAccessToken())).bytes
    } catch (e) {
      if (e instanceof HttpError && e.status === 401)
        return (await send(await getAccessToken(true))).bytes
      throw e
    }
  }, SERVICE)
}
