/* eslint-disable no-console -- saída de linha de comando */
/**
 * Menu interativo do faturamento Mercado Livre -> Magazord.
 *   bun run billing
 * Reúne todas as opções num só lugar: console ao vivo, faturamento de um envio,
 * faturamento em lote, dry-run e worker contínuo.
 */
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline/promises'
import {
  ML_BILLING_STATUS as WS,
  ML_BILLING_STATUS_LABELS,
  type MlBillingShipmentRow,
} from '../shared/types/ml-billing'
import { isMlBillingStatus, mlBillingLocalDate, parseMlIdList } from '../shared/utils/ml-billing'
import { loadMlBillingConfig, type MlBillingConfig } from '../server/ml-billing/config'
import {
  ansi,
  describeLogEntry,
  fmtClock,
  summarizeIngest,
} from '../server/ml-billing/console-view'
import { billingDb, dbError } from '../server/ml-billing/db'
import { fulfillShipmentNow, reprintShipment } from '../server/ml-billing/fulfillment'
import { runIngest } from '../server/ml-billing/ingest'
import { invoiceShipmentNow, runInvoiceCycle } from '../server/ml-billing/invoice'
import { errorMessage, setLogSink, type LogEntry } from '../server/ml-billing/logger'
import {
  MANUAL_RELEASABLE,
  findShipmentRows,
  markPrintedManually,
  releaseForInvoicing,
  reloadShipment,
} from '../server/ml-billing/manual'

if (!process.stdin.isTTY) {
  console.error('O menu de faturamento precisa de um terminal interativo.')
  process.exit(1)
}

let config: MlBillingConfig
try {
  config = loadMlBillingConfig()
} catch (e) {
  console.error(`Configuração inválida (.env): ${errorMessage(e)}`)
  process.exit(1)
}

const c = (style: string, text: string) => `${style}${text}${ansi.reset}`
const MAX_BATCH_CYCLES = 100
const NFE_WAIT_MS = 3 * 60_000
const NFE_POLL_MS = 15_000

// --- Logs legíveis ---------------------------------------------------------------

const LEVEL_STYLE: Record<LogEntry['level'], string> = {
  debug: ansi.dim,
  info: ansi.cyan,
  warn: ansi.yellow,
  error: ansi.red,
}
setLogSink((entry) => {
  console.log(
    `  ${c(ansi.dim, fmtClock(entry.time))} ${c(LEVEL_STYLE[entry.level], entry.level.padEnd(5))} ${describeLogEntry(entry)}`,
  )
})

// --- Entrada ---------------------------------------------------------------------

let rl: Interface
let busy = false
let cancelRequested = false

function openPrompt() {
  rl = createInterface({ input: process.stdin, output: process.stdout })
  rl.on('SIGINT', () => {
    if (busy) {
      cancelRequested = true
      console.log(c(ansi.yellow, '\n  Interrupção pedida: paro depois do envio atual.'))
      return
    }
    exit()
  })
}

function exit(): never {
  rl?.close()
  console.log('\nAté mais.')
  process.exit(0)
}

const ask = async (question: string) => (await rl.question(question)).trim()

async function confirm(question: string, defaultYes = false): Promise<boolean> {
  const hint = defaultYes ? '[S/n]' : '[s/N]'
  const answer = (await ask(`${question} ${hint} `)).toLowerCase()
  if (!answer) return defaultYes
  return answer === 's' || answer === 'sim' || answer === 'y'
}

/** Roda uma operação longa permitindo Ctrl+C cooperativo. */
async function guarded<T>(fn: () => Promise<T>): Promise<T | undefined> {
  busy = true
  cancelRequested = false
  try {
    return await fn()
  } catch (e) {
    console.log(c(ansi.red, `\n  Erro: ${errorMessage(e)}`))
    return undefined
  } finally {
    busy = false
  }
}

