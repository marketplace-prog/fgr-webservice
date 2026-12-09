// Tela do console interativo do worker (funções puras: estado -> texto com cores ANSI).
import {
  ML_BILLING_STATUS as WS,
  ML_BILLING_STATUS_LABELS,
  type MlBillingStatus,
} from '../../shared/types/ml-billing'
import { isMlBillingStatus } from '../../shared/utils/ml-billing'
import type { FulfillmentCycleResult } from './fulfillment'
import type { IngestResult } from './ingest'
import type { InvoiceCycleResult } from './invoice'
import type { LogEntry } from './logger'

const ESC = '\x1b['
export const ansi = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  red: `${ESC}31m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  inverse: `${ESC}7m`,
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g
export const stripAnsi = (text: string) => text.replace(ANSI_PATTERN, '')

/** Trecho de linha: texto + estilos ANSI. */
type Seg = [text: string, ...styles: string[]]

/** Monta uma linha cortando no limite de colunas visíveis (o corte ignora os códigos ANSI). */
export function line(width: number, ...segs: Seg[]): string {
  let out = ''
  let used = 0
  for (const [text, ...styles] of segs) {
    if (used >= width) break
    const chars = [...text.replace(/[\r\n\t]+/g, ' ')].slice(0, width - used)
    used += chars.length
    const part = chars.join('')
    out += styles.length ? `${styles.join('')}${part}${ansi.reset}` : part
  }
  return out
}

const pad = (text: string, size: number) => {
  const chars = [...text]
  return chars.length >= size ? `${chars.slice(0, size - 1).join('')} ` : text.padEnd(size)
}

// --- Formatação -------------------------------------------------------------------

const TZ = 'America/Sao_Paulo'
const clockFmt = new Intl.DateTimeFormat('pt-BR', {
  timeZone: TZ,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
const shortTimeFmt = new Intl.DateTimeFormat('pt-BR', {
  timeZone: TZ,
  hour: '2-digit',
  minute: '2-digit',
})
const dayFmt = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit' })

export const fmtClock = (d: Date) => clockFmt.format(d)
export const fmtShortTime = (d: Date) => shortTimeFmt.format(d)
export const fmtDay = (d: Date) => dayFmt.format(d)

/** 75_000 -> "1:15"; negativos viram "0:00". */
export function fmtCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 15_900_000 -> "4h25"; abaixo de 1h -> "35 min". */
export function fmtDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`
}

export function summarizeIngest(result: IngestResult): string {
  const by = (d: IngestResult['report'][number]['decision']) =>
    result.report.filter((r) => r.decision === d).length
  const decisions = [
    `${by('READY_TO_INVOICE')} prontos`,
    `${by('PENDING_SLA')} aguard. despacho`,
    `${by('WAIT')} esperando ML`,
    `${by('SKIP')} ignorados`,
  ].join(' · ')
  return `${result.shipmentsChecked} envios: ${decisions}`
}

export function summarizeInvoice(result: InvoiceCycleResult): string {
  if (!result.invoicing && !result.awaitingChecked && !result.recovered) return 'fila vazia'
  const parts = [`${result.invoicing} faturando`, `${result.awaitingChecked} conferindo NF-e`]
  if (result.recovered) parts.push(`${result.recovered} recuperados`)
  return parts.join(' · ')
}

export function summarizeFulfillment(result: FulfillmentCycleResult): string {
  if (!result.xmlChecked && !result.printed && !result.waitingPrint) return 'nada a imprimir'
  const parts = [`${result.xmlChecked} conferidos no ML`, `${result.printed} impressos`]
  if (result.waitingPrint) parts.push(`${result.waitingPrint} aguardando impressão`)
  return parts.join(' · ')
}

function fmtValue(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 80)
  return String(value)
}

/** Linha de atividade legível a partir de uma entrada do logger. */
export function describeLogEntry(entry: LogEntry): string {
  const { alert, ...rest } = entry.fields as { alert?: { tipo?: string; mensagem?: string } }
  if (alert) return `${entry.msg} ${alert.tipo ?? ''}: ${alert.mensagem ?? ''}`.trim()
  const extras = Object.entries(rest)
    .map(([k, v]) => `${k}=${fmtValue(v)}`)
    .join(' ')
  return extras ? `${entry.msg}  ${extras}` : entry.msg
}

// --- Estado -----------------------------------------------------------------------

export interface ConsoleLoopView {
  label: string
  running: boolean
  paused: boolean
  lastFinishedAt: Date | null
  lastError: string | null
  summary: string | null
  nextRunAt: Date | null
}

