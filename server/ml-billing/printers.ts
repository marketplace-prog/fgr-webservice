import { connect } from 'node:net'
import { inflateRawSync } from 'node:zlib'
import { PDFDocument } from 'pdf-lib'
import { loadMlBillingConfig } from './config'
import { HttpError } from './http'

/**
 * Impressão direta pela rede, sem driver nem programa de PDF:
 * - DANFE (PDF) na laser via IPP Print-Job (a HP LaserJet aceita application/pdf);
 * - etiqueta (ZPL) na Zebra via socket RAW (porta 9100).
 */

// --- ZIP (a etiqueta ZPL do ML vem compactada) --------------------------------------

export interface ZipEntry {
  name: string
  data: Buffer
}

/** Lê um .zip pelo diretório central. Suporta arquivos guardados (0) e deflate (8). */
export function extractZipEntries(zip: Buffer): ZipEntry[] {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP inválido: diretório central não encontrado')
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP inválido: entrada corrompida')
    const method = zip.readUInt16LE(p + 10)
    const compressedSize = zip.readUInt32LE(p + 20)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    const localOffset = zip.readUInt32LE(p + 42)
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen

    const localNameLen = zip.readUInt16LE(localOffset + 26)
    const localExtraLen = zip.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLen + localExtraLen
    const raw = zip.subarray(start, start + compressedSize)
    if (name.endsWith('/')) continue
    if (method === 0) entries.push({ name, data: Buffer.from(raw) })
    else if (method === 8) entries.push({ name, data: inflateRawSync(raw) })
    else throw new Error(`ZIP: compressão ${method} não suportada (${name})`)
  }
  return entries
}

/** Extrai o ZPL da resposta do ML (zip com um .txt, ou o texto direto). */
export function zplFromLabelResponse(body: Buffer): string {
  const isZip = body.length > 4 && body.readUInt32LE(0) === 0x04034b50
  const text = isZip
    ? extractZipEntries(body)
        .filter((e) => /\.(txt|zpl)$/i.test(e.name) || e.data.includes('^XA'))
        .map((e) => e.data.toString('utf8'))
        .join('\n')
    : body.toString('utf8')
  if (!text.includes('^XA')) throw new Error('A etiqueta do ML não veio em ZPL')
  return text
}

// --- Margem do DANFE ------------------------------------------------------------------

const PT_PER_MM = 72 / 25.4

/** Fator de escala para a página caber dentro de `marginMm` em cada lado. */
export function fitScale(widthPt: number, heightPt: number, marginMm: number): number {
  const m = marginMm * PT_PER_MM * 2
  return Math.min(1, (widthPt - m) / widthPt, (heightPt - m) / heightPt)
}

/**
 * Reduz e centraliza cada página do PDF para deixar `marginMm` livres em volta.
 * O DANFE da Magazord desenha até a borda do A4 e laser não imprime ~4 mm da borda;
 * a HP ignora `print-scaling` em PDF direto, então o ajuste é feito aqui.
 */
export async function fitPdfToMargins(pdf: Buffer, marginMm: number): Promise<Buffer> {
  if (marginMm <= 0) return pdf
  const doc = await PDFDocument.load(pdf)
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize()
    const s = fitScale(width, height, marginMm)
    if (s >= 1) continue
    page.scaleContent(s, s)
    page.translateContent((width * (1 - s)) / 2, (height * (1 - s)) / 2)
  }
  return Buffer.from(await doc.save())
}

// --- IPP ------------------------------------------------------------------------------

const IPP_TAG = {
  operation: 0x01,
  job: 0x02,
  end: 0x03,
  boolean: 0x22,
  keyword: 0x44,
  uri: 0x45,
  name: 0x42,
  charset: 0x47,
  language: 0x48,
  mime: 0x49,
}

function ippAttr(tag: number, name: string, value: string): Buffer {
  const n = Buffer.from(name, 'utf8')
  const v = Buffer.from(value, 'utf8')
  const b = Buffer.alloc(5 + n.length + v.length)
  b[0] = tag
  b.writeUInt16BE(n.length, 1)
  n.copy(b, 3)
  b.writeUInt16BE(v.length, 3 + n.length)
  v.copy(b, 5 + n.length)
  return b
}

function ippBool(name: string, value: boolean): Buffer {
  const n = Buffer.from(name, 'utf8')
  const b = Buffer.alloc(6 + n.length)
  b[0] = IPP_TAG.boolean
  b.writeUInt16BE(n.length, 1)
  n.copy(b, 3)
  b.writeUInt16BE(1, 3 + n.length)
  b[5 + n.length] = value ? 1 : 0
  return b
}

export interface IppJobOptions {
  jobName: string
  format?: string
  requestId?: number
  /**
   * Escala da página (IPP print-scaling). `fit` reduz para caber na área imprimível sem
   * cortar as bordas; o padrão da impressora (`auto`) imprime o A4 sem margem em 100%.
   */
  scaling?: 'auto' | 'auto-fit' | 'fill' | 'fit' | 'none'
  /** Papel (IPP media), ex.: iso_a4_210x297mm. */
  media?: string
}