/** Executa outro script do projeto no mesmo terminal e volta ao menu quando ele terminar. */
async function runScript(file: string) {
  rl.close()
  const onSigint = () => {} // o Ctrl+C vai para o processo filho; o menu continua vivo
  process.on('SIGINT', onSigint)
  try {
    await new Promise<void>((done) => {
      const child = spawn(process.execPath, [resolve('scripts', file)], { stdio: 'inherit' })
      child.on('exit', () => done())
      child.on('error', (e) => {
        console.log(c(ansi.red, `Não consegui iniciar ${file}: ${e.message}`))
        done()
      })
    })
  } finally {
    process.off('SIGINT', onSigint)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    openPrompt()
  }
}

// --- Exibição --------------------------------------------------------------------

function statusLabel(status: string) {
  const label = isMlBillingStatus(status) ? ML_BILLING_STATUS_LABELS[status] : status
  const style =
    status === WS.ERROR_MANUAL
      ? ansi.red
      : status === WS.INVOICED || status === WS.XML_SENT || status === WS.PRINTED
        ? ansi.green
        : status === WS.READY_TO_INVOICE || status === WS.AWAITING_NFE
          ? ansi.yellow
          : ansi.dim
  return c(style, `${label} (${status})`)
}

const fmtDate = (iso: string | null) => (iso ? mlBillingLocalDate(new Date(iso)) : '-')

function printShipment(row: MlBillingShipmentRow) {
  console.log(
    `\n  ${c(ansi.bold, `Envio ${row.ml_shipment_id}`)}  ${statusLabel(row.workflow_status)}`,
  )
  console.log(
    `  pedidos ML: ${row.ml_order_ids.join(', ') || '-'}  pack: ${row.ml_pack_id ?? '-'}  logística: ${row.logistic_type ?? '-'}`,
  )
  console.log(
    `  despacho (SLA): ${fmtDate(row.sla_expected_date)}  pedido Magazord: ${row.mz_codigo_pedido ?? '-'}  tentativas: ${row.attempts}`,
  )
  if (row.nfe_numero)
    console.log(c(ansi.green, `  NF-e ${row.nfe_numero}  chave ${row.nfe_chave ?? '-'}`))
  if (row.last_error) console.log(c(ansi.red, `  último erro: ${row.last_error}`))
  if (row.dry_run_result) console.log(c(ansi.dim, `  modo seguro: ${row.dry_run_result}`))
}

function printTable(rows: MlBillingShipmentRow[]) {
  console.table(
    rows.map((r) => ({
      envio: r.ml_shipment_id,
      status: r.workflow_status,
      despacho: fmtDate(r.sla_expected_date),
      magazord: r.mz_codigo_pedido ?? '-',
      nfe: r.nfe_numero ?? '-',
      erro: (r.last_error ?? '').slice(0, 60),
    })),
  )
}

function header() {
  const mode = config.ML_BILLING_INVOICE_ENABLED
    ? c(ansi.red + ansi.bold, 'PRODUÇÃO — emite NF-e de verdade')
    : c(ansi.green + ansi.bold, 'MODO SEGURO — só valida na Magazord, não emite NF-e')
  console.log(`\n${c(ansi.bold, '═══ Faturamento Mercado Livre → Magazord ═══')}`)
  const print = config.ML_BILLING_PRINT_ENABLED
    ? c(ansi.green, 'automática no worker')
    : c(ansi.yellow, 'manual (opção 6)')
  console.log(`  ${mode}`)
  console.log(`  Impressão DANFE + etiqueta: ${print}`)
  console.log(`
  ${c(ansi.bold, '1')}  Console ao vivo (worker + painel)
  ${c(ansi.bold, '2')}  Faturar um envio / pedido
  ${c(ansi.bold, '3')}  Faturar em lote
  ${c(ansi.bold, '4')}  Dry-run (o que seria faturado hoje, sem gravar)
  ${c(ansi.bold, '5')}  Worker contínuo (sem painel, só logs)
  ${c(ansi.bold, '6')}  Imprimir / reimprimir DANFE e etiqueta
  ${c(ansi.bold, '0')}  Sair
`)
}

