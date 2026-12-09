import { z } from 'zod'
import { ML_BILLING_DEFAULT_LOGISTIC_TYPES } from '../../shared/utils/ml-billing'

/**
 * Configuração do worker local de faturamento ML -> Magazord.
 * Lida de process.env (o Bun carrega o `.env` da raiz automaticamente). Reaproveita as
 * credenciais já usadas pelo fgr-webservice (Supabase, Mercado Livre e Magazord).
 */

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v)
const optionalString = z.preprocess(emptyToUndefined, z.string().optional())
const requiredString = (name: string) =>
  z.preprocess(emptyToUndefined, z.string({ error: `${name} é obrigatória` }))
const bool = (def: boolean) =>
  z
    .preprocess(emptyToUndefined, z.enum(['true', 'false']).default(def ? 'true' : 'false'))
    .transform((v) => v === 'true')
const positiveInt = (def: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(def))
const optionalPositiveInt = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().positive().optional(),
)

const schema = z.object({
  SUPABASE_URL: requiredString('SUPABASE_URL'),
  SUPABASE_SERVICE_KEY: requiredString('NUXT_SUPABASE_SECRET_KEY (ou NUXT_SUPABASE_SERVICE_KEY)'),

  ML_CLIENT_ID: requiredString('ML_CLIENT_ID'),
  ML_CLIENT_SECRET: requiredString('ML_CLIENT_SECRET'),

  MAGAZORD_API_URL: requiredString('MAGAZORD_API_URL'),
  MAGAZORD_API_TOKEN: requiredString('MAGAZORD_API_TOKEN'),
  MAGAZORD_API_PASSWORD: requiredString('MAGAZORD_API_PASSWORD'),

  ML_BILLING_LOGISTIC_TYPES: z
    .preprocess(emptyToUndefined, z.string().default(ML_BILLING_DEFAULT_LOGISTIC_TYPES.join(',')))
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ML_BILLING_LOOKBACK_DAYS: positiveInt(5),

  ML_BILLING_MZ_ENTIDADE_FATURAMENTO_ID: optionalPositiveInt,
  ML_BILLING_MZ_ID_USUARIO: optionalPositiveInt,
  ML_BILLING_MZ_IMPRESSAO_AUTOMATICA: bool(false),
  ML_BILLING_MZ_PERMITE_IE_NAO_CONFIRMADA: bool(false),

  /** false = modo seguro: valida na Magazord e registra o que faria, sem emitir NF-e. */
  ML_BILLING_INVOICE_ENABLED: bool(false),
  ML_BILLING_INVOICE_MAX_ATTEMPTS: positiveInt(5),
  ML_BILLING_NFE_WAIT_TIMEOUT_MINUTES: positiveInt(30),

  ML_BILLING_INGEST_INTERVAL_SECONDS: positiveInt(150),
  ML_BILLING_INVOICE_INTERVAL_SECONDS: positiveInt(60),

  /** Etapa 2: confere o XML no ML e imprime DANFE + etiqueta. */
  ML_BILLING_FULFILLMENT_INTERVAL_SECONDS: positiveInt(30),
  /** Tempo máximo para o XML (enviado pela Magazord) aparecer no ML antes de virar exceção. */
  ML_BILLING_XML_WAIT_TIMEOUT_MINUTES: positiveInt(60),
  /** false = só deixa em "Pronto para imprimir" (imprima pelo menu `bun run billing`). */
  ML_BILLING_PRINT_ENABLED: bool(false),
  ML_BILLING_PRINT_MAX_ATTEMPTS: positiveInt(5),
  /** Laser do DANFE via IPP, ex.: http://IP-DA-IMPRESSORA:631/ipp/print */
  ML_BILLING_DANFE_PRINTER_IPP_URL: optionalString,
  /** Margem livre (mm) em volta do DANFE: o PDF é reduzido antes de imprimir. 0 = 100%. */
  ML_BILLING_DANFE_MARGIN_MM: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0).max(30).default(6),
  ),
  /** Escala pedida à impressora (IPP). A HP ignora em PDF direto; a margem acima resolve. */
  ML_BILLING_DANFE_PRINT_SCALING: z.preprocess(
    emptyToUndefined,
    z.enum(['auto', 'auto-fit', 'fill', 'fit', 'none']).default('none'),
  ),
  ML_BILLING_DANFE_MEDIA: z.preprocess(emptyToUndefined, z.string().default('iso_a4_210x297mm')),
  /** Zebra da etiqueta (ZPL por socket RAW). */
  ML_BILLING_LABEL_PRINTER_HOST: optionalString,
  ML_BILLING_LABEL_PRINTER_PORT: positiveInt(9100),

  /** POST JSON com `text` (Slack/n8n) e `content` (Discord). */
  ML_BILLING_ALERT_WEBHOOK_URL: optionalString,
})

export type MlBillingConfig = z.infer<typeof schema>

let cached: MlBillingConfig | null = null

export function loadMlBillingConfig(env: NodeJS.ProcessEnv = process.env): MlBillingConfig {
  if (cached) return cached
  const parsed = schema.safeParse({
    ...env,
    SUPABASE_SERVICE_KEY:
      env.NUXT_SUPABASE_SECRET_KEY ||
      env.SUPABASE_SECRET_KEY ||
      env.NUXT_SUPABASE_SERVICE_KEY ||
      env.SUPABASE_SERVICE_KEY,
  })
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n')
    throw new Error(`Configuração inválida do faturamento ML (.env):\n${issues}`)
  }
  cached = parsed.data
  return cached
}
