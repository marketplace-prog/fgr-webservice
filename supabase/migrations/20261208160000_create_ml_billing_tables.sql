-- Automação de faturamento Mercado Livre (Coletas/Places) -> Magazord (NF-e).
-- Uma linha por envio do ML: é ao mesmo tempo o controle de idempotência e a fila
-- consumida pelo worker local (scripts/ml-billing-worker.ts).

CREATE TABLE IF NOT EXISTS public.ml_billing_shipments (
  id BIGSERIAL PRIMARY KEY,
  ml_shipment_id TEXT NOT NULL UNIQUE,
  ml_pack_id TEXT,
  ml_order_ids TEXT[] NOT NULL DEFAULT '{}',
  mz_codigo_pedido TEXT,
  mz_pedido_rastreio_id BIGINT,
  logistic_type TEXT,
  ml_status TEXT,
  ml_substatus TEXT,
  sla_expected_date TIMESTAMPTZ,
  sla_status TEXT,
  workflow_status TEXT NOT NULL DEFAULT 'PENDING_SLA'
    CONSTRAINT ml_billing_shipments_workflow_status_check CHECK (
      workflow_status IN (
        'PENDING_SLA',
        'READY_TO_INVOICE',
        'INVOICING',
        'AWAITING_NFE',
        'INVOICED',
        'XML_SENT',
        'READY_TO_PRINT',
        'PRINTED',
        'ERROR_MANUAL',
        'SKIPPED'
      )
    ),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  locked_until TIMESTAMPTZ,
  invoice_requested_at TIMESTAMPTZ,
  nfe_chave TEXT,
  nfe_numero TEXT,
  nfe_id BIGINT,
  last_error TEXT,
  last_error_payload JSONB,
  dry_run_result TEXT,
  printed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ml_billing_shipments_status
  ON public.ml_billing_shipments (workflow_status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_ml_billing_shipments_updated
  ON public.ml_billing_shipments (updated_at DESC);

CREATE TABLE IF NOT EXISTS public.ml_billing_events (
  id BIGSERIAL PRIMARY KEY,
  ml_shipment_id TEXT,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ml_billing_events_shipment
  ON public.ml_billing_events (ml_shipment_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.set_ml_billing_shipments_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ml_billing_shipments_updated_at ON public.ml_billing_shipments;
CREATE TRIGGER trg_ml_billing_shipments_updated_at
  BEFORE UPDATE ON public.ml_billing_shipments
  FOR EACH ROW EXECUTE FUNCTION public.set_ml_billing_shipments_updated_at();

-- Row Level Security (RLS)
-- Escrita exclusiva via service_role (worker local e rotas Nitro autenticadas).
ALTER TABLE public.ml_billing_shipments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ml_billing_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Allow authenticated users to read ml_billing_shipments"
  ON public.ml_billing_shipments FOR SELECT TO authenticated USING (true);

CREATE POLICY "Allow authenticated users to read ml_billing_events"
  ON public.ml_billing_events FOR SELECT TO authenticated USING (true);