// --- Faturamento -----------------------------------------------------------------

/**
 * Localiza o(s) envio(s) de um ID do ML. Se não estiver na fila, oferece rodar a captura.
 */
async function resolveRows(mlId: string, offerIngest: boolean): Promise<MlBillingShipmentRow[]> {
  let rows = await findShipmentRows(mlId)
  if (rows.length || !offerIngest) return rows
  console.log(c(ansi.yellow, `  ${mlId} ainda não está na fila de faturamento.`))
  if (!(await confirm('  Rodar a captura agora (consulta pedidos pagos no ML)?', true))) return []
  const result = await guarded(() => runIngest())
  if (result) console.log(`  Captura: ${summarizeIngest(result)}`)
  rows = await findShipmentRows(mlId)
  if (!rows.length) {
    console.log(
      c(
        ansi.yellow,
        `  Continua fora da fila: confira se o pedido está pago, se é da logística ${config.ML_BILLING_LOGISTIC_TYPES.join('/')} e se foi feito nos últimos ${config.ML_BILLING_LOOKBACK_DAYS} dias.`,
      ),
    )
  }
  return rows
}

/** Garante que a linha esteja num status faturável, perguntando antes de liberar. */
async function prepareRow(
  row: MlBillingShipmentRow,
  askRelease: boolean,
): Promise<MlBillingShipmentRow | null> {
  const status = row.workflow_status
  if (status === WS.READY_TO_INVOICE || status === WS.AWAITING_NFE) return row
  if (!(MANUAL_RELEASABLE as readonly string[]).includes(status)) {
    console.log(c(ansi.dim, `  Envio ${row.ml_shipment_id}: nada a fazer em ${status}.`))
    return null
  }
  if (askRelease) {
    const question =
      status === WS.PENDING_SLA
        ? `  O despacho só vence em ${fmtDate(row.sla_expected_date)}. Antecipar o faturamento?`
        : '  Está em exceção. Já corrigiu a causa e quer reprocessar?'
    if (!(await confirm(question))) return null
  }
  if (!(await releaseForInvoicing(row))) {
    console.log(c(ansi.yellow, `  O status de ${row.ml_shipment_id} mudou no meio; tente de novo.`))
    return null
  }
  return reloadShipment(row.id)
}

/** Fatura (ou confere a NF-e de) um envio e devolve a linha atualizada. */
async function processRow(row: MlBillingShipmentRow): Promise<MlBillingShipmentRow | null> {
  const outcome = await invoiceShipmentNow(row)
  if (outcome === 'busy') {
    console.log(
      c(ansi.yellow, `  Envio ${row.ml_shipment_id} está sendo processado por outro worker.`),
    )
  }
  return reloadShipment(row.id)
}

async function waitForNfe(row: MlBillingShipmentRow): Promise<MlBillingShipmentRow> {
  let current = row
  const deadline = Date.now() + NFE_WAIT_MS
  console.log(c(ansi.dim, '  Aguardando a SEFAZ autorizar a NF-e (Ctrl+C para parar de esperar)…'))
  while (current.workflow_status === WS.AWAITING_NFE && Date.now() < deadline && !cancelRequested) {
    await new Promise((r) => setTimeout(r, NFE_POLL_MS))
    if (cancelRequested) break
    current = (await processRow(current)) ?? current
  }
  return current
}

