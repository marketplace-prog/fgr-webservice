import { describe, expect, test } from 'bun:test'
import {
  ML_BILLING_STATUS as WS,
  type MlBillingMlOrder,
  type MlBillingMlShipment,
  type MzBillingPedido,
} from '../shared/types/ml-billing'
import {
  ML_BILLING_DEFAULT_LOGISTIC_TYPES as TYPES,
  canTransition,
  classifyHttpStatus,
  evaluateShipment,
  findNfe,
  fulfillmentDecision,
  groupOrdersByShipment,
  isDueByToday,
  isMlBillingStatus,
  marketplaceCodes,
  mlBillingLocalDate,
  nfeAutorizada,
  parseMlIdList,
  pickRastreioId,
  slaDecision,
} from '../shared/utils/ml-billing'

const ship = (p: Partial<MlBillingMlShipment> & { type?: string }): MlBillingMlShipment => ({
  id: 1,
  status: p.status ?? 'ready_to_ship',
  substatus: p.substatus === undefined ? 'invoice_pending' : p.substatus,
  logistic: { mode: 'me2', type: p.type ?? 'cross_docking' },
})

describe('ML billing: entrada no fluxo', () => {
  test('aceita Coletas, Places e Coleta Rápida em ready_to_ship/invoice_pending', () => {
    for (const type of TYPES) expect(evaluateShipment(ship({ type }), TYPES).kind).toBe('eligible')
  })

  test('ignora fulfillment, drop_off e outras logísticas', () => {
    expect(evaluateShipment(ship({ type: 'fulfillment' }), TYPES).kind).toBe('skip')
    expect(evaluateShipment(ship({ type: 'drop_off' }), TYPES).kind).toBe('skip')
  })

  test('ignora cancelados e já despachados', () => {
    expect(evaluateShipment(ship({ status: 'cancelled', substatus: null }), TYPES).kind).toBe(
      'skip',
    )
    expect(evaluateShipment(ship({ status: 'shipped', substatus: null }), TYPES).kind).toBe('skip')
  })

  test('não refatura quando a NF já foi importada (ready_to_print)', () => {
    expect(evaluateShipment(ship({ substatus: 'ready_to_print' }), TYPES).kind).toBe('skip')
  })

  test('aguarda envios em buffering/pending', () => {
    expect(evaluateShipment(ship({ status: 'handling', substatus: 'buffering' }), TYPES).kind).toBe(
      'wait',
    )
    expect(evaluateShipment(ship({ status: 'pending', substatus: null }), TYPES).kind).toBe('wait')
  })

  test('aceita o formato antigo logistic_type', () => {
    const s: MlBillingMlShipment = {
      id: 1,
      status: 'ready_to_ship',
      substatus: 'invoice_pending',
      logistic_type: 'xd_drop_off',
    }
    expect(evaluateShipment(s, TYPES).kind).toBe('eligible')
  })
})

describe('ML billing: SLA no fuso de São Paulo', () => {
  // 2026-12-08 22:30 em SP = 2026-12-09 01:30 UTC
  const now = new Date('2026-12-09T01:30:00Z')

  test('usa a data local, não a UTC', () => {
    expect(mlBillingLocalDate(now)).toBe('2026-12-08')
  })

  test('fatura quando o despacho é hoje ou já passou', () => {
    expect(isDueByToday(new Date('2026-12-08T23:59:59-03:00'), now)).toBe(true)
    expect(isDueByToday(new Date('2026-12-07T15:00:00-03:00'), now)).toBe(true)
  })

  test('espera quando o despacho é amanhã', () => {
    expect(isDueByToday(new Date('2026-12-09T13:00:00-03:00'), now)).toBe(false)
  })

  test('sem SLA, fatura para não perder o prazo', () => {
    expect(slaDecision(null, now)).toEqual({ due: true, expectedDate: null })
    expect(slaDecision({ status: 'insuficient_info', expected_date: null }, now).due).toBe(true)
  })
})

