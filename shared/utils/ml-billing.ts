// Regras puras (sem I/O) da automação de faturamento ML -> Magazord.
import {
  ML_BILLING_STATUS as WS,
  type MlBillingMlInvoiceData,
  type MlBillingMlOrder,
  type MlBillingMlShipment,
  type MlBillingMlSla,
  type MlBillingShipmentDecision,
  type MlBillingShipmentGroup,
  type MlBillingStatus,
  type MzBillingNotaFiscal,
  type MzBillingPedido,
} from '../types/ml-billing'

export const ML_BILLING_TIMEZONE = 'America/Sao_Paulo'
export const ML_BILLING_DEFAULT_LOGISTIC_TYPES = ['cross_docking', 'xd_drop_off', 'xd_same_day']

// --- Datas ------------------------------------------------------------------------

/** Data local (YYYY-MM-DD) de um instante em um fuso horário. */
export function mlBillingLocalDate(date: Date, timeZone = ML_BILLING_TIMEZONE): string {
  // en-CA formata como YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

/** true se o prazo de despacho (expected_date) cai hoje ou já passou, no fuso informado. */
export function isDueByToday(expectedDate: Date, now: Date, timeZone = ML_BILLING_TIMEZONE) {
  return mlBillingLocalDate(expectedDate, timeZone) <= mlBillingLocalDate(now, timeZone)
}

export function minutesFromNow(minutes: number, now = new Date()): Date {
  return new Date(now.getTime() + minutes * 60_000)
}

// --- Entrada no fluxo -------------------------------------------------------------

export function logisticTypeOf(s: MlBillingMlShipment): string | null {
  return s.logistic?.type ?? s.logistic_type ?? null
}

const FINAL_SHIPMENT_STATUSES = ['cancelled', 'shipped', 'delivered', 'not_delivered', 'returned']

/** Regra de entrada: Coletas/Places em ready_to_ship + invoice_pending. */
export function evaluateShipment(
  s: MlBillingMlShipment,
  allowedLogisticTypes: string[],
): MlBillingShipmentDecision {
  const type = logisticTypeOf(s)
  if (!type || !allowedLogisticTypes.includes(type)) {
    return { kind: 'skip', reason: `logística ${type ?? 'desconhecida'} fora do fluxo` }
  }
  if (FINAL_SHIPMENT_STATUSES.includes(s.status)) {
    return { kind: 'skip', reason: `envio ${s.status}` }
  }
  if (s.status === 'ready_to_ship') {
    if (s.substatus === 'invoice_pending') return { kind: 'eligible' }
    return {
      kind: 'skip',
      reason: `ready_to_ship/${s.substatus ?? '-'}: NF já importada ou fora do fluxo`,
    }
  }
  // pending, handling (inclui substatus buffering) etc.
  return { kind: 'wait', reason: `${s.status}/${s.substatus ?? '-'}` }
}

/**
 * Pronto para faturar hoje? Sem SLA (o ML às vezes não calcula) faturamos
 * para não perder o prazo de despacho.
 */
export function slaDecision(
  sla: MlBillingMlSla | null,
  now: Date,
  timeZone = ML_BILLING_TIMEZONE,
): { due: boolean; expectedDate: Date | null } {
  if (!sla?.expected_date) return { due: true, expectedDate: null }
  const expectedDate = new Date(sla.expected_date)
  if (Number.isNaN(expectedDate.getTime())) return { due: true, expectedDate: null }
  return { due: isDueByToday(expectedDate, now, timeZone), expectedDate }
}

// --- Carrinho (pack) --------------------------------------------------------------

/**
 * Agrupa pedidos pelo envio. Num carrinho (pack) vários order_id compartilham
 * o mesmo shipment: faturamos uma vez por shipment.
 */
export function groupOrdersByShipment(orders: MlBillingMlOrder[]): MlBillingShipmentGroup[] {
  const groups = new Map<string, MlBillingShipmentGroup>()
  for (const o of orders) {
    const shipmentId = o.shipping?.id ? String(o.shipping.id) : null
    if (!shipmentId) continue
    const g = groups.get(shipmentId) ?? { shipmentId, packId: null, orderIds: [] }
    if (o.pack_id && !g.packId) g.packId = String(o.pack_id)
    if (!g.orderIds.includes(String(o.id))) g.orderIds.push(String(o.id))
    groups.set(shipmentId, g)
  }
  for (const g of groups.values()) g.orderIds.sort()
  return [...groups.values()]
}

/** Códigos para procurar o pedido na Magazord: pack primeiro, depois cada order. */
export function marketplaceCodes(g: Pick<MlBillingShipmentGroup, 'packId' | 'orderIds'>) {
  return [...new Set([...(g.packId ? [g.packId] : []), ...g.orderIds])]
}

// --- Máquina de estados -----------------------------------------------------------

/** Transições permitidas. Mesmo status = apenas renovar a trava. */
const TRANSITIONS: Record<MlBillingStatus, MlBillingStatus[]> = {
  PENDING_SLA: [WS.PENDING_SLA, WS.READY_TO_INVOICE, WS.SKIPPED],
  READY_TO_INVOICE: [WS.READY_TO_INVOICE, WS.PENDING_SLA, WS.INVOICING, WS.SKIPPED],
  INVOICING: [WS.READY_TO_INVOICE, WS.AWAITING_NFE, WS.INVOICED, WS.ERROR_MANUAL, WS.SKIPPED],
  AWAITING_NFE: [WS.AWAITING_NFE, WS.INVOICED, WS.ERROR_MANUAL],
  INVOICED: [WS.INVOICED, WS.XML_SENT, WS.ERROR_MANUAL],
  XML_SENT: [WS.XML_SENT, WS.READY_TO_PRINT, WS.ERROR_MANUAL],
  READY_TO_PRINT: [WS.READY_TO_PRINT, WS.PRINTED, WS.ERROR_MANUAL],
  PRINTED: [],
  // com NF-e já emitida a exceção volta para INVOICED (confere XML e imprime de novo)
  ERROR_MANUAL: [WS.READY_TO_INVOICE, WS.INVOICED, WS.PRINTED, WS.SKIPPED],
  SKIPPED: [],
}

/** Status que a ingestão ainda pode reavaliar (antes de qualquer ação na Magazord). */
export const ML_BILLING_REEVALUABLE: MlBillingStatus[] = [WS.PENDING_SLA, WS.READY_TO_INVOICE]

export function isMlBillingStatus(value: unknown): value is MlBillingStatus {
  return typeof value === 'string' && Object.hasOwn(TRANSITIONS, value)
}

export function canTransition(from: MlBillingStatus, to: MlBillingStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false
}

export function assertTransition(from: MlBillingStatus, to: MlBillingStatus): void {
  if (!canTransition(from, to)) throw new Error(`Transição inválida: ${from} -> ${to}`)
}

// --- Classificação de erros HTTP --------------------------------------------------

/**
 * business  -> erro de regra (400/404/422...): não adianta repetir, vai para a fila de exceções.
 * transient -> rede, timeout, 429, 5xx: repetir com backoff.
 * auth      -> 401/403: credencial/token; repetir depois e alertar.
 */
export type MlBillingErrorKind = 'business' | 'transient' | 'auth'

export function classifyHttpStatus(status: number | undefined): MlBillingErrorKind {
  if (status === undefined) return 'transient'
  if (status === 401 || status === 403) return 'auth'
  if (status === 408 || status === 429 || status >= 500) return 'transient'
  return 'business'
}

// --- Magazord ---------------------------------------------------------------------

/** Situações do pedido (https://docs-v2.api.magazord.com.br/definicao-dos-dados) */
export const MZ_SITUACAO = {
  NF_EMITIDA: 6,
  TRANSPORTE: 7,
  ENTREGUE: 8,
  FATURAMENTO_INICIADO: 23,
  NF_CANCELADA: 26,
  NF_DENEGADA: 28,
} as const

/** pedidoSituacaoTipo = 3 -> Cancelado (2, 14, 24) */
export const MZ_TIPO_CANCELADO = 3

const SITUACOES_JA_FATURADO: number[] = [
  MZ_SITUACAO.NF_EMITIDA,
  MZ_SITUACAO.TRANSPORTE,
  MZ_SITUACAO.ENTREGUE,
]

const isChaveValida = (c?: string | null): c is string => !!c && /^\d{44}$/.test(c)

/** Escolhe o rastreio (entrega) a faturar: o único, ou o primeiro ainda sem NF. */
export function pickRastreioId(p: MzBillingPedido): number | null {
  const rastreios = p.arrayPedidoRastreio ?? []
  const semNota = rastreios.find(
    (r) => !(r.pedidoNotaFiscal ?? []).some((n) => isChaveValida(n.chave)),
  )
  return (semNota ?? rastreios[0])?.id ?? null
}

/** NF-e já emitida (com chave) para o pedido/rastreio, se houver. */
export function findNfe(p: MzBillingPedido, rastreioId?: number | null) {
  for (const r of p.arrayPedidoRastreio ?? []) {
    if (rastreioId && r.id !== rastreioId) continue
    const nf = (r.pedidoNotaFiscal ?? []).find((n) => isChaveValida(n.chave))
    if (nf) return nf
  }
  return null
}

/** Pedido já está em situação de NF emitida e com a chave disponível. */
export function nfeAutorizada(
  p: MzBillingPedido,
  rastreioId?: number | null,
): MzBillingNotaFiscal | null {
  if (!SITUACOES_JA_FATURADO.includes(p.pedidoSituacao)) return null
  return findNfe(p, rastreioId)
}

// --- Console de faturamento -------------------------------------------------------

/**
 * Extrai IDs do Mercado Livre (envio, pack ou pedido) de um texto livre:
 * aceita separação por espaço, vírgula, ponto e vírgula ou quebra de linha.
 * Só mantém números (IDs do ML são numéricos), sem repetir e na ordem digitada.
 */
export function parseMlIdList(text: string): string[] {
  const ids = text.match(/\d{6,}/g) ?? []
  return [...new Set(ids)]
}

// --- Etapa 2: XML no ML e impressão -------------------------------------------------

/** Status do envio no ML que já não precisam (nem aceitam) impressão de etiqueta. */
const ML_ALREADY_DISPATCHED = ['shipped', 'delivered', 'not_delivered']

export type MlFulfillmentDecision =
  | { kind: 'wait_xml' }
  | { kind: 'wait_label' }
  | { kind: 'ready_to_print' }
  | { kind: 'dispatched' }
  | { kind: 'cancelled'; reason: string }

/**
 * Decide o próximo passo de um envio já faturado, a partir do que o ML mostra.
 * A Magazord envia o XML ao ML sozinha: consideramos o XML entregue quando o ML
 * mostra a mesma chave da NF-e ou quando o envio já saiu de `invoice_pending`.
 */
export function fulfillmentDecision(
  shipment: Pick<MlBillingMlShipment, 'status' | 'substatus'>,
  invoice: MlBillingMlInvoiceData | null,
  nfeChave: string | null,
): MlFulfillmentDecision {
  if (shipment.status === 'cancelled') {
    return { kind: 'cancelled', reason: 'Envio cancelado no ML com NF-e já emitida' }
  }
  if (ML_ALREADY_DISPATCHED.includes(shipment.status)) return { kind: 'dispatched' }
  const keyMatches = Boolean(nfeChave && invoice?.fiscal_key === nfeChave)
  const leftInvoicePending =
    shipment.status === 'ready_to_ship' && shipment.substatus !== 'invoice_pending'
  if (!keyMatches && !leftInvoicePending) return { kind: 'wait_xml' }
  if (
    shipment.status === 'ready_to_ship' &&
    (shipment.substatus === 'ready_to_print' || shipment.substatus === 'printed')
  ) {
    return { kind: 'ready_to_print' }
  }
  return { kind: 'wait_label' }
}