async function invoiceSingle() {
  const input = await ask('\n  ID do envio, pack ou pedido do ML (vazio volta): ')
  const [mlId] = parseMlIdList(input)
  if (!mlId) return
  const rows = (await guarded(() => resolveRows(mlId, true))) ?? []
  for (const row of rows) {
    printShipment(row)
    if (
      POST_INVOICE.includes(row.workflow_status) ||
      (row.workflow_status === WS.ERROR_MANUAL && row.nfe_chave)
    ) {
      console.log(c(ansi.dim, '  NF-e já emitida: indo para a impressão.'))
      await printFlow(row)
      continue
    }
    const ready = await guarded(() => prepareRow(row, true))
    if (!ready) continue
    const action =
      ready.workflow_status === WS.AWAITING_NFE
        ? 'Conferir a NF-e na Magazord agora?'
        : config.ML_BILLING_INVOICE_ENABLED
          ? c(ansi.red, 'Emitir a NF-e agora?')
          : 'Validar na Magazord agora (modo seguro)?'
    if (!(await confirm(`  ${action}`, true))) continue
    const after = await guarded(async () => {
      const processed = await processRow(ready)
      if (processed?.workflow_status === WS.AWAITING_NFE) return waitForNfe(processed)
      return processed
    })
    if (after) printShipment(after)
    if (after?.workflow_status === WS.INVOICED) await printFlow(after)
  }
}

// --- Impressão -------------------------------------------------------------------

/** Status depois da NF-e emitida, em que a etapa 2 (XML + impressão) atua. */
const POST_INVOICE: string[] = [WS.INVOICED, WS.XML_SENT, WS.READY_TO_PRINT, WS.PRINTED]
const TO_PRINT: string[] = [WS.INVOICED, WS.XML_SENT, WS.READY_TO_PRINT]

/** Confere o XML no ML e imprime; espera o ML liberar a etiqueta por alguns minutos. */
async function fulfillAndWait(row: MlBillingShipmentRow): Promise<MlBillingShipmentRow> {
  let current = row
  const deadline = Date.now() + NFE_WAIT_MS
  for (;;) {
    const outcome = await fulfillShipmentNow(current)
    if (outcome === 'busy') {
      console.log(c(ansi.yellow, `  Envio ${current.ml_shipment_id} está com outro worker agora.`))
    }
    current = (await reloadShipment(current.id)) ?? current
    const waiting =
      current.workflow_status === WS.INVOICED || current.workflow_status === WS.XML_SENT
    if (!waiting || Date.now() >= deadline || cancelRequested) return current
    console.log(
      c(
        ansi.dim,
        current.workflow_status === WS.INVOICED
          ? '  Aguardando o XML aparecer no ML (Ctrl+C para parar de esperar)…'
          : '  Aguardando o ML liberar a etiqueta (Ctrl+C para parar de esperar)…',
      ),
    )
    await new Promise((r) => setTimeout(r, NFE_POLL_MS))
  }
}

async function choosePrintParts(): Promise<{ danfe: boolean; label: boolean } | null> {
  const choice = await ask(
    `  Reimprimir: ${c(ansi.bold, '1')} DANFE + etiqueta  ${c(ansi.bold, '2')} só DANFE  ${c(ansi.bold, '3')} só etiqueta  ${c(ansi.bold, '0')} nada: `,
  )
  if (choice === '1') return { danfe: true, label: true }
  if (choice === '2') return { danfe: true, label: false }
  if (choice === '3') return { danfe: false, label: true }
  return null
}

async function printFlow(row: MlBillingShipmentRow) {
  const status = row.workflow_status
  if (TO_PRINT.includes(status)) {
    if (!(await confirm('  Conferir o XML no ML e imprimir DANFE + etiqueta agora?', true))) return
    const after = await guarded(() => fulfillAndWait(row))
    if (after) printShipment(after)
    return
  }
  if (status === WS.PRINTED || (status === WS.ERROR_MANUAL && row.nfe_chave)) {
    if (status === WS.ERROR_MANUAL) {
      const choice = await ask(
        `  Exceção com NF-e emitida: ${c(ansi.bold, '1')} reprocessar (confere XML e imprime tudo)  ${c(ansi.bold, '2')} reimprimir parte e encerrar  ${c(ansi.bold, '0')} nada: `,
      )
      if (choice === '1') {
        const released = await guarded(async () => {
          if (!(await releaseForInvoicing(row))) return null
          const fresh = await reloadShipment(row.id)
          return fresh ? fulfillAndWait(fresh) : null
        })
        if (released) printShipment(released)
        return
      }
      if (choice !== '2') return
    }
    const parts = await choosePrintParts()
    if (!parts) return
    const ok = await guarded(async () => {
      await reprintShipment(row, parts)
      return true
    })
    if (!ok) return
    console.log(c(ansi.green, '  Enviado para a impressora.'))
    if (
      status === WS.ERROR_MANUAL &&
      (await confirm('  Tudo certo? Marcar o envio como impresso?'))
    ) {
      await guarded(() => markPrintedManually(row))
    }
    return
  }
  console.log(
    c(ansi.dim, `  Envio ${row.ml_shipment_id}: ainda sem NF-e (${status}); fature primeiro.`),
  )
}