describe('ML billing: classificação de erros', () => {
  test('422/400/404 são regra de negócio: sem retry', () => {
    expect(classifyHttpStatus(422)).toBe('business')
    expect(classifyHttpStatus(400)).toBe('business')
    expect(classifyHttpStatus(404)).toBe('business')
  })

  test('rede, 429 e 5xx são transitórios: com retry', () => {
    expect(classifyHttpStatus(undefined)).toBe('transient')
    expect(classifyHttpStatus(429)).toBe('transient')
    expect(classifyHttpStatus(502)).toBe('transient')
  })

  test('401/403 são autenticação', () => {
    expect(classifyHttpStatus(401)).toBe('auth')
    expect(classifyHttpStatus(403)).toBe('auth')
  })
})

describe('ML billing: máquina de estados', () => {
  test('permite o caminho feliz', () => {
    expect(canTransition(WS.PENDING_SLA, WS.READY_TO_INVOICE)).toBe(true)
    expect(canTransition(WS.READY_TO_INVOICE, WS.INVOICING)).toBe(true)
    expect(canTransition(WS.INVOICING, WS.AWAITING_NFE)).toBe(true)
    expect(canTransition(WS.AWAITING_NFE, WS.INVOICED)).toBe(true)
  })

  test('bloqueia voltar a faturar algo já faturado ou impresso', () => {
    expect(canTransition(WS.INVOICED, WS.READY_TO_INVOICE)).toBe(false)
    expect(canTransition(WS.AWAITING_NFE, WS.READY_TO_INVOICE)).toBe(false)
    expect(canTransition(WS.PRINTED, WS.READY_TO_INVOICE)).toBe(false)
    expect(canTransition(WS.SKIPPED, WS.READY_TO_INVOICE)).toBe(false)
  })

  test('exceção só volta por reprocessamento manual', () => {
    expect(canTransition(WS.ERROR_MANUAL, WS.READY_TO_INVOICE)).toBe(true)
  })

  test('reconhece apenas status conhecidos', () => {
    expect(isMlBillingStatus('ERROR_MANUAL')).toBe(true)
    expect(isMlBillingStatus('toString')).toBe(false)
    expect(isMlBillingStatus('QUALQUER')).toBe(false)
  })
})

describe('ML billing: consolidação de carrinho (pack)', () => {
  const order = (id: number, shipping: number | null, pack: number | null): MlBillingMlOrder => ({
    id,
    status: 'paid',
    pack_id: pack,
    shipping: { id: shipping },
    date_created: '2026-12-08T10:00:00Z',
  })

  test('agrupa vários pedidos do mesmo envio', () => {
    const groups = groupOrdersByShipment([
      order(2, 900, 77),
      order(1, 900, 77),
      order(3, 901, null),
      order(4, null, null),
    ])
    expect(groups).toEqual([
      { shipmentId: '900', packId: '77', orderIds: ['1', '2'] },
      { shipmentId: '901', packId: null, orderIds: ['3'] },
    ])
  })

  test('procura na Magazord pelo pack e depois pelos pedidos', () => {
    expect(marketplaceCodes({ packId: '77', orderIds: ['1', '2'] })).toEqual(['77', '1', '2'])
    expect(marketplaceCodes({ packId: null, orderIds: ['3'] })).toEqual(['3'])
  })
})

