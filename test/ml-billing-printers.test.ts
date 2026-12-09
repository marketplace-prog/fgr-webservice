import { describe, expect, test } from 'bun:test'
import { deflateRawSync, inflateSync } from 'node:zlib'
import { PDFArray, PDFDocument, PDFName, type PDFRawStream } from 'pdf-lib'
import {
  buildIppPrintJob,
  extractZipEntries,
  fitPdfToMargins,
  fitScale,
  ippStatusCode,
  zplFromLabelResponse,
} from '../server/ml-billing/printers'
import { summarizeFulfillment } from '../server/ml-billing/console-view'

/** Monta um .zip mínimo (local header + diretório central + EOCD). */
function makeZip(files: { name: string; data: Buffer; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const body = f.deflate ? deflateRawSync(f.data) : f.data
    const name = Buffer.from(f.name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(f.deflate ? 8 : 0, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(f.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(f.deflate ? 8 : 0, 10)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(f.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += 30 + name.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

const ZPL = '^XA^FO50,50^ADN,36,20^FDEtiqueta^FS^XZ'

describe('impressão: etiqueta ZPL do ML', () => {
  test('extrai arquivos guardados e comprimidos', () => {
    const zip = makeZip([
      { name: 'a.txt', data: Buffer.from('um') },
      { name: 'b.txt', data: Buffer.from('dois dois dois'), deflate: true },
    ])
    expect(extractZipEntries(zip).map((e) => [e.name, e.data.toString()])).toEqual([
      ['a.txt', 'um'],
      ['b.txt', 'dois dois dois'],
    ])
  })

  test('lê o ZPL de dentro do zip do ML ou do texto direto', () => {
    const zip = makeZip([{ name: 'Etiqueta de envio.txt', data: Buffer.from(ZPL), deflate: true }])
    expect(zplFromLabelResponse(zip)).toBe(ZPL)
    expect(zplFromLabelResponse(Buffer.from(ZPL))).toBe(ZPL)
  })

  test('recusa resposta que não é ZPL', () => {
    expect(() => zplFromLabelResponse(Buffer.from('%PDF-1.4'))).toThrow('ZPL')
  })
})

describe('impressão: IPP do DANFE', () => {
  test('monta o Print-Job com os atributos e o PDF no fim', () => {
    const pdf = Buffer.from('%PDF-1.3 teste')
    const job = buildIppPrintJob('ipp://192.0.2.10:631/ipp/print', pdf, { jobName: 'DANFE 1' })
    expect(job.readUInt16BE(0)).toBe(0x0101)
    expect(job.readUInt16BE(2)).toBe(0x0002)
    const text = job.toString('latin1')
    expect(text).toContain('ipp://192.0.2.10:631/ipp/print')
    expect(text).toContain('application/pdf')
    expect(text).toContain('DANFE 1')
    expect(job.subarray(-pdf.length).equals(pdf)).toBe(true)
  })

  test('pede ajuste à área imprimível e papel A4 no grupo de atributos do trabalho', () => {
    const pdf = Buffer.from('%PDF-1.3 teste')
    const job = buildIppPrintJob('ipp://192.0.2.10:631/ipp/print', pdf, {
      jobName: 'DANFE 1',
      scaling: 'fit',
      media: 'iso_a4_210x297mm',
    })
    const text = job.toString('latin1')
    // job-attributes-tag (0x02) + keyword print-scaling, depois dos atributos de operação
    const jobGroup = job.indexOf(Buffer.from([0x02, 0x44, 0x00, 0x0d]))
    expect(jobGroup).toBeGreaterThan(text.indexOf('document-format'))
    expect(text).toContain('fit')
    expect(text).toContain('pdf-fit-to-page')
    expect(text).toContain('iso_a4_210x297mm')
    expect(job.subarray(-pdf.length).equals(pdf)).toBe(true)
  })

  test('sem escala não envia grupo de trabalho', () => {
    const job = buildIppPrintJob('ipp://x/ipp/print', Buffer.from('%PDF'), { jobName: 'a' })
    expect(job.toString('latin1')).not.toContain('print-scaling')
  })

  test('lê o status da resposta', () => {
    expect(ippStatusCode(Buffer.from([1, 1, 0, 0]))).toBe(0)
    expect(ippStatusCode(Buffer.from([1, 1, 0x05, 0x07]))).toBe(0x0507)
  })
})

describe('console: resumo da impressão', () => {
  test('resume o ciclo', () => {
    expect(summarizeFulfillment({ xmlChecked: 0, printed: 0, waitingPrint: 0 })).toBe(
      'nada a imprimir',
    )
    expect(summarizeFulfillment({ xmlChecked: 2, printed: 1, waitingPrint: 3 })).toBe(
      '2 conferidos no ML · 1 impressos · 3 aguardando impressão',
    )
  })
})

describe('impressão: margem do DANFE', () => {
  test('calcula a escala para caber na margem do A4', () => {
    // A4 = 595.28 x 841.89 pt; 6 mm de cada lado -> limita pela largura (198/210)
    expect(fitScale(595.28, 841.89, 6)).toBeCloseTo(198 / 210, 3)
    expect(fitScale(595.28, 841.89, 0)).toBe(1)
  })

  test('reduz e centraliza o conteúdo da página, mantendo o tamanho A4', async () => {
    const doc = await PDFDocument.create()
    doc.addPage([595.28, 841.89]).drawRectangle({ x: 0, y: 0, width: 595.28, height: 841.89 })
    const original = Buffer.from(await doc.save())

    const fitted = await fitPdfToMargins(original, 6)
    const out = await PDFDocument.load(fitted)
    const page = out.getPage(0)
    expect(page.getSize()).toEqual({ width: 595.28, height: 841.89 })

    // conteúdo da página decodificado: deve aplicar a escala e depois centralizar
    const contents = page.node.Contents()
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents]
    const ops = refs
      .map((ref) => {
        const stream = out.context.lookup(ref) as PDFRawStream
        const raw = Buffer.from(stream.getContents())
        return stream.dict.get(PDFName.of('Filter')) ? inflateSync(raw).toString() : raw.toString()
      })
      .join('\n')
    const s = fitScale(595.28, 841.89, 6)
    const nums = (op: string) =>
      [...ops.matchAll(new RegExp(`([-\\d. ]+) ${op}`, 'g'))].map((m) =>
        m[1]!.trim().split(/\s+/).map(Number),
      )
    const matrices = nums('cm')
    expect(matrices.some((m) => Math.abs(m[0]! - s) < 1e-3 && Math.abs(m[3]! - s) < 1e-3)).toBe(
      true,
    )
    expect(
      matrices.some(
        (m) =>
          Math.abs(m[4]! - (595.28 * (1 - s)) / 2) < 0.01 &&
          Math.abs(m[5]! - (841.89 * (1 - s)) / 2) < 0.01,
      ),
    ).toBe(true)
  })

  test('margem 0 devolve o PDF intacto', async () => {
    const pdf = Buffer.from('%PDF-1.3 qualquer')
    expect(await fitPdfToMargins(pdf, 0)).toBe(pdf)
  })
})