async function printSingle() {
  const input = await ask('\n  ID do envio, pack ou pedido do ML (vazio volta): ')
  const [mlId] = parseMlIdList(input)
  if (!mlId) return
  const rows = (await guarded(() => findShipmentRows(mlId))) ?? []
  if (!rows.length) console.log(c(ansi.yellow, `  ${mlId} não está na fila de faturamento.`))
  for (const row of rows) {
    printShipment(row)
    await printFlow(row)
  }
}

async function reloadAll(ids: number[]): Promise<MlBillingShipmentRow[]> {
  const rows = await Promise.all(ids.map((id) => reloadShipment(id)))
  return rows.filter((r) => r !== null)
}

/**
 * Aplica `step` em cada envio que está em `statuses`. Os que continuam em `waitStatuses`
 * (esperando SEFAZ ou ML) são repetidos a cada NFE_POLL_MS até NFE_WAIT_MS ou Ctrl+C.
 * Quem falha em outro status (ex.: impressora fora) recebe uma tentativa só, para não
 * esgotar as tentativas do worker em segundos.
 */
async function driveRows(
  ids: number[],
  statuses: string[],
  waitStatuses: string[],
  step: (row: MlBillingShipmentRow) => Promise<unknown>,
  waitingMsg: string,
): Promise<MlBillingShipmentRow[]> {
  const deadline = Date.now() + NFE_WAIT_MS
  let rows = await reloadAll(ids)
  for (let round = 0; ; round++) {
    const pending = rows.filter((r) =>
      (round ? waitStatuses : statuses).includes(r.workflow_status),
    )
    if (!pending.length || cancelRequested) return rows
    if (round) {
      if (Date.now() >= deadline) return rows
      console.log(c(ansi.dim, `  ${waitingMsg}: ${pending.length} envio(s) (Ctrl+C para parar)…`))
      await new Promise((r) => setTimeout(r, NFE_POLL_MS))
      if (cancelRequested) return rows
    }
    for (const row of pending) {
      if (cancelRequested) break
      try {
        await step(row)
      } catch (e) {
        console.log(c(ansi.red, `  Envio ${row.ml_shipment_id}: ${errorMessage(e)}`))
      }
    }
    rows = await reloadAll(ids)
  }
}

/**
 * Fecha um lote: espera as NF-e pedidas saírem (AWAITING_NFE -> INVOICED) e imprime
 * DANFE + etiqueta de quem já tem NF-e. Sem isso, o que ficou aguardando NF-e só anda
 * com o worker rodando.
 */
