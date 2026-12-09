import { loadMlBillingConfig } from './config'
import { errorMessage, logger } from './logger'

export interface MlBillingAlert {
  tipo:
    | 'ERRO_FATURAMENTO'
    | 'ERRO_AUTENTICACAO'
    | 'NFE_TIMEOUT'
    | 'XML_NAO_ENVIADO'
    | 'ENVIO_CANCELADO'
    | 'ERRO_IMPRESSAO'
    | 'ERRO_GERAL'
  mensagem: string
  mlShipmentId?: string
  mzCodigoPedido?: string | null
  detalhe?: unknown
}

/**
 * Envia POST JSON para ML_BILLING_ALERT_WEBHOOK_URL. Inclui `text` (Slack/n8n) e
 * `content` (Discord) com a mesma mensagem. Nunca lança erro.
 */
export async function sendAlert(alert: MlBillingAlert): Promise<void> {
  const text = [
    `⚠️ [${alert.tipo}] ${alert.mensagem}`,
    alert.mlShipmentId ? `Envio ML: ${alert.mlShipmentId}` : null,
    alert.mzCodigoPedido ? `Pedido Magazord: ${alert.mzCodigoPedido}` : null,
  ]
    .filter(Boolean)
    .join('\n')
  logger.warn({ alert }, 'Alerta')

  const url = loadMlBillingConfig().ML_BILLING_ALERT_WEBHOOK_URL
  if (!url) return
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, content: text.slice(0, 2000), ...alert }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) logger.error({ status: res.status }, 'Falha ao enviar alerta')
  } catch (e) {
    logger.error({ err: errorMessage(e) }, 'Falha ao enviar alerta')
  }
}
