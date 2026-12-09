import type { MzBillingPedido } from '../../shared/types/ml-billing'
import { createMagazordApiUrl, createMagazordAuthorization } from '../utils/magazord-api'
import { loadMlBillingConfig } from './config'
import { HttpError, requestJson, toHttpError, withRetry, type RequestOptions } from './http'
import { logger } from './logger'

const SERVICE = 'Magazord'

interface MzEnvelope<T> {
  status: string
  data: T
  message?: string
}

interface MzPaginated<T> {
  items: T[]
  page: number
  total: number
  has_more: boolean
}

/** Item de GET /v2/site/pedido */
interface MzPedidoResumo {
  id: number
  codigo: string
  pedidoSituacao: number
  pedidoSituacaoDescricao?: string
  pedidoSituacaoTipo?: number
  codigoMarketplace?: string | null
}

/** POST /v2/faturamento/faturar/notaFiscal */
interface MzFaturarBody {
  pedido: string
  pedidoRastreio: number
  idEntidade: number
  fecharNotaFiscal?: boolean
  impressaoAutomatica?: boolean
  idUsuario?: number
  permiteProsseguirComInscricaoEstadualNaoConfirmada?: boolean
}

/** A Magazord às vezes responde HTTP 200 com { status: "error" }. */
function assertOk(data: unknown): void {
  if (data && typeof data === 'object' && (data as { status?: unknown }).status === 'error') {
    const d = data as { message?: string; msg?: string }
    throw new HttpError(
      `${SERVICE}: ${d.message ?? d.msg ?? 'erro sem mensagem'}`,
      'business',
      200,
      data,
      SERVICE,
    )
  }
}

async function call<T>(endpoint: string, options: RequestOptions): Promise<T> {
  const config = loadMlBillingConfig()
  const data = await requestJson<T>(
    SERVICE,
    createMagazordApiUrl(config.MAGAZORD_API_URL, endpoint),
    {
      timeoutMs: 60_000,
      ...options,
      headers: {
        ...options.headers,
        Authorization: createMagazordAuthorization(
          config.MAGAZORD_API_TOKEN,
          config.MAGAZORD_API_PASSWORD,
        ),
      },
    },
  )
  assertOk(data)
  return data
}

const mzGet = <T>(endpoint: string, query?: RequestOptions['query']) =>
  withRetry(() => call<T>(endpoint, { query }), SERVICE)

/** POST sem retry automático (faturar não é idempotente). */
async function mzPost<T>(endpoint: string, body: unknown): Promise<T> {
  try {
    return await call<T>(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (e) {
    throw toHttpError(e, SERVICE)
  }
}

/**
 * Procura o pedido Magazord pelo código do marketplace. O ML pode estar
 * gravado como pack_id ou como order_id, então testamos cada candidato.
 */
export async function findPedidoByMarketplaceCodes(codes: string[]) {
  for (const code of codes) {
    const res = await mzGet<MzEnvelope<MzPaginated<MzPedidoResumo>>>('/v2/site/pedido', {
      codigoMarketplace: code,
      retornaTransportadoraRastreios: true,
      limit: 10,
    })
    const items = res.data?.items ?? []
    if (items.length > 1) {
      logger.warn(
        { code, codigos: items.map((i) => i.codigo) },
        'Mais de um pedido Magazord para o mesmo código do marketplace; usando o primeiro',
      )
    }
    if (items[0]) return items[0]
  }
  return null
}

export async function getPedido(codigo: string): Promise<MzBillingPedido> {
  const res = await mzGet<MzEnvelope<MzBillingPedido>>(
    `/v2/site/pedido/${encodeURIComponent(codigo)}`,
  )
  return res.data
}

/** 200 = apto. 422 (inconsistências) e 404 viram HttpError 'business'. */
export async function validatePedido(codigo: string): Promise<void> {
  await mzGet(`/v2/faturamento/faturar/pedido/${encodeURIComponent(codigo)}/validate`)
}

export async function faturar(codigo: string, pedidoRastreio: number): Promise<unknown> {
  const config = loadMlBillingConfig()
  if (!config.ML_BILLING_MZ_ENTIDADE_FATURAMENTO_ID) {
    throw new HttpError(
      'Magazord: preencha ML_BILLING_MZ_ENTIDADE_FATURAMENTO_ID no .env',
      'business',
    )
  }
  const body: MzFaturarBody = {
    pedido: codigo,
    pedidoRastreio,
    idEntidade: config.ML_BILLING_MZ_ENTIDADE_FATURAMENTO_ID,
    fecharNotaFiscal: true,
    impressaoAutomatica: config.ML_BILLING_MZ_IMPRESSAO_AUTOMATICA,
    permiteProsseguirComInscricaoEstadualNaoConfirmada:
      config.ML_BILLING_MZ_PERMITE_IE_NAO_CONFIRMADA,
    ...(config.ML_BILLING_MZ_ID_USUARIO ? { idUsuario: config.ML_BILLING_MZ_ID_USUARIO } : {}),
  }
  return mzPost('/v2/faturamento/faturar/notaFiscal', body)
}

/** PDF do DANFE pelo id (ou chave) da nota fiscal na Magazord. */
export async function getDanfePdf(notaFiscal: string | number): Promise<Buffer> {
  const res = await mzGet<MzEnvelope<{ documento?: string }>>(
    `/v2/faturamento/notaFiscal/${encodeURIComponent(String(notaFiscal))}/danfe/pdf`,
  )
  const pdf = Buffer.from(res.data?.documento ?? '', 'base64')
  if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new HttpError(`Magazord não devolveu o PDF do DANFE da NF ${notaFiscal}`, 'business')
  }
  return pdf
}
