import type { Database } from '../../shared/types/database.types'
import {
  ML_BILLING_STATUS as WS,
  type MlBillingStatus,
  type MzBillingNotaFiscal,
} from '../../shared/types/ml-billing'
import {
  MZ_SITUACAO,
  MZ_TIPO_CANCELADO,
  evaluateShipment,
  marketplaceCodes,
  minutesFromNow,
  nfeAutorizada,
  pickRastreioId,
} from '../../shared/utils/ml-billing'
import { sendAlert, type MlBillingAlert } from './alerts'
import { loadMlBillingConfig } from './config'
import { billingDb, claim, dbError, logEvent, toJson, transition } from './db'
import { HttpError, toHttpError } from './http'
import { logger } from './logger'
import { faturar, findPedidoByMarketplaceCodes, getPedido, validatePedido } from './magazord'
import { getShipment } from './mercadolivre'

type ShipmentRow = Database['public']['Tables']['ml_billing_shipments']['Row']

const BATCH = 10
const iso = (d: Date) => d.toISOString()

export interface InvoiceCycleResult {
  /** envios presos em INVOICING devolvidos para conferência */
  recovered: number
  /** envios em READY_TO_INVOICE processados neste ciclo */
  invoicing: number
  /** envios em AWAITING_NFE conferidos neste ciclo */
  awaitingChecked: number
}

export async function runInvoiceCycle(): Promise<InvoiceCycleResult> {
  const recovered = await recoverStale()
  const invoicing = await processReady()
  const awaitingChecked = await processAwaitingNfe()
  return { recovered, invoicing, awaitingChecked }
}

/**
 * Linha presa em INVOICING com trava vencida = o processo caiu no meio.
 * Não sabemos se o POST de faturamento saiu, então tratamos como "resposta
 * incerta": AWAITING_NFE confere a Magazord e, sem NF até o timeout, vai para exceção.
 */
async function recoverStale(): Promise<number> {
  const now = iso(new Date())
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .update({
      workflow_status: WS.AWAITING_NFE,
      locked_until: null,
      invoice_requested_at: now,
      next_attempt_at: now,
      last_error: 'Processo interrompido durante o faturamento; conferindo situação na Magazord',
    })
    .eq('workflow_status', WS.INVOICING)
    .lt('locked_until', now)
    .select('id')
  if (error) throw dbError('recuperar INVOICING', error)
  if (data.length) {
    logger.warn({ count: data.length }, 'Envios presos em INVOICING movidos para AWAITING_NFE')
  }
  return data.length
}

async function dueRows(
  status: MlBillingStatus,
  orderBy: 'sla_expected_date' | 'invoice_requested_at',
) {
  const now = iso(new Date())
  const query = billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .eq('workflow_status', status)
    .or(`next_attempt_at.is.null,next_attempt_at.lte."${now}"`)
    .order(orderBy, { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true })
    .limit(BATCH)
  const { data, error } = await query
  if (error) throw dbError(`fila ${status}`, error)
  return data
}

// ---------------------------------------------------------------------------
// READY_TO_INVOICE -> INVOICING -> AWAITING_NFE | INVOICED | ERROR_MANUAL
// ---------------------------------------------------------------------------

async function processReady(): Promise<number> {
  let processed = 0
  for (const row of await dueRows(WS.READY_TO_INVOICE, 'sla_expected_date')) {
    if (!(await claim(row.id, WS.READY_TO_INVOICE, WS.INVOICING))) continue // outro processo pegou
    processed++
    try {
      await invoiceOne(row)
    } catch (e) {
      await handleFailure(row, e)
    }
  }
  return processed
}

