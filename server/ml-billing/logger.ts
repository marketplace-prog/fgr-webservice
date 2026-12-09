import { appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Logger do worker local: JSON por linha no console e em logs/ml-billing.log
 * (pasta já ignorada pelo git). Nunca registre tokens ou senhas.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface LogEntry {
  time: Date
  level: LogLevel
  msg: string
  fields: Record<string, unknown>
}

const minLevel = LEVELS[(process.env.LOG_LEVEL as LogLevel) || 'info'] ?? LEVELS.info
const logFile = join(resolve('logs'), 'ml-billing.log')
let fileReady = false
let sink: ((entry: LogEntry) => void) | null = null

/** Desvia a saída do console para `fn` (usado pelo console interativo). O arquivo continua. */
export function setLogSink(fn: ((entry: LogEntry) => void) | null) {
  sink = fn
}

function write(level: LogLevel, fields: Record<string, unknown>, msg: string) {
  if (LEVELS[level] < minLevel) return
  const time = new Date()
  const line = JSON.stringify({ time: time.toISOString(), level, msg, ...fields })
  if (sink) {
    sink({ time, level, msg, fields })
  } else {
    const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout
    out.write(`${line}\n`)
  }
  try {
    if (!fileReady) {
      mkdirSync(resolve('logs'), { recursive: true })
      fileReady = true
    }
    appendFileSync(logFile, `${line}\n`)
  } catch {
    // log em arquivo é melhor-esforço
  }
}

export const logger = {
  debug: (fields: Record<string, unknown>, msg: string) => write('debug', fields, msg),
  info: (fields: Record<string, unknown>, msg: string) => write('info', fields, msg),
  warn: (fields: Record<string, unknown>, msg: string) => write('warn', fields, msg),
  error: (fields: Record<string, unknown>, msg: string) => write('error', fields, msg),
}

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e))
