import type { Database } from '../../shared/types/database.types'
import { ML_BILLING_STATUS as WS, type MlBillingStatus } from '../../shared/types/ml-billing'
import { fulfillmentDecision, minutesFromNow } from '../../shared/utils/ml-billing'
import { loadMlBillingConfig } from './config'
import { billingDb, claim, dbError, logEvent, transition } from './db'
import { HttpError, toHttpError } from './http'
import { errorPayload, toManual } from './invoice'
import { logger } from './logger'
import { getDanfePdf } from './magazord'
import { getInvoiceData, getLabelZpl, getShipment } from './mercadolivre'
import { printPdf, printZpl, zplFromLabelResponse } from './printers'

/**
 * Etapa 2 do fluxo:
 *   INVOICED -> XML_SENT       (a Magazord envia o XML ao ML; aqui só conferimos no ML)
 *   XML_SENT -> READY_TO_PRINT (o ML liberou a etiqueta: substatus ready_to_print)
 *   READY_TO_PRINT -> PRINTED  (DANFE na laser via IPP + etiqueta ZPL na Zebra)
 */

type ShipmentRow = Database['public']['Tables']['ml_billing_shipments']['Row']

const BATCH = 10
const iso = (d: Date) => d.toISOString()

export interface FulfillmentCycleResult {
  /** envios INVOICED/XML_SENT conferidos no ML */
  xmlChecked: number
  /** envios impressos neste ciclo */
  printed: number
  /** envios aguardando impressão (ex.: impressão automática desligada) */
  waitingPrint: number
}

export async function runFulfillmentCycle(): Promise<FulfillmentCycleResult> {
  const config = loadMlBillingConfig()
  let xmlChecked = 0
  for (const row of await dueRows([WS.INVOICED, WS.XML_SENT])) {
    const status = row.workflow_status as MlBillingStatus
    if (!(await claim(row.id, status, status))) continue
    xmlChecked++
    await advanceClaimed(row)
  }

  let printed = 0
  if (config.ML_BILLING_PRINT_ENABLED) {
    for (const row of await dueRows([WS.READY_TO_PRINT])) {
      if (!(await claim(row.id, WS.READY_TO_PRINT, WS.READY_TO_PRINT))) continue
      if (await printClaimed(row)) printed++
    }
  }

  const { count, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('id', { count: 'exact', head: true })
    .eq('workflow_status', WS.READY_TO_PRINT)
  if (error) throw dbError('contar READY_TO_PRINT', error)
  return { xmlChecked, printed, waitingPrint: count ?? 0 }
}

async function dueRows(statuses: MlBillingStatus[]) {
  const now = iso(new Date())
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .in('workflow_status', statuses)
    .or(`next_attempt_at.is.null,next_attempt_at.lte."${now}"`)
    .order('sla_expected_date', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true })
    .limit(BATCH)
  if (error) throw dbError(`fila ${statuses.join('/')}`, error)
  return data
}

// ---------------------------------------------------------------------------
// INVOICED / XML_SENT: confere no ML
// ---------------------------------------------------------------------------

