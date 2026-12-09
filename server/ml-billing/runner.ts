import { errorMessage, logger } from './logger'

export interface LoopState {
  running: boolean
  paused: boolean
  runs: number
  lastStartedAt: Date | null
  lastFinishedAt: Date | null
  lastError: string | null
  lastResult: unknown
  nextRunAt: Date | null
}

export interface LoopController {
  readonly name: string
  readonly intervalMs: number
  readonly state: LoopState
  /** Executa agora (se já estiver rodando, espera a execução atual) e reinicia a contagem. */
  runNow(): Promise<void>
  setPaused(paused: boolean): void
  stop(): void
}

/**
 * Executa `fn` imediatamente e depois `intervalMs` após o fim de cada execução,
 * sem sobrepor execuções.
 */
export function createLoop(
  name: string,
  intervalMs: number,
  fn: () => Promise<unknown>,
): LoopController {
  const state: LoopState = {
    running: false,
    paused: false,
    runs: 0,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastError: null,
    lastResult: undefined,
    nextRunAt: null,
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null
  let stopped = false

  const schedule = () => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    state.nextRunAt = new Date(Date.now() + intervalMs)
    timer = setTimeout(() => void tick(), intervalMs)
  }

  const tick = (force = false): Promise<void> => {
    if (inFlight) return inFlight
    if (state.paused && !force) {
      schedule()
      return Promise.resolve()
    }
    inFlight = (async () => {
      state.running = true
      state.nextRunAt = null
      state.lastStartedAt = new Date()
      try {
        state.lastResult = await fn()
        state.lastError = null
      } catch (e) {
        state.lastError = errorMessage(e)
        logger.error({ worker: name, err: state.lastError }, 'Falha no ciclo do worker')
      } finally {
        state.running = false
        state.runs++
        state.lastFinishedAt = new Date()
        inFlight = null
        schedule()
      }
    })()
    return inFlight
  }

  void tick()
  logger.info({ worker: name, intervalMs }, 'Worker iniciado')

  return {
    name,
    intervalMs,
    state,
    runNow: () => {
      if (timer) clearTimeout(timer)
      return tick(true)
    },
    setPaused: (paused) => {
      state.paused = paused
    },
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      state.nextRunAt = null
    },
  }
}

/** Atalho usado pelo worker sem interface: inicia o loop e devolve a função para parar. */
export function startLoop(
  name: string,
  intervalMs: number,
  fn: () => Promise<unknown>,
): () => void {
  const loop = createLoop(name, intervalMs, fn)
  return () => loop.stop()
}
