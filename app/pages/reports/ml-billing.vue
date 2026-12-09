<script setup lang="ts">
import { AlertTriangle, History, RefreshCw, RotateCcw } from '@lucide/vue'
import { toast } from 'vue-sonner'
import {
  ML_BILLING_STATUS,
  ML_BILLING_STATUS_LABELS,
  type MlBillingEventsResponse,
  type MlBillingShipment,
  type MlBillingShipmentsResponse,
  type MlBillingStatus,
  type MlBillingSummaryResponse,
} from '~~/shared/types/ml-billing'
import { isMlBillingStatus } from '~~/shared/utils/ml-billing'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import {
  Table,
  TableBody,
  TableCell,
  TableEmpty,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'

definePageMeta({
  title: 'Faturamento automático — Mercado Livre',
})

type StatusFilter = MlBillingStatus | ''

const FILTERS: { id: StatusFilter; label: string }[] = [
  { id: '', label: 'Em andamento e concluídos' },
  { id: ML_BILLING_STATUS.ERROR_MANUAL, label: ML_BILLING_STATUS_LABELS.ERROR_MANUAL },
  { id: ML_BILLING_STATUS.READY_TO_INVOICE, label: ML_BILLING_STATUS_LABELS.READY_TO_INVOICE },
  { id: ML_BILLING_STATUS.AWAITING_NFE, label: ML_BILLING_STATUS_LABELS.AWAITING_NFE },
  { id: ML_BILLING_STATUS.PENDING_SLA, label: ML_BILLING_STATUS_LABELS.PENDING_SLA },
  { id: ML_BILLING_STATUS.INVOICED, label: ML_BILLING_STATUS_LABELS.INVOICED },
  { id: ML_BILLING_STATUS.SKIPPED, label: ML_BILLING_STATUS_LABELS.SKIPPED },
]

const statusFilter = ref<StatusFilter>('')
const retrying = ref<string | null>(null)

const {
  data: summary,
  error: summaryError,
  refresh: refreshSummary,
} = await useFetch<MlBillingSummaryResponse>('/api/ml-billing/summary')

const {
  data: list,
  pending,
  error: listError,
  refresh: refreshList,
} = await useFetch<MlBillingShipmentsResponse>('/api/ml-billing/shipments', {
  query: computed(() => (statusFilter.value ? { status: statusFilter.value } : {})),
})

const shipments = computed(() => list.value?.shipments ?? [])
const error = computed(() => summaryError.value ?? listError.value)
const exceptionCount = computed(() => summary.value?.counts.ERROR_MANUAL ?? 0)

const dateTime = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  dateStyle: 'short',
  timeStyle: 'short',
})
const dateOnly = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  dateStyle: 'short',
})
const fmtDateTime = (value: string | null) => (value ? dateTime.format(new Date(value)) : '—')
const fmtDate = (value: string | null) => (value ? dateOnly.format(new Date(value)) : '—')

function filterCount(id: StatusFilter): number | null {
  const counts = summary.value?.counts
  if (!counts) return null
  if (id) return counts[id] ?? 0
  return Object.entries(counts)
    .filter(([status]) => status !== ML_BILLING_STATUS.SKIPPED)
    .reduce((sum, [, count]) => sum + (count ?? 0), 0)
}

function statusLabel(status: string) {
  return isMlBillingStatus(status) ? ML_BILLING_STATUS_LABELS[status] : status
}

function statusVariant(status: string) {
  switch (status) {
    case ML_BILLING_STATUS.ERROR_MANUAL:
      return 'destructive' as const
    case ML_BILLING_STATUS.INVOICED:
    case ML_BILLING_STATUS.XML_SENT:
    case ML_BILLING_STATUS.READY_TO_PRINT:
    case ML_BILLING_STATUS.PRINTED:
      return 'default' as const
    case ML_BILLING_STATUS.SKIPPED:
      return 'outline' as const
    default:
      return 'secondary' as const
  }
}