async function invoiceOne(row: ShipmentRow): Promise<void> {
  const config = loadMlBillingConfig()
  const { id, ml_shipment_id: sid } = row

  // 1) Reconfirma no ML: o envio pode ter sido cancelado ou já ter recebido NF.
  const shipment = await getShipment(sid)
  const decision = evaluateShipment(shipment, config.ML_BILLING_LOGISTIC_TYPES)
  if (decision.kind === 'skip') {
    await transition(id, WS.INVOICING, WS.SKIPPED, {
      ml_status: shipment.status,
      ml_substatus: shipment.substatus,
      last_error: decision.reason,
    })
    await logEvent(sid, WS.SKIPPED, decision.reason)
    return
  }
  if (decision.kind === 'wait') {
    await transition(id, WS.INVOICING, WS.READY_TO_INVOICE, {
      next_attempt_at: iso(minutesFromNow(5)),
    })
    return
  }

  // 2) Localiza o pedido na Magazord.
  let codigo = row.mz_codigo_pedido
  if (!codigo) {
    const codes = marketplaceCodes({ packId: row.ml_pack_id, orderIds: row.ml_order_ids })
    const found = await findPedidoByMarketplaceCodes(codes)
    if (!found) {
      throw new HttpError(
        `Pedido não encontrado na Magazord (codigoMarketplace testados: ${codes.join(', ')})`,
        'transient',
        undefined,
        undefined,
        'Magazord',
      )
    }
    codigo = found.codigo
  }
  const pedido = await getPedido(codigo)
  const rastreioId = row.mz_pedido_rastreio_id ?? pickRastreioId(pedido)
  const { error } = await billingDb()
    .from('ml_billing_shipments')
    .update({ mz_codigo_pedido: codigo, mz_pedido_rastreio_id: rastreioId })
    .eq('id', id)
  if (error) throw dbError('pedido Magazord', error)

  // 3) Idempotência do lado da Magazord: nunca faturar duas vezes.
  const nf = nfeAutorizada(pedido, rastreioId)
  if (nf) {
    await markInvoiced(row, WS.INVOICING, nf, 'NF-e já emitida na Magazord')
    return
  }
  if (pedido.pedidoSituacao === MZ_SITUACAO.FATURAMENTO_INICIADO) {
    await transition(id, WS.INVOICING, WS.AWAITING_NFE, {
      invoice_requested_at: row.invoice_requested_at ?? iso(new Date()),
      next_attempt_at: iso(minutesFromNow(1)),
    })
    await logEvent(sid, WS.AWAITING_NFE, `Pedido ${codigo} já em "Faturamento Iniciado"`)
    return
  }
  if (pedido.pedidoSituacaoTipo === MZ_TIPO_CANCELADO) {
    throw new HttpError(
      `Pedido ${codigo} cancelado na Magazord (${pedido.pedidoSituacaoDescricao ?? pedido.pedidoSituacao})`,
      'business',
    )
  }
  if (!rastreioId) {
    throw new HttpError(`Pedido ${codigo} sem entrega (pedidoRastreio) na Magazord`, 'business')
  }

  // 4) Validação obrigatória antes de faturar (422 = inconsistência -> exceção).
  await validatePedido(codigo)

  if (!config.ML_BILLING_INVOICE_ENABLED) {
    const msg = `[modo seguro] validação OK; faturaria o pedido ${codigo} (rastreio ${rastreioId})`
    await transition(id, WS.INVOICING, WS.READY_TO_INVOICE, {
      dry_run_result: msg,
      attempts: 0,
      next_attempt_at: iso(minutesFromNow(30)),
    })
    await logEvent(sid, 'DRY_RUN', msg)
    logger.info({ sid, codigo }, msg)
    return
  }

  // 5) Fatura.
  try {
    await faturar(codigo, rastreioId)
  } catch (e) {
    const err = toHttpError(e, 'Magazord')
    if (err.kind === 'business') throw err
    // Resposta incerta (timeout/5xx): o faturamento pode ter começado. Não repetimos o POST;
    // AWAITING_NFE confere a situação e, se nada acontecer até o timeout, vai para exceção.
    await transition(id, WS.INVOICING, WS.AWAITING_NFE, {
      invoice_requested_at: iso(new Date()),
      next_attempt_at: iso(minutesFromNow(1)),
      last_error: `Resposta incerta ao faturar: ${err.message}`,
    })
    await logEvent(sid, 'INVOICE_UNCERTAIN', err.message)
    return
  }
  await transition(id, WS.INVOICING, WS.AWAITING_NFE, {
    invoice_requested_at: iso(new Date()),
    next_attempt_at: iso(minutesFromNow(0.5)),
    attempts: 0,
    last_error: null,
    last_error_payload: null,
  })
  await logEvent(
    sid,
    'INVOICE_REQUESTED',
    `Faturamento solicitado: pedido ${codigo}, rastreio ${rastreioId}`,
  )
  logger.info({ sid, codigo }, 'Faturamento solicitado na Magazord')
}