async function settleAndPrint(ids: number[], askToPrint = true) {
  if (!ids.length) return
  const settled =
    (await guarded(() =>
      driveRows(
        ids,
        [WS.AWAITING_NFE],
        [WS.AWAITING_NFE],
        invoiceShipmentNow,
        'Aguardando a autorização das NF-e',
      ),
    )) ?? (await reloadAll(ids))
  const toPrint = settled.filter((r) => TO_PRINT.includes(r.workflow_status))
  const stillWaiting = settled.filter((r) => r.workflow_status === WS.AWAITING_NFE)
  if (stillWaiting.length) {
    console.log(
      c(
        ansi.yellow,
        `  ${stillWaiting.length} envio(s) ainda sem NF-e autorizada: deixe o console (opção 1) aberto para concluir.`,
      ),
    )
  }
  if (!toPrint.length) {
    printTable(settled)
    return
  }
  if (
    askToPrint &&
    !(await confirm(
      `  ${toPrint.length} envio(s) com NF-e autorizada. Conferir XML no ML e imprimir agora?`,
      true,
    ))
  ) {
    printTable(settled)
    return
  }
  const printed = await guarded(() =>
    driveRows(
      toPrint.map((r) => r.id),
      TO_PRINT,
      [WS.INVOICED, WS.XML_SENT],
      fulfillShipmentNow,
      'Aguardando o ML receber o XML / liberar a etiqueta',
    ),
  )
  const final = printed ?? (await reloadAll(ids))
  printTable(final)
  const left = final.filter((r) => TO_PRINT.includes(r.workflow_status)).length
  if (left) {
    console.log(
      c(
        ansi.yellow,
        `  ${left} envio(s) ainda não impressos: veja o status acima ou use a opção 6 de novo.`,
      ),
    )
  }
}

async function printAllPending() {
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .in('workflow_status', [WS.AWAITING_NFE, ...TO_PRINT])
    .order('sla_expected_date', { ascending: true, nullsFirst: false })
  if (error) {
    console.log(c(ansi.red, `  ${dbError('fila de impressão', error).message}`))
    return
  }
  if (!data.length) {
    console.log(c(ansi.green, '\n  Nada pendente de impressão.'))
    return
  }
  printTable(data)
  const awaiting = data.filter((r) => r.workflow_status === WS.AWAITING_NFE).length
  const question = awaiting
    ? `  Conferir ${awaiting} NF-e na Magazord e imprimir ${data.length} envio(s) agora?`
    : `  Conferir XML e imprimir ${data.length} envio(s) agora?`
  if (!(await confirm(question))) return
  await settleAndPrint(
    data.map((r) => r.id),
    false,
  )
}

async function printMenu() {
  console.log(`
  ${c(ansi.bold, '1')}  Um envio / pedido (imprimir ou reimprimir)
  ${c(ansi.bold, '2')}  Todos os pendentes de impressão
  ${c(ansi.bold, '0')}  Voltar
`)
  const choice = await ask('  Opção: ')
  if (choice === '1') await printSingle()
  else if (choice === '2') await printAllPending()
}

async function readyRows(): Promise<MlBillingShipmentRow[]> {
  const { data, error } = await billingDb()
    .from('ml_billing_shipments')
    .select('*')
    .in('workflow_status', [WS.READY_TO_INVOICE, WS.AWAITING_NFE])
    .order('sla_expected_date', { ascending: true, nullsFirst: false })
  if (error) throw dbError('fila de faturamento', error)
  return data
}

async function invoiceAllReady() {
  if (await confirm('\n  Atualizar a captura do ML antes?', true)) {
    const result = await guarded(() => runIngest())
    if (result) console.log(`  Captura: ${summarizeIngest(result)}`)
  }
  const rows = (await guarded(readyRows)) ?? []
  if (!rows.length) {
    console.log(c(ansi.green, '  Nada pronto para faturar agora.'))
    return
  }
  printTable(rows)
  const ready = rows.filter((r) => r.workflow_status === WS.READY_TO_INVOICE).length
  const verb = config.ML_BILLING_INVOICE_ENABLED ? 'Emitir NF-e de' : 'Validar (modo seguro)'
  if (
    !(await confirm(
      `  ${verb} ${ready} envio(s) e conferir ${rows.length - ready} aguardando NF-e?`,
    ))
  ) {
    return
  }
  const totals = { invoicing: 0, awaitingChecked: 0, recovered: 0, cycles: 0 }
  await guarded(async () => {
    while (totals.cycles < MAX_BATCH_CYCLES && !cancelRequested) {
      const r = await runInvoiceCycle()
      totals.cycles++
      totals.invoicing += r.invoicing
      totals.awaitingChecked += r.awaitingChecked
      totals.recovered += r.recovered
      if (!r.invoicing) break // o que sobrou está em espera (backoff/NF-e) ou a fila acabou
    }
  })
  console.log(
    `\n  Lote concluído: ${totals.invoicing} processados, ${totals.awaitingChecked} NF-e conferidas, ${totals.recovered} recuperados.`,
  )
  await settleAndPrint(rows.map((r) => r.id))
}