/** A linha deve estar travada (claim) em INVOICED ou XML_SENT. */
async function advanceClaimed(row: ShipmentRow): Promise<void> {
  const config = loadMlBillingConfig()
  const sid = row.ml_shipment_id
  let status = row.workflow_status as MlBillingStatus
  try {
    const shipment = await getShipment(sid)
    const invoice =
      status === WS.XML_SENT ? { fiscal_key: row.nfe_chave } : await getInvoiceData(sid)
    const decision = fulfillmentDecision(shipment, invoice, row.nfe_chave)
    const mlFields = { ml_status: shipment.status, ml_substatus: shipment.substatus }

    if (decision.kind === 'cancelled') {
      await toManual(
        row,
        status,
        `${decision.reason}: cancele a NF-e ${row.nfe_numero ?? ''} na Magazord`.trim(),
        mlFields,
        'ENVIO_CANCELADO',
      )
      return
    }

    if (decision.kind === 'wait_xml') {
      const since = new Date(row.invoice_requested_at ?? row.created_at).getTime()
      if (Date.now() - since > config.ML_BILLING_XML_WAIT_TIMEOUT_MINUTES * 60_000) {
        await toManual(
          row,
          status,
          `O XML da NF-e ${row.nfe_numero ?? ''} não apareceu no ML em ${config.ML_BILLING_XML_WAIT_TIMEOUT_MINUTES} min. Confira a integração Magazord ➔ ML e envie o XML pelo painel do ML.`,
          mlFields,
          'XML_NAO_ENVIADO',
        )
        return
      }
      await transition(row.id, status, status, {
        ...mlFields,
        next_attempt_at: iso(minutesFromNow(1)),
      })
      return
    }

    // daqui em diante o XML está no ML
    if (status === WS.INVOICED) {
      await transition(row.id, WS.INVOICED, WS.XML_SENT, { ...mlFields, attempts: 0 })
      await logEvent(sid, WS.XML_SENT, `XML da NF-e ${row.nfe_numero ?? ''} confirmado no ML`)
      status = WS.XML_SENT
    }

    if (decision.kind === 'wait_label') {
      await transition(row.id, WS.XML_SENT, WS.XML_SENT, {
        ...mlFields,
        next_attempt_at: iso(minutesFromNow(1)),
      })
      return
    }

    await transition(row.id, WS.XML_SENT, WS.READY_TO_PRINT, {
      ...mlFields,
      attempts: 0,
      last_error: null,
      next_attempt_at: null,
    })
    await logEvent(sid, WS.READY_TO_PRINT, 'Etiqueta liberada no ML')

    if (decision.kind === 'dispatched') {
      // alguém já imprimiu e despachou por fora: nada a imprimir
      await transition(row.id, WS.READY_TO_PRINT, WS.PRINTED, {
        last_error: `Envio já despachado no ML (${shipment.status}); nada impresso pelo worker`,
      })
      await logEvent(sid, WS.PRINTED, `Envio já despachado no ML (${shipment.status})`)
    }
  } catch (e) {
    const err = toHttpError(e, 'MercadoLivre')
    const attempts = row.attempts + 1
    if (attempts >= config.ML_BILLING_PRINT_MAX_ATTEMPTS) {
      await toManual(
        row,
        status,
        `Falha ao conferir o envio no ML: ${err.message} (após ${attempts} tentativas)`,
        errorPayload(err),
        'XML_NAO_ENVIADO',
        attempts,
      )
      return
    }
    await transition(row.id, status, status, {
      attempts,
      last_error: err.message,
      next_attempt_at: iso(minutesFromNow(2 ** (attempts - 1))),
    })
  }
}

// ---------------------------------------------------------------------------
// READY_TO_PRINT: DANFE + etiqueta
// ---------------------------------------------------------------------------

interface PrintParts {
  danfe: boolean
  label: boolean
}

/** Baixa tudo antes de imprimir qualquer coisa; imprime o DANFE e depois a etiqueta. */
async function printDocuments(row: ShipmentRow, parts: PrintParts, done: PrintParts) {
  const nf = row.nfe_id ?? row.nfe_chave
  if (parts.danfe && !nf) throw new HttpError('Envio sem NF-e registrada', 'business')
  const [pdf, labelBody] = await Promise.all([
    parts.danfe && nf ? getDanfePdf(nf) : null,
    parts.label ? getLabelZpl(row.ml_shipment_id) : null,
  ])
  const zpl = labelBody ? zplFromLabelResponse(labelBody) : null
  if (pdf) {
    await printPdf(pdf, `DANFE NF ${row.nfe_numero ?? nf} - envio ${row.ml_shipment_id}`)
    done.danfe = true
  }
  if (zpl) {
    await printZpl(zpl)
    done.label = true
  }
}