// ---------------------------------------------------------------------------
// AWAITING_NFE: espera a SEFAZ autorizar e a chave aparecer no pedido.
// ---------------------------------------------------------------------------

async function processAwaitingNfe(): Promise<number> {
  const config = loadMlBillingConfig()
  const now = Date.now()
  let checked = 0
  for (const row of await dueRows(WS.AWAITING_NFE, 'invoice_requested_at')) {
    if (!(await claim(row.id, WS.AWAITING_NFE, WS.AWAITING_NFE))) continue
    checked++
    await checkAwaiting(row, config, now)
  }
  return checked
}

/** Confere na Magazord um envio em AWAITING_NFE (a linha já deve estar travada via claim). */
async function checkAwaiting(
  row: ShipmentRow,
  config: ReturnType<typeof loadMlBillingConfig>,
  now: number,
): Promise<void> {
  try {
    if (!row.mz_codigo_pedido) throw new HttpError('Sem código do pedido Magazord', 'business')
    const pedido = await getPedido(row.mz_codigo_pedido)
    const nf = nfeAutorizada(pedido, row.mz_pedido_rastreio_id)
    if (nf) {
      await markInvoiced(row, WS.AWAITING_NFE, nf, 'NF-e autorizada')
      return
    }
    if (pedido.pedidoSituacao === MZ_SITUACAO.NF_DENEGADA) {
      throw new HttpError(`NF-e denegada para o pedido ${row.mz_codigo_pedido}`, 'business')
    }
    if (pedido.pedidoSituacaoTipo === MZ_TIPO_CANCELADO) {
      throw new HttpError(
        `Pedido ${row.mz_codigo_pedido} cancelado durante o faturamento`,
        'business',
      )
    }
    const startedAt = new Date(row.invoice_requested_at ?? row.updated_at).getTime()
    if (now - startedAt > config.ML_BILLING_NFE_WAIT_TIMEOUT_MINUTES * 60_000) {
      const msg = `NF-e não autorizada em ${config.ML_BILLING_NFE_WAIT_TIMEOUT_MINUTES} min (situação: ${pedido.pedidoSituacaoDescricao ?? pedido.pedidoSituacao}). Verifique na Magazord antes de reprocessar.`
      await toManual(
        row,
        WS.AWAITING_NFE,
        msg,
        { pedidoSituacao: pedido.pedidoSituacao },
        'NFE_TIMEOUT',
      )
      return
    }
    await transition(row.id, WS.AWAITING_NFE, WS.AWAITING_NFE, {
      next_attempt_at: iso(minutesFromNow(1)),
    })
  } catch (e) {
    const err = toHttpError(e, 'Magazord')
    if (err.kind === 'business') {
      await toManual(row, WS.AWAITING_NFE, err.message, errorPayload(err), 'ERRO_FATURAMENTO')
    } else {
      // o timeout acima limita quanto tempo ficamos tentando
      await transition(row.id, WS.AWAITING_NFE, WS.AWAITING_NFE, {
        next_attempt_at: iso(minutesFromNow(2)),
        last_error: err.message,
      })
    }
  }
}

export type InvoiceNowOutcome = 'processed' | 'busy' | 'not_actionable'

/**
 * Processa um envio específico agora, ignorando o agendamento (next_attempt_at).
 * Usa as mesmas travas e regras do ciclo: READY_TO_INVOICE fatura, AWAITING_NFE confere a NF-e.
 * Retorna 'busy' se outro processo estiver com a linha e 'not_actionable' para outros status.
 */
