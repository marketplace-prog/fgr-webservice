import { describe, expect, test } from 'bun:test'
import {
  describeLogEntry,
  fmtCountdown,
  fmtDuration,
  line,
  renderConsole,
  stripAnsi,
  summarizeIngest,
  summarizeInvoice,
  type ConsoleState,
} from '../server/ml-billing/console-view'

const now = new Date('2026-12-08T20:00:00Z') // 17:00 em São Paulo

function baseState(overrides: Partial<ConsoleState> = {}): ConsoleState {
  return {
    now,
    invoiceEnabled: false,
    alertsConfigured: true,
    sellerNickname: 'FGRSPORTS',
    tokenExpiresAt: new Date('2026-12-09T00:27:00Z'),
    loops: [
      {
        label: 'Captura',
        running: false,
        paused: false,
        lastFinishedAt: new Date('2026-12-08T19:59:00Z'),
        lastError: null,
        summary: '65 pedidos · 64 envios avaliados',
        nextRunAt: new Date('2026-12-08T20:01:15Z'),
      },
      {
        label: 'Faturamento',
        running: true,
        paused: false,
        lastFinishedAt: null,
        lastError: null,
        summary: null,
        nextRunAt: null,
      },
    ],
    counts: { SKIPPED: 31, ERROR_MANUAL: 1 },
    queue: [
      {
        shipmentId: '48753798207',
        status: 'ERROR_MANUAL',
        slaExpectedDate: '2026-12-08T15:00:00Z',
        mzCodigoPedido: '0012612098555',
        attempts: 2,
        detail: 'Magazord: 422 - IE não confirmada',
      },
    ],
    activity: [
      { time: now, level: 'info', msg: 'Ingestão concluída', fields: { orders: 65 } },
      {
        time: now,
        level: 'warn',
        msg: 'Alerta',
        fields: { alert: { tipo: 'ERRO_FATURAMENTO', mensagem: 'IE não confirmada' } },
      },
    ],
    dbError: null,
    busy: null,
    ...overrides,
  }
}

describe('console do worker: formatação', () => {
  test('contagem regressiva e duração', () => {
    expect(fmtCountdown(75_000)).toBe('1:15')
    expect(fmtCountdown(-5)).toBe('0:00')
    expect(fmtDuration(15_900_000)).toBe('4h25')
    expect(fmtDuration(35 * 60_000)).toBe('35 min')
  })

  test('linha respeita a largura visível mesmo com cores', () => {
    const l = line(10, ['abcdef', '\x1b[31m'], ['ghijkl'])
    expect(stripAnsi(l)).toBe('abcdefghij')
  })

  test('resumos dos ciclos', () => {
    expect(
      summarizeIngest({
        ordersFound: 3,
        shipmentsChecked: 3,
        report: [
          {
            shipmentId: '1',
            packId: null,
            orderIds: ['1'],
            logisticType: 'xd_drop_off',
            mlStatus: '',
            decision: 'READY_TO_INVOICE',
            expectedDate: null,
          },
          {
            shipmentId: '2',
            packId: null,
            orderIds: ['2'],
            logisticType: 'xd_drop_off',
            mlStatus: '',
            decision: 'WAIT',
            expectedDate: null,
          },
          {
            shipmentId: '3',
            packId: null,
            orderIds: ['3'],
            logisticType: 'fulfillment',
            mlStatus: '',
            decision: 'SKIP',
            expectedDate: null,
          },
        ],
      }),
    ).toBe('3 envios: 1 prontos · 0 aguard. despacho · 1 esperando ML · 1 ignorados')
    expect(summarizeInvoice({ recovered: 0, invoicing: 0, awaitingChecked: 0 })).toBe('fila vazia')
    expect(summarizeInvoice({ recovered: 1, invoicing: 2, awaitingChecked: 0 })).toBe(
      '2 faturando · 0 conferindo NF-e · 1 recuperados',
    )
  })

  test('alertas aparecem com tipo e mensagem', () => {
    expect(
      describeLogEntry({
        time: now,
        level: 'warn',
        msg: 'Alerta',
        fields: { alert: { tipo: 'NFE_TIMEOUT', mensagem: 'sem NF' } },
      }),
    ).toBe('Alerta NFE_TIMEOUT: sem NF')
  })
})

describe('console do worker: tela', () => {
  test('mostra modo seguro, token, ciclos, fila e atividade', () => {
    const text = stripAnsi(renderConsole(baseState(), 120, 30).join('\n'))
    expect(text).toContain('MODO SEGURO (não emite NF-e)')
    expect(text).toContain('Token ML: válido até 21:27')
    expect(text).toContain('próxima 1:15')
    expect(text).toContain('● rodando')
    expect(text).toContain('Exceções 1')
    expect(text).toContain('Ignorados 31')
    expect(text).toContain('48753798207')
    expect(text).toContain('Exceção (2x)')
    expect(text).toContain('Alerta ERRO_FATURAMENTO: IE não confirmada')
    expect(text).toContain('[q] sair')
  })

  test('destaca faturamento ligado e token expirado', () => {
    const text = stripAnsi(
      renderConsole(
        baseState({ invoiceEnabled: true, tokenExpiresAt: new Date('2026-12-08T19:00:00Z') }),
        120,
        30,
      ).join('\n'),
    )
    expect(text).toContain('FATURAMENTO LIGADO')
    expect(text).toContain('EXPIRADO')
  })

  test('nunca passa da largura nem da altura do terminal', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      time: now,
      level: 'info' as const,
      msg: `evento ${i} ${'x'.repeat(200)}`,
      fields: {},
    }))
    const lines = renderConsole(baseState({ activity: many }), 80, 24)
    expect(lines.length).toBe(24)
    for (const l of lines) expect([...stripAnsi(l)].length).toBeLessThanOrEqual(80)
    expect(stripAnsi(lines.at(-1) ?? '')).toContain('[q] sair')
  })
})