export interface ConsoleQueueRow {
  shipmentId: string
  status: string
  slaExpectedDate: string | null
  mzCodigoPedido: string | null
  attempts: number
  detail: string | null
}

export interface ConsoleState {
  now: Date
  invoiceEnabled: boolean
  /** impressão automática do DANFE e da etiqueta (undefined = não exibir) */
  printEnabled?: boolean
  alertsConfigured: boolean
  sellerNickname: string | null
  tokenExpiresAt: Date | null
  loops: ConsoleLoopView[]
  counts: Partial<Record<MlBillingStatus, number>> | null
  queue: ConsoleQueueRow[]
  activity: LogEntry[]
  dbError: string | null
  busy: string | null
}

const STATUS_COLOR: Record<MlBillingStatus, string> = {
  PENDING_SLA: ansi.cyan,
  READY_TO_INVOICE: ansi.yellow,
  INVOICING: ansi.yellow,
  AWAITING_NFE: ansi.yellow,
  INVOICED: ansi.green,
  XML_SENT: ansi.green,
  READY_TO_PRINT: ansi.green,
  PRINTED: ansi.green,
  ERROR_MANUAL: ansi.red,
  SKIPPED: ansi.dim,
}

const statusLabel = (status: string) =>
  isMlBillingStatus(status) ? ML_BILLING_STATUS_LABELS[status] : status
const statusColor = (status: string) => (isMlBillingStatus(status) ? STATUS_COLOR[status] : '')

/** Rótulos curtos para a linha de contagem caber em 80 colunas. */
const COUNT_ROWS: [MlBillingStatus, string][][] = [
  [
    [WS.ERROR_MANUAL, 'Exceções'],
    [WS.READY_TO_INVOICE, 'Prontos'],
    [WS.INVOICING, 'Faturando'],
    [WS.AWAITING_NFE, 'Aguard. NF-e'],
    [WS.PENDING_SLA, 'Aguard. despacho'],
  ],
  [
    [WS.INVOICED, 'Faturados'],
    [WS.XML_SENT, 'XML no ML'],
    [WS.READY_TO_PRINT, 'A imprimir'],
    [WS.PRINTED, 'Impressos'],
    [WS.SKIPPED, 'Ignorados'],
  ],
]

function section(width: number, title: string): string {
  const head = `── ${title} `
  return line(
    width,
    [head, ansi.bold, ansi.blue],
    ['─'.repeat(Math.max(0, width - head.length)), ansi.blue],
  )
}

const LEVEL_STYLE: Record<LogEntry['level'], [string, string]> = {
  debug: ['DBG ', ansi.dim],
  info: ['INFO', ansi.green],
  warn: ['AVIS', ansi.yellow],
  error: ['ERRO', ansi.red],
}