async function invoiceIdList() {
  console.log('\n  Cole os IDs (envio, pack ou pedido) separados por espaço, vírgula ou linha.')
  console.log(c(ansi.dim, '  Linha vazia termina a lista.'))
  let text = ''
  for (;;) {
    const lineText = await ask('  > ')
    if (!lineText) break
    text += ` ${lineText}`
  }
  const ids = parseMlIdList(text)
  if (!ids.length) return

  const found = new Map<number, MlBillingShipmentRow>()
  const missing: string[] = []
  await guarded(async () => {
    for (const id of ids) {
      const rows = await findShipmentRows(id)
      if (!rows.length) missing.push(id)
      rows.forEach((r) => found.set(r.id, r))
    }
  })
  if (missing.length)
    console.log(c(ansi.yellow, `  Fora da fila (rode a captura): ${missing.join(', ')}`))
  const rows = [...found.values()]
  if (!rows.length) return
  printTable(rows)

  const releasable = rows.filter((r) =>
    (MANUAL_RELEASABLE as readonly string[]).includes(r.workflow_status),
  )
  const includeReleasable =
    releasable.length > 0 &&
    (await confirm(
      `  ${releasable.length} envio(s) em exceção ou aguardando despacho. Liberar e faturar também?`,
    ))
  const verb = config.ML_BILLING_INVOICE_ENABLED
    ? c(ansi.red, 'Emitir NF-e')
    : 'Validar (modo seguro)'
  if (!(await confirm(`  ${verb} desta lista agora?`))) return

  const results: MlBillingShipmentRow[] = []
  await guarded(async () => {
    for (const row of rows) {
      if (cancelRequested) break
      const isReleasable = (MANUAL_RELEASABLE as readonly string[]).includes(row.workflow_status)
      if (isReleasable && !includeReleasable) continue
      try {
        const ready = await prepareRow(row, false)
        if (!ready) continue
        const after = await processRow(ready)
        if (after) results.push(after)
      } catch (e) {
        console.log(c(ansi.red, `  Envio ${row.ml_shipment_id}: ${errorMessage(e)}`))
      }
    }
  })
  await settleAndPrint(results.map((r) => r.id))
}

async function invoiceBatch() {
  console.log(`
  ${c(ansi.bold, '1')}  Tudo que está pronto para faturar hoje
  ${c(ansi.bold, '2')}  Uma lista de envios / pedidos
  ${c(ansi.bold, '0')}  Voltar
`)
  const choice = await ask('  Opção: ')
  if (choice === '1') await invoiceAllReady()
  else if (choice === '2') await invoiceIdList()
}

// --- Menu ------------------------------------------------------------------------

openPrompt()
for (;;) {
  header()
  const choice = await ask('Escolha uma opção: ')
  switch (choice) {
    case '1':
      await runScript('ml-billing-console.ts')
      break
    case '2':
      await invoiceSingle()
      break
    case '3':
      await invoiceBatch()
      break
    case '4':
      await runScript('ml-billing-dry-run.ts')
      break
    case '5':
      console.log(c(ansi.dim, '  Ctrl+C encerra o worker e volta ao menu.'))
      await runScript('ml-billing-worker.ts')
      break
    case '6':
      await printMenu()
      break
    case '0':
    case 'q':
      exit()
      break
    default:
      if (choice) console.log(c(ansi.yellow, '  Opção inválida.'))
  }
}