/** A linha deve estar travada (claim) em READY_TO_PRINT. Retorna true se imprimiu. */
async function printClaimed(row: ShipmentRow): Promise<boolean> {
  const config = loadMlBillingConfig()
  const sid = row.ml_shipment_id
  const done: PrintParts = { danfe: false, label: false }
  try {
    await printDocuments(row, { danfe: true, label: true }, done)
  } catch (e) {
    const err = toHttpError(e, 'Impressão')
    const attempts = row.attempts + 1
    if (done.danfe) {
      // não repetimos sozinhos para não duplicar o DANFE
      await toManual(
        row,
        WS.READY_TO_PRINT,
        `DANFE impresso, mas a etiqueta falhou: ${err.message}. Reimprima só a etiqueta pelo menu (bun run billing).`,
        errorPayload(err),
        'ERRO_IMPRESSAO',
        attempts,
      )
      return false
    }
    if (err.kind === 'business' || attempts >= config.ML_BILLING_PRINT_MAX_ATTEMPTS) {
      await toManual(
        row,
        WS.READY_TO_PRINT,
        `Falha ao imprimir: ${err.message}${err.kind === 'business' ? '' : ` (após ${attempts} tentativas)`}`,
        errorPayload(err),
        'ERRO_IMPRESSAO',
        attempts,
      )
      return false
    }
    const delayMin = 2 ** (attempts - 1)
    await transition(row.id, WS.READY_TO_PRINT, WS.READY_TO_PRINT, {
      attempts,
      last_error: err.message,
      next_attempt_at: iso(minutesFromNow(delayMin)),
    })
    logger.warn(
      { sid, attempts, delayMin, err: err.message },
      'Falha ao imprimir; nova tentativa agendada',
    )
    return false
  }

  await transition(row.id, WS.READY_TO_PRINT, WS.PRINTED, {
    printed_at: iso(new Date()),
    attempts: 0,
    last_error: null,
    last_error_payload: null,
    next_attempt_at: null,
  })
  await logEvent(sid, WS.PRINTED, `DANFE da NF ${row.nfe_numero ?? '-'} e etiqueta impressos`)
  logger.info({ sid, nf: row.nfe_numero }, 'DANFE e etiqueta impressos')
  return true
}

// ---------------------------------------------------------------------------
// Ações sob demanda (menu)
// ---------------------------------------------------------------------------

export type FulfillmentNowOutcome = 'processed' | 'busy' | 'not_actionable'

/**
 * Leva um envio adiante agora, ignorando o agendamento: confere o XML no ML e,
 * se a etiqueta já estiver liberada, imprime (mesmo com a impressão automática desligada).
 */
export async function fulfillShipmentNow(row: ShipmentRow): Promise<FulfillmentNowOutcome> {
  const status = row.workflow_status as MlBillingStatus
  if (status === WS.INVOICED || status === WS.XML_SENT) {
    if (!(await claim(row.id, status, status))) return 'busy'
    await advanceClaimed(row)
    const fresh = await reload(row.id)
    if (fresh?.workflow_status !== WS.READY_TO_PRINT) return 'processed'
    row = fresh
  } else if (status !== WS.READY_TO_PRINT) {
    return 'not_actionable'
  }
  if (!(await claim(row.id, WS.READY_TO_PRINT, WS.READY_TO_PRINT))) return 'busy'
  await printClaimed(row)
  return 'processed'
}

/** Reimpressão manual: não muda o status, só registra o evento. */
export async function reprintShipment(row: ShipmentRow, parts: PrintParts): Promise<void> {
  const done: PrintParts = { danfe: false, label: false }
  try {
    await printDocuments(row, parts, done)
  } finally {
    const what = [done.danfe && 'DANFE', done.label && 'etiqueta'].filter(Boolean).join(' e ')
    if (what) await logEvent(row.ml_shipment_id, 'REPRINT', `Reimpressão manual: ${what}`)
  }
}

async function reload(id: number) {
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .eq('id', id)
    .maybeSingle()
  if (error) throw dbError('recarregar envio', error)
  return data
}