export async function invoiceShipmentNow(row: ShipmentRow): Promise<InvoiceNowOutcome> {
  if (row.workflow_status === WS.READY_TO_INVOICE) {
    if (!(await claim(row.id, WS.READY_TO_INVOICE, WS.INVOICING))) return 'busy'
    try {
      await invoiceOne(row)
    } catch (e) {
      await handleFailure(row, e)
    }
    return 'processed'
  }
  if (row.workflow_status === WS.AWAITING_NFE) {
    if (!(await claim(row.id, WS.AWAITING_NFE, WS.AWAITING_NFE))) return 'busy'
    await checkAwaiting(row, loadMlBillingConfig(), Date.now())
    return 'processed'
  }
  return 'not_actionable'
}

// ---------------------------------------------------------------------------

async function markInvoiced(
  row: ShipmentRow,
  from: MlBillingStatus,
  nf: MzBillingNotaFiscal,
  msg: string,
): Promise<void> {
  await transition(row.id, from, WS.INVOICED, {
    nfe_chave: nf.chave ?? null,
    nfe_numero: String(nf.numero),
    nfe_id: nf.id,
    last_error: null,
    last_error_payload: null,
    next_attempt_at: null,
  })
  await logEvent(row.ml_shipment_id, WS.INVOICED, `${msg}: NF ${nf.numero} chave ${nf.chave}`)
  logger.info({ sid: row.ml_shipment_id, nf: nf.numero }, msg)
}

export function errorPayload(err: HttpError) {
  return {
    service: err.service,
    status: err.status,
    kind: err.kind,
    message: err.message,
    data: err.data,
  }
}

export async function toManual(
  row: ShipmentRow,
  from: MlBillingStatus,
  message: string,
  payload: unknown,
  tipo: Exclude<MlBillingAlert['tipo'], 'ERRO_GERAL'>,
  attempts?: number,
): Promise<void> {
  await transition(row.id, from, WS.ERROR_MANUAL, {
    last_error: message,
    last_error_payload: toJson(payload),
    next_attempt_at: null,
    ...(attempts !== undefined ? { attempts } : {}),
  })
  await logEvent(row.ml_shipment_id, WS.ERROR_MANUAL, message, payload)
  const { data: fresh } = await billingDb()
    .from('ml_billing_shipments')
    .select('mz_codigo_pedido')
    .eq('id', row.id)
    .maybeSingle()
  await sendAlert({
    tipo,
    mensagem: message,
    mlShipmentId: row.ml_shipment_id,
    mzCodigoPedido: fresh?.mz_codigo_pedido,
    detalhe: payload,
  })
}

/** Erro em INVOICING: regra de negócio vai direto para exceção; transitório repete com backoff. */
async function handleFailure(row: ShipmentRow, e: unknown): Promise<void> {
  const config = loadMlBillingConfig()
  const err = toHttpError(e, 'Automação')
  const attempts = row.attempts + 1
  if (err.kind === 'business' || attempts >= config.ML_BILLING_INVOICE_MAX_ATTEMPTS) {
    const tipo = err.kind === 'auth' ? 'ERRO_AUTENTICACAO' : 'ERRO_FATURAMENTO'
    const msg =
      err.kind === 'business' ? err.message : `${err.message} (após ${attempts} tentativas)`
    await toManual(row, WS.INVOICING, msg, errorPayload(err), tipo, attempts)
    return
  }
  const delayMin = 2 ** (attempts - 1) // 1, 2, 4, 8...
  await transition(row.id, WS.INVOICING, WS.READY_TO_INVOICE, {
    attempts,
    last_error: err.message,
    last_error_payload: toJson(errorPayload(err)),
    next_attempt_at: iso(minutesFromNow(delayMin)),
  })
  logger.warn(
    { sid: row.ml_shipment_id, attempts, delayMin, err: err.message },
    'Falha transitória; nova tentativa agendada',
  )
}