/** Renderiza a tela inteira (uma string por linha, já cortadas em `width`). */
export function renderConsole(state: ConsoleState, width: number, height: number): string[] {
  const w = Math.max(40, width)
  const out: string[] = []

  // Cabeçalho
  const title = ' FGR · Faturamento automático Mercado Livre → Magazord '
  const clock = ` ${fmtDay(state.now)} ${fmtClock(state.now)} `
  out.push(
    line(
      w,
      [title, ansi.bold, ansi.inverse],
      [' '.repeat(Math.max(1, w - [...title].length - clock.length))],
      [clock, ansi.dim],
    ),
  )

  const mode: Seg = state.invoiceEnabled
    ? [' FATURAMENTO LIGADO (emite NF-e) ', ansi.bold, ansi.red, ansi.inverse]
    : [' MODO SEGURO (não emite NF-e) ', ansi.bold, ansi.green, ansi.inverse]
  let token: Seg = ['Token ML: desconhecido', ansi.dim]
  if (state.tokenExpiresAt) {
    const left = state.tokenExpiresAt.getTime() - state.now.getTime()
    if (left <= 0) token = ['Token ML: EXPIRADO (reconecte no painel)', ansi.red, ansi.bold]
    else if (left < 10 * 60_000)
      token = [`Token ML: renova em breve (${fmtDuration(left)})`, ansi.yellow]
    else
      token = [`Token ML: válido até ${fmtShortTime(state.tokenExpiresAt)} (${fmtDuration(left)})`]
  }
  out.push(
    line(
      w,
      mode,
      ['  '],
      [state.sellerNickname ? `Conta ${state.sellerNickname} · ` : ''],
      token,
      ['  ·  Alertas Discord: '],
      state.alertsConfigured ? ['ok', ansi.green] : ['não configurado', ansi.yellow],
      ...(state.printEnabled === undefined
        ? []
        : ([
            ['  ·  Impressão: '],
            state.printEnabled ? ['automática', ansi.green] : ['manual (menu)', ansi.yellow],
          ] as Seg[])),
    ),
  )
  out.push(state.busy ? line(w, [` ${state.busy}`, ansi.magenta, ansi.bold]) : '')

  // Ciclos
  out.push(section(w, 'CICLOS'))
  for (const loop of state.loops) {
    let status: Seg
    if (loop.running) status = ['● rodando…      ', ansi.yellow, ansi.bold]
    else if (loop.paused) status = ['❚❚ pausado      ', ansi.magenta]
    else if (loop.nextRunAt)
      status = [
        pad(`○ próxima ${fmtCountdown(loop.nextRunAt.getTime() - state.now.getTime())}`, 16),
        ansi.dim,
      ]
    else status = ['○ parado        ', ansi.dim]
    const last = loop.lastFinishedAt ? `${fmtClock(loop.lastFinishedAt)} → ` : 'ainda não rodou'
    out.push(
      line(
        w,
        [` ${pad(loop.label, 13)}`, ansi.bold],
        status,
        [last, ansi.dim],
        loop.lastError ? [`falhou: ${loop.lastError}`, ansi.red] : [loop.summary ?? ''],
      ),
    )
  }

  // Fila
  out.push(section(w, 'FILA NO SUPABASE'))
  if (state.dbError) {
    out.push(line(w, [` Erro ao consultar: ${state.dbError}`, ansi.red]))
  } else if (!state.counts) {
    out.push(line(w, [' carregando…', ansi.dim]))
  } else {
    for (const row of COUNT_ROWS) {
      const segs: Seg[] = [[' ']]
      row.forEach(([status, label], i) => {
        const n = state.counts?.[status] ?? 0
        if (i) segs.push([' · ', ansi.dim])
        segs.push([`${label} `])
        segs.push([String(n), ansi.bold, n ? STATUS_COLOR[status] : ansi.dim])
      })
      out.push(line(w, ...segs))
    }
  }

  // Em andamento e exceções
  out.push(section(w, 'EM ANDAMENTO E EXCEÇÕES'))
  if (!state.queue.length) {
    out.push(line(w, [' Nenhum envio em andamento ou em exceção.', ansi.dim]))
  } else {
    out.push(
      line(w, [
        ` ${pad('Envio ML', 14)}${pad('Status', 28)}${pad('Despacho', 10)}${pad('Pedido MZ', 16)}Detalhe`,
        ansi.dim,
      ]),
    )
    for (const row of state.queue.slice(0, 8)) {
      const tries = row.attempts > 0 ? ` (${row.attempts}x)` : ''
      out.push(
        line(
          w,
          [` ${pad(row.shipmentId, 14)}`],
          [pad(`${statusLabel(row.status)}${tries}`, 28), statusColor(row.status)],
          [pad(row.slaExpectedDate ? fmtDay(new Date(row.slaExpectedDate)) : '—', 10)],
          [pad(row.mzCodigoPedido ?? '—', 16)],
          [row.detail ?? '', row.status === WS.ERROR_MANUAL ? ansi.red : ansi.dim],
        ),
      )
    }
  }

  // Atividade (ocupa o espaço restante)
  out.push(section(w, 'ATIVIDADE'))
  const footer = [
    line(w, ['─'.repeat(w), ansi.blue]),
    line(
      w,
      [' [c]', ansi.bold, ansi.cyan],
      [' captura '],
      ['[f]', ansi.bold, ansi.cyan],
      [' fatura '],
      ['[i]', ansi.bold, ansi.cyan],
      [' imprime '],
      ['[d]', ansi.bold, ansi.cyan],
      [' dry-run '],
      ['[p]', ansi.bold, ansi.cyan],
      [' pausa '],
      ['[l]', ansi.bold, ansi.cyan],
      [' limpa '],
      ['[q]', ansi.bold, ansi.cyan],
      [' sair'],
    ),
  ]
  const room = Math.max(3, height - out.length - footer.length)
  const entries = state.activity.slice(-room)
  if (!entries.length) out.push(line(w, [' Sem eventos ainda.', ansi.dim]))
  for (const entry of entries) {
    const [label, color] = LEVEL_STYLE[entry.level]
    out.push(
      line(
        w,
        [` ${fmtClock(entry.time)} `, ansi.dim],
        [label, color, ansi.bold],
        [` ${describeLogEntry(entry)}`, entry.level === 'error' ? ansi.red : ''],
      ),
    )
  }
  while (out.length < height - footer.length) out.push('')
  // terminal pequeno: corta o meio para o rodapé com os atalhos continuar visível
  return [...out.slice(0, Math.max(0, height - footer.length)), ...footer]
}
