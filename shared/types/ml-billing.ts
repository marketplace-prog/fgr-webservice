import type { Database } from './database.types'

/**
 * Status do fluxo de faturamento de um envio do Mercado Livre.
 * PENDING_SLA -> READY_TO_INVOICE -> INVOICING -> AWAITING_NFE -> INVOICED
 * (etapa 2: -> XML_SENT -> READY_TO_PRINT -> PRINTED), mais ERROR_MANUAL e SKIPPED.
 */
export const ML_BILLING_STATUS = {
  PENDING_SLA: 'PENDING_SLA',
  READY_TO_INVOICE: 'READY_TO_INVOICE',
  INVOICING: 'INVOICING',
  AWAITING_NFE: 'AWAITING_NFE',
  INVOICED: 'INVOICED',
  XML_SENT: 'XML_SENT',
  READY_TO_PRINT: 'READY_TO_PRINT',
  PRINTED: 'PRINTED',
  ERROR_MANUAL: 'ERROR_MANUAL',
  SKIPPED: 'SKIPPED',
} as const

export type MlBillingStatus = (typeof ML_BILLING_STATUS)[keyof typeof ML_BILLING_STATUS]

export const ML_BILLING_STATUS_LABELS: Record<MlBillingStatus, string> = {
  PENDING_SLA: 'Aguardando data de despacho',
  READY_TO_INVOICE: 'Pronto para faturar',
  INVOICING: 'Faturando',
  AWAITING_NFE: 'Aguardando NF-e',
  INVOICED: 'Faturado',
  XML_SENT: 'XML enviado',
  READY_TO_PRINT: 'Pronto para imprimir',
  PRINTED: 'Impresso',
  ERROR_MANUAL: 'Exceção',
  SKIPPED: 'Ignorado',
}

export type MlBillingShipmentRow = Database['public']['Tables']['ml_billing_shipments']['Row']
export type MlBillingShipmentUpdate = Database['public']['Tables']['ml_billing_shipments']['Update']
export type MlBillingEventRow = Database['public']['Tables']['ml_billing_events']['Row']

/** Envio exibido no painel (sem payloads volumosos nem campos internos de trava). */
export type MlBillingShipment = Omit<MlBillingShipmentRow, 'last_error_payload' | 'locked_until'>

export interface MlBillingSummaryResponse {
  counts: Partial<Record<MlBillingStatus, number>>
  lastActivityAt: string | null
}

export interface MlBillingShipmentsResponse {
  shipments: MlBillingShipment[]
}

export interface MlBillingEventsResponse {
  events: MlBillingEventRow[]
}

// --- Contratos mínimos das APIs externas usados pelas regras puras ---------------

/** GET /shipments/{id} do ML com header x-format-new: true */
export interface MlBillingMlShipment {
  id: number
  status: string
  substatus: string | null
  logistic?: { mode?: string; type?: string; direction?: string }
  /** formato antigo, mantido por segurança */
  logistic_type?: string
  tags?: string[]
}

/** GET /shipments/{id}/invoice_data do ML (só os campos usados) */
export interface MlBillingMlInvoiceData {
  fiscal_key?: string | null
  invoice_number?: string | null
  invoice_serie?: string | null
}

/** GET /shipments/{id}/sla do ML */
export interface MlBillingMlSla {
  status: string
  service?: string | null
  expected_date: string | null
  last_updated?: string
}

/** Pedido do ML (apenas campos usados para consolidar por envio). */
export interface MlBillingMlOrder {
  id: number
  status: string
  pack_id: number | null
  shipping: { id: number | null } | null
  date_created: string
}

export interface MlBillingShipmentGroup {
  shipmentId: string
  packId: string | null
  orderIds: string[]
}

export type MlBillingShipmentDecision =
  | { kind: 'eligible' }
  /** nunca vai entrar no fluxo (outra logística, cancelado, já despachado, NF já importada) */
  | { kind: 'skip'; reason: string }
  /** ainda pode entrar (buffering, pending, handling...): reavaliar depois */
  | { kind: 'wait'; reason: string }

// --- Magazord -------------------------------------------------------------------

export interface MzBillingNotaFiscal {
  id: number
  numero: number
  serieLegal?: number
  dataEmissao?: string
  chave?: string | null
  situacaoDescricao?: string
}

export interface MzBillingPedidoRastreio {
  id: number
  situacao?: number
  pedidoSituacao?: number
  pedidoNotaFiscal?: MzBillingNotaFiscal[]
}

/** GET /v2/site/pedido/{codigo} */
export interface MzBillingPedido {
  id: number
  codigo: string
  codigoMarketplace?: string | null
  pedidoSituacao: number
  pedidoSituacaoDescricao?: string
  pedidoSituacaoTipo?: number
  arrayPedidoRastreio?: MzBillingPedidoRastreio[]
}