/** Monta um IPP 1.1 Print-Job com o documento anexado. */
export function buildIppPrintJob(
  printerUri: string,
  document: Buffer,
  { jobName, format = 'application/pdf', requestId = 1, scaling, media }: IppJobOptions,
): Buffer {
  const jobAttrs: Buffer[] = []
  if (scaling) {
    jobAttrs.push(ippAttr(IPP_TAG.keyword, 'print-scaling', scaling))
    // atributo antigo da HP para PDF; ajuda firmwares que ignoram print-scaling
    if (scaling === 'fit') jobAttrs.push(ippBool('pdf-fit-to-page', true))
  }
  if (media) jobAttrs.push(ippAttr(IPP_TAG.keyword, 'media', media))
  const header = Buffer.alloc(9)
  header.writeUInt8(1, 0) // versão 1.1
  header.writeUInt8(1, 1)
  header.writeUInt16BE(0x0002, 2) // Print-Job
  header.writeUInt32BE(requestId, 4)
  header.writeUInt8(IPP_TAG.operation, 8)
  return Buffer.concat([
    header,
    ippAttr(IPP_TAG.charset, 'attributes-charset', 'utf-8'),
    ippAttr(IPP_TAG.language, 'attributes-natural-language', 'pt-br'),
    ippAttr(IPP_TAG.uri, 'printer-uri', printerUri),
    ippAttr(IPP_TAG.name, 'requesting-user-name', 'fgr-ml-billing'),
    ippAttr(IPP_TAG.name, 'job-name', jobName.slice(0, 200)),
    ippAttr(IPP_TAG.mime, 'document-format', format),
    ...(jobAttrs.length ? [Buffer.from([IPP_TAG.job]), ...jobAttrs] : []),
    Buffer.from([IPP_TAG.end]),
    document,
  ])
}

/** Código de status da resposta IPP (0x0000–0x00FF = sucesso). */
export function ippStatusCode(response: Buffer): number {
  if (response.length < 4) throw new Error('Resposta IPP vazia')
  return response.readUInt16BE(2)
}

/** http://host:631/ipp/print -> ipp://host:631/ipp/print (o printer-uri usa o esquema ipp). */
const toIppUri = (url: string) =>
  url.replace(/^http(s?):/, (_m, s: string) => (s ? 'ipps:' : 'ipp:'))

export async function printPdf(pdf: Buffer, jobName: string): Promise<void> {
  const config = loadMlBillingConfig()
  const url = config.ML_BILLING_DANFE_PRINTER_IPP_URL
  if (!url) {
    throw new HttpError(
      'Impressora do DANFE não configurada (ML_BILLING_DANFE_PRINTER_IPP_URL)',
      'business',
    )
  }
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/ipp' },
      body: new Uint8Array(
        buildIppPrintJob(
          toIppUri(url),
          await fitPdfToMargins(pdf, config.ML_BILLING_DANFE_MARGIN_MM),
          {
            jobName,
            scaling: config.ML_BILLING_DANFE_PRINT_SCALING,
            media: config.ML_BILLING_DANFE_MEDIA,
          },
        ),
      ),
      signal: AbortSignal.timeout(60_000),
    })
  } catch (e) {
    throw new HttpError(
      `Impressora do DANFE inacessível: ${(e as Error).message}`,
      'transient',
      undefined,
      undefined,
      'Impressora',
    )
  }
  if (!res.ok) {
    throw new HttpError(
      `Impressora do DANFE: HTTP ${res.status}`,
      'transient',
      res.status,
      undefined,
      'Impressora',
    )
  }
  const status = ippStatusCode(Buffer.from(await res.arrayBuffer()))
  if (status > 0x00ff) {
    // 0x0400 = client-error, 0x0500 = server-error (fila cheia, sem papel, ocupada...)
    const kind = status >= 0x0500 ? 'transient' : 'business'
    throw new HttpError(
      `Impressora do DANFE recusou o trabalho (IPP 0x${status.toString(16).padStart(4, '0')})`,
      kind,
      status,
      undefined,
      'Impressora',
    )
  }
}

// --- RAW 9100 (Zebra) -----------------------------------------------------------------

export function sendRaw(
  host: string,
  port: number,
  data: Buffer | string,
  timeoutMs = 15_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    let done = false
    const finish = (err?: Error) => {
      if (done) return
      done = true
      socket.destroy()
      if (err) reject(err)
      else resolve()
    }
    socket.setTimeout(timeoutMs, () =>
      finish(new Error(`tempo esgotado falando com ${host}:${port}`)),
    )
    socket.on('error', (e) => finish(e))
    socket.on('connect', () => socket.end(data, () => finish()))
  })
}

export async function printZpl(zpl: string): Promise<void> {
  const config = loadMlBillingConfig()
  const host = config.ML_BILLING_LABEL_PRINTER_HOST
  if (!host) {
    throw new HttpError(
      'Impressora de etiqueta não configurada (ML_BILLING_LABEL_PRINTER_HOST)',
      'business',
    )
  }
  try {
    await sendRaw(host, config.ML_BILLING_LABEL_PRINTER_PORT, zpl)
  } catch (e) {
    throw new HttpError(
      `Impressora de etiqueta inacessível: ${(e as Error).message}`,
      'transient',
      undefined,
      undefined,
      'Impressora',
    )
  }
}