describe('ML billing: NF-e no pedido Magazord', () => {
  const CHAVE = '3'.repeat(44)
  const pedido = (situacao: number, chave: string | null): MzBillingPedido => ({
    id: 1,
    codigo: 'P1',
    pedidoSituacao: situacao,
    arrayPedidoRastreio: [
      { id: 10, pedidoNotaFiscal: chave ? [{ id: 5, numero: 123, chave }] : [] },
    ],
  })

  test('considera faturado só com situação de NF emitida e chave válida', () => {
    expect(nfeAutorizada(pedido(6, CHAVE), 10)?.numero).toBe(123)
    expect(nfeAutorizada(pedido(23, CHAVE), 10)).toBeNull() // faturamento iniciado
    expect(nfeAutorizada(pedido(6, null), 10)).toBeNull()
    expect(findNfe(pedido(6, '123'), 10)).toBeNull() // chave inválida
  })

  test('escolhe o rastreio sem nota', () => {
    const p: MzBillingPedido = {
      id: 1,
      codigo: 'P1',
      pedidoSituacao: 4,
      arrayPedidoRastreio: [
        { id: 10, pedidoNotaFiscal: [{ id: 5, numero: 1, chave: CHAVE }] },
        { id: 11, pedidoNotaFiscal: [] },
      ],
    }
    expect(pickRastreioId(p)).toBe(11)
    expect(pickRastreioId({ ...p, arrayPedidoRastreio: [] })).toBeNull()
  })
})

describe('ML billing: lista de IDs do menu', () => {
  test('aceita espaço, vírgula, ponto e vírgula e quebra de linha', () => {
    expect(parseMlIdList('2000012345678, 2000012345679;46123456789\n2000099999999')).toEqual([
      '2000012345678',
      '2000012345679',
      '46123456789',
      '2000099999999',
    ])
  })

  test('remove repetidos e mantém a ordem digitada', () => {
    expect(parseMlIdList('46123456789 2000012345678 46123456789')).toEqual([
      '46123456789',
      '2000012345678',
    ])
  })

  test('ignora texto e números curtos demais para serem IDs do ML', () => {
    expect(parseMlIdList('pedido #2000012345678 qtd 3')).toEqual(['2000012345678'])
    expect(parseMlIdList('')).toEqual([])
  })
})

describe('ML billing: etapa 2 (XML no ML e impressão)', () => {
  const chave = '42261215074558000199550020000109321000114570'
  const rts = (substatus: string | null) => ({ status: 'ready_to_ship', substatus })

  test('espera o XML enquanto o ML não mostra a NF-e', () => {
    expect(fulfillmentDecision(rts('invoice_pending'), null, chave).kind).toBe('wait_xml')
    expect(fulfillmentDecision(rts('invoice_pending'), { fiscal_key: 'outra' }, chave).kind).toBe(
      'wait_xml',
    )
  })

  test('XML confirmado pela chave ou pela saída de invoice_pending', () => {
    expect(fulfillmentDecision(rts('ready_to_print'), null, chave).kind).toBe('ready_to_print')
    expect(fulfillmentDecision(rts('invoice_pending'), { fiscal_key: chave }, chave).kind).toBe(
      'wait_label',
    )
    expect(fulfillmentDecision(rts('printed'), { fiscal_key: chave }, chave).kind).toBe(
      'ready_to_print',
    )
  })

  test('envio cancelado ou já despachado', () => {
    expect(fulfillmentDecision({ status: 'cancelled', substatus: null }, null, chave).kind).toBe(
      'cancelled',
    )
    expect(fulfillmentDecision({ status: 'shipped', substatus: null }, null, chave).kind).toBe(
      'dispatched',
    )
  })

  test('transições da impressão e da exceção com NF-e emitida', () => {
    expect(canTransition(WS.INVOICED, WS.XML_SENT)).toBe(true)
    expect(canTransition(WS.XML_SENT, WS.READY_TO_PRINT)).toBe(true)
    expect(canTransition(WS.READY_TO_PRINT, WS.PRINTED)).toBe(true)
    expect(canTransition(WS.ERROR_MANUAL, WS.INVOICED)).toBe(true)
    expect(canTransition(WS.ERROR_MANUAL, WS.PRINTED)).toBe(true)
    expect(canTransition(WS.PRINTED, WS.READY_TO_PRINT)).toBe(false)
    expect(canTransition(WS.XML_SENT, WS.READY_TO_INVOICE)).toBe(false)
  })
})
