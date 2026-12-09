import { classifyHttpStatus, type MlBillingErrorKind } from '../../shared/utils/ml-billing'

export class HttpError extends Error {
  constructor(
    message: string,
    readonly kind: MlBillingErrorKind,
    readonly status?: number,
    readonly data?: unknown,
    readonly service?: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

function extractMessage(data: unknown): string | undefined {
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>
    for (const k of ['message', 'msg', 'error']) {
      if (typeof d[k] === 'string' && d[k]) return d[k] as string
    }
  }
  if (typeof data === 'string' && data.length < 500) return data
  return undefined
}

export function toHttpError(err: unknown, service: string): HttpError {
  if (err instanceof HttpError) return err
  const msg = err instanceof Error ? err.message : String(err)
  return new HttpError(`${service}: ${msg}`, 'transient', undefined, undefined, service)
}

export interface RequestOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  query?: Record<string, string | number | boolean | undefined>
  body?: BodyInit
  timeoutMs?: number
}

/** fetch com timeout; respostas não-2xx viram HttpError classificado pelo status. */
export async function requestJson<T>(
  service: string,
  url: string | URL,
  { method = 'GET', headers, query, body, timeoutMs = 20_000 }: RequestOptions = {},
): Promise<T> {
  const target = new URL(url)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) target.searchParams.set(key, String(value))
  }

  let response: Response
  try {
    response = await fetch(target, {
      method,
      headers: { Accept: 'application/json', ...headers },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw toHttpError(e, service)
  }

  const text = await response.text()
  let data: unknown = text
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    // mantém o texto bruto
  }

  if (!response.ok) {
    const msg = extractMessage(data) ?? response.statusText
    throw new HttpError(
      `${service}: ${response.status} - ${msg}`,
      classifyHttpStatus(response.status),
      response.status,
      data,
      service,
    )
  }
  return data as T
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Repete só erros transitórios. Use apenas em chamadas idempotentes (GET). */
export async function withRetry<T>(
  fn: () => Promise<T>,
  service: string,
  { retries = 3, baseDelayMs = 1000 }: { retries?: number; baseDelayMs?: number } = {},
): Promise<T> {
  let attempt = 0
  for (;;) {
    try {
      return await fn()
    } catch (e) {
      const err = toHttpError(e, service)
      if (err.kind !== 'transient' || attempt >= retries) throw err
      await sleep(baseDelayMs * 2 ** attempt)
      attempt++
    }
  }
}

/** Igual a requestJson, mas devolve o corpo bruto (PDF, ZIP...). */
export async function requestBytes(
  service: string,
  url: string | URL,
  { method = 'GET', headers, query, body, timeoutMs = 30_000 }: RequestOptions = {},
): Promise<{ bytes: Buffer; contentType: string | null }> {
  const target = new URL(url)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) target.searchParams.set(key, String(value))
  }
  let response: Response
  try {
    response = await fetch(target, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw toHttpError(e, service)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!response.ok) {
    let data: unknown = bytes.toString('utf8')
    try {
      data = JSON.parse(data as string)
    } catch {
      // mantém o texto
    }
    const msg = extractMessage(data) ?? response.statusText
    throw new HttpError(
      `${service}: ${response.status} - ${msg}`,
      classifyHttpStatus(response.status),
      response.status,
      data,
      service,
    )
  }
  return { bytes, contentType: response.headers.get('content-type') }
}