function detailOf(row: MlBillingShipment) {
  return row.last_error ?? row.dry_run_result ?? ''
}

async function refreshAll() {
  await Promise.all([refreshSummary(), refreshList()])
}

async function retry(row: MlBillingShipment) {
  retrying.value = row.ml_shipment_id
  try {
    await $fetch(`/api/ml-billing/shipments/${encodeURIComponent(row.ml_shipment_id)}/retry`, {
      method: 'POST',
    })
    toast.success(`Envio ${row.ml_shipment_id} voltou para a fila de faturamento.`)
    await refreshAll()
  } catch (e) {
    const message = (e as { data?: { message?: string } }).data?.message ?? 'Tente novamente.'
    toast.error(`Não foi possível reprocessar: ${message}`)
  } finally {
    retrying.value = null
  }
}

// --- Histórico ---------------------------------------------------------------------

const historyOpen = ref(false)
const historyShipment = ref<MlBillingShipment | null>(null)
const historyEvents = ref<MlBillingEventsResponse['events']>([])
const historyLoading = ref(false)

async function openHistory(row: MlBillingShipment) {
  historyShipment.value = row
  historyEvents.value = []
  historyOpen.value = true
  historyLoading.value = true
  try {
    const res = await $fetch<MlBillingEventsResponse>(
      `/api/ml-billing/shipments/${encodeURIComponent(row.ml_shipment_id)}/events`,
    )
    historyEvents.value = res.events
  } catch {
    toast.error('Não foi possível carregar o histórico do envio.')
  } finally {
    historyLoading.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-5 py-4">
    <!-- Header -->
    <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
      <div>
        <h1 class="text-2xl font-bold tracking-tight">Faturamento automático — Mercado Livre</h1>
        <p class="text-sm text-muted-foreground">
          Envios de Coletas e Places faturados na Magazord pelo worker local.
          <template v-if="summary?.lastActivityAt">
            Última atividade: {{ fmtDateTime(summary.lastActivityAt) }}.
          </template>
        </p>
      </div>
      <Button size="sm" variant="outline" :disabled="pending" @click="refreshAll">
        <RefreshCw class="mr-1.5 size-4" :class="{ 'animate-spin': pending }" />
        Atualizar
      </Button>
    </div>

    <!-- Error -->
    <Card v-if="error" class="border-destructive/40 bg-destructive/5">
      <CardHeader>
        <CardTitle class="text-base text-destructive">Erro ao carregar dados</CardTitle>
        <CardDescription>{{ error.message }}</CardDescription>
      </CardHeader>
    </Card>

    <template v-else>
      <!-- Exceções -->
      <button
        v-if="exceptionCount > 0 && statusFilter !== ML_BILLING_STATUS.ERROR_MANUAL"
        type="button"
        class="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-left text-sm text-destructive"
        @click="statusFilter = ML_BILLING_STATUS.ERROR_MANUAL"
      >
        <AlertTriangle class="size-4 shrink-0" />
        {{ exceptionCount }}
        {{ exceptionCount === 1 ? 'envio precisa' : 'envios precisam' }} de atenção manual. Ver
        exceções.
      </button>

      <!-- Filtros -->
      <div class="inline-flex flex-wrap gap-1 self-start rounded-lg border bg-muted p-1">
        <button
          v-for="opt in FILTERS"
          :key="opt.id"
          type="button"
          class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
          :class="
            statusFilter === opt.id
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground'
          "
          :aria-pressed="statusFilter === opt.id"
          @click="statusFilter = opt.id"
        >
          {{ opt.label }}
          <span v-if="filterCount(opt.id) !== null" class="ml-1 tabular-nums opacity-70">
            {{ filterCount(opt.id) }}
          </span>
        </button>
      </div>

      <!-- Tabela -->
      <Card>
        <CardContent class="p-0">
          <div v-if="pending && !list" class="flex flex-col gap-2 p-4">
            <Skeleton v-for="i in 5" :key="i" class="h-10 w-full" />
          </div>
          <Table v-else>
            <TableHeader>
              <TableRow>
                <TableHead>Envio ML</TableHead>
                <TableHead>Pedido Magazord</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Despacho</TableHead>
                <TableHead>NF-e</TableHead>
                <TableHead class="min-w-64">Detalhe</TableHead>
                <TableHead>Atualizado</TableHead>
                <TableHead class="text-right">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow v-for="row in shipments" :key="row.id">
                <TableCell>
                  <div class="font-medium tabular-nums">{{ row.ml_shipment_id }}</div>
                  <div class="text-xs text-muted-foreground">
                    <template v-if="row.ml_pack_id">Pack {{ row.ml_pack_id }} · </template>
                    {{ row.ml_order_ids.join(', ') }}
                  </div>
                </TableCell>
                <TableCell class="tabular-nums">{{ row.mz_codigo_pedido ?? '—' }}</TableCell>
                <TableCell>
                  <Badge :variant="statusVariant(row.workflow_status)">
                    {{ statusLabel(row.workflow_status) }}
                  </Badge>
                  <div v-if="row.attempts > 0" class="mt-1 text-xs text-muted-foreground">
                    {{ row.attempts }} {{ row.attempts === 1 ? 'tentativa' : 'tentativas' }}
                  </div>
                </TableCell>
                <TableCell class="tabular-nums">{{ fmtDate(row.sla_expected_date) }}</TableCell>
                <TableCell class="tabular-nums">{{ row.nfe_numero ?? '—' }}</TableCell>
                <TableCell
                  class="max-w-md text-xs whitespace-normal"
                  :class="row.last_error ? 'text-destructive' : 'text-muted-foreground'"
                >
                  {{ detailOf(row) || '—' }}
                </TableCell>
                <TableCell class="text-xs text-muted-foreground tabular-nums">
                  {{ fmtDateTime(row.updated_at) }}
                </TableCell>
                <TableCell class="text-right">
                  <div class="flex justify-end gap-1">
                    <Button
                      v-if="row.workflow_status === ML_BILLING_STATUS.ERROR_MANUAL"
                      size="sm"
                      :disabled="retrying === row.ml_shipment_id"
                      @click="retry(row)"
                    >
                      <RotateCcw class="mr-1.5 size-3.5" />
                      Reprocessar
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      :aria-label="`Histórico do envio ${row.ml_shipment_id}`"
                      @click="openHistory(row)"
                    >
                      <History class="size-4" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
              <TableEmpty v-if="!shipments.length" :colspan="8">
                Nenhum envio neste filtro.
              </TableEmpty>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <p class="text-xs text-muted-foreground">
        Reprocessar devolve uma exceção para a fila depois que o problema foi corrigido na Magazord
        (ex.: IE do cliente). Confira na Magazord se a NF-e não foi emitida antes de reprocessar um
        envio com tempo de NF-e esgotado.
      </p>
    </template>

    <!-- Histórico -->
    <Sheet v-model:open="historyOpen">
      <SheetContent class="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>Histórico do envio {{ historyShipment?.ml_shipment_id }}</SheetTitle>
          <SheetDescription>
            Eventos registrados pelo worker, do mais recente ao mais antigo.
          </SheetDescription>
        </SheetHeader>
        <div class="flex flex-col gap-3 px-4 pb-6">
          <template v-if="historyLoading">
            <Skeleton v-for="i in 4" :key="i" class="h-14 w-full" />
          </template>
          <p v-else-if="!historyEvents.length" class="text-sm text-muted-foreground">
            Nenhum evento registrado.
          </p>
          <div v-for="ev in historyEvents" v-else :key="ev.id" class="rounded-lg border p-3">
            <div class="flex items-center justify-between gap-2">
              <Badge variant="outline">{{ statusLabel(ev.type) }}</Badge>
              <span class="text-xs text-muted-foreground tabular-nums">
                {{ fmtDateTime(ev.created_at) }}
              </span>
            </div>
            <p class="mt-2 text-sm break-words">{{ ev.message }}</p>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  </div>
</template>
