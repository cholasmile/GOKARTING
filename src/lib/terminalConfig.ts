import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getComputerId } from './deviceSetup';

export interface TerminalConfig {
  terminalId: string;
  terminalName: string;
  invoiceStart: number;
  invoiceEnd: number;
  currentInvoiceSeq: number;
  nextInvoiceNumber: number;
  remainingInvoices: number;
  rangeExhausted: boolean;
  rangeWarning: boolean;
  cloudReportingEnabled: boolean;
  lastSuccessfulSyncAt: string | null;
  heartbeatIntervalMinutes: number;
  needsSeqReconciliation: boolean;
  maxRecordedInvoiceInRange: number | null;
  updatedAt?: string;
}

export interface InvoiceAllocationResult {
  success: boolean;
  invoiceNumber?: string;
  numericInvoiceNumber?: number;
  terminalId?: string;
  idempotentHit?: boolean;
  remainingInvoices?: number;
  rangeWarning?: boolean;
  code?: string;
  message?: string;
}

const LOCAL_TERM_CFG_KEY = 'deuce_terminal_config_cache';
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

let cachedTerminalClient: { terminalId: string; client: SupabaseClient } | null = null;

export function getDefaultTerminalConfig(): TerminalConfig {
  try {
    const raw = localStorage.getItem(LOCAL_TERM_CFG_KEY);
    if (raw) {
      return JSON.parse(raw) as TerminalConfig;
    }
  } catch {}
  const fallbackId = getComputerId() || 'TERM-1';
  return {
    terminalId: fallbackId,
    terminalName: 'Counter Terminal 1',
    invoiceStart: 1000001,
    invoiceEnd: 1999999,
    currentInvoiceSeq: 1000000,
    nextInvoiceNumber: 1000001,
    remainingInvoices: 999999,
    rangeExhausted: false,
    rangeWarning: false,
    cloudReportingEnabled: true,
    lastSuccessfulSyncAt: null,
    heartbeatIntervalMinutes: 5,
    needsSeqReconciliation: false,
    maxRecordedInvoiceInRange: null
  };
}

export function cacheTerminalConfig(cfg: TerminalConfig): void {
  try {
    localStorage.setItem(LOCAL_TERM_CFG_KEY, JSON.stringify(cfg));
  } catch {}
}

/**
 * Generates a random 7-digit serial number for cash transactions,
 * ensuring it does not fall inside the terminal's continuous UPI invoice range.
 */
export function generateRandomCashInvoiceNumber(): string {
  const cfg = getDefaultTerminalConfig();
  const start = Number(cfg.invoiceStart) || 1000001;
  const end = Number(cfg.invoiceEnd) || 1999999;

  const randomInt = (min: number, max: number): number => {
    const span = max - min + 1;
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return min + (buf[0] % span);
    }
    return min + Math.floor(Math.random() * span);
  };

  for (let i = 0; i < 50; i++) {
    const candidate = randomInt(1000000, 9999999);
    if (candidate < start || candidate > end) {
      return String(candidate);
    }
  }
  // Fallback to 8-digit random if the 7-digit range is fully occupied
  return String(randomInt(10000000, 99999999));
}

/**
 * Synchronously reserves the next numerical invoice number from the cached
 * terminal range (so synchronous callers get an immediate continuous number)
 * for UPI / digital transactions, or returns a random serial number for cash.
 * For continuous serials, immediately persists the allocation atomically to local
 * SQLite via /api/terminal/invoice/allocate with idempotencyKey.
 */
export function reserveLocalInvoiceNumberSync(params: {
  idempotencyKey: string;
  sourceType: 'booking' | 'ticket' | 'order';
  sourceId?: string;
  amount?: number;
  paymentMethod?: string;
  onAllocated?: (officialInvoiceNumber: string, res: InvoiceAllocationResult) => void;
}): { invoiceNumber: string; isRandomCash?: boolean; error?: string } {
  const method = String(params.paymentMethod || '').trim().toLowerCase();
  if (method === 'cash' || method === 'complimentary') {
    return {
      invoiceNumber: generateRandomCashInvoiceNumber(),
      isRandomCash: true
    };
  }

  const cfg = getDefaultTerminalConfig();
  if (cfg.needsSeqReconciliation) {
    return {
      invoiceNumber: '',
      error: 'Database was restored from backup. Reconcile invoice sequence in Terminal Configuration before issuing new invoices.'
    };
  }
  let nextSeq = Number(cfg.currentInvoiceSeq) + 1;
  if (nextSeq < Number(cfg.invoiceStart)) nextSeq = Number(cfg.invoiceStart);
  if (nextSeq > Number(cfg.invoiceEnd)) {
    return {
      invoiceNumber: '',
      error: `Allocated invoice range (${cfg.invoiceStart} - ${cfg.invoiceEnd}) is exhausted for ${cfg.terminalId}.`
    };
  }

  const updatedCfg: TerminalConfig = {
    ...cfg,
    currentInvoiceSeq: nextSeq,
    nextInvoiceNumber: nextSeq + 1,
    remainingInvoices: Math.max(0, Number(cfg.invoiceEnd) - nextSeq)
  };
  cacheTerminalConfig(updatedCfg);

  // Persist atomically to local SQLite
  allocateAtomicInvoiceNumber(params).then(res => {
    if (res.success && res.invoiceNumber && params.onAllocated) {
      params.onAllocated(res.invoiceNumber, res);
    }
  }).catch(() => {});

  return { invoiceNumber: String(nextSeq) };
}

export async function fetchTerminalConfig(): Promise<TerminalConfig> {
  try {
    const res = await fetch('/api/terminal/config');
    if (res.ok) {
      const data = await res.json();
      if (data?.success && data.config) {
        cacheTerminalConfig(data.config);
        return data.config as TerminalConfig;
      }
    }
  } catch {}
  return getDefaultTerminalConfig();
}

export async function saveTerminalConfig(patch: Partial<TerminalConfig>): Promise<{
  success: boolean;
  config?: TerminalConfig;
  message?: string;
}> {
  try {
    const res = await fetch('/api/terminal/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json();
    if (data?.success && data.config) {
      cacheTerminalConfig(data.config);
    }
    return data;
  } catch (err: any) {
    return { success: false, message: err?.message || 'Failed to save terminal configuration.' };
  }
}

export async function allocateAtomicInvoiceNumber(params: {
  idempotencyKey: string;
  sourceType: 'booking' | 'ticket' | 'order';
  sourceId?: string;
  amount?: number;
}): Promise<InvoiceAllocationResult> {
  try {
    const res = await fetch('/api/terminal/invoice/allocate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params)
    });
    const data = await res.json();
    if (data?.success) {
      // Refresh cached config asynchronously
      fetchTerminalConfig().catch(() => {});
    }
    return data as InvoiceAllocationResult;
  } catch (err: any) {
    return {
      success: false,
      code: 'LOCAL_SERVER_UNREACHABLE',
      message: err?.message || 'Local SQLite server unreachable for atomic invoice allocation.'
    };
  }
}

export async function reconcileInvoiceSequence(confirmedCurrentSeq: number): Promise<{
  success: boolean;
  config?: TerminalConfig;
  message?: string;
}> {
  try {
    const res = await fetch('/api/terminal/invoice/reconcile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedCurrentSeq })
    });
    const data = await res.json();
    if (data?.success && data.config) {
      cacheTerminalConfig(data.config);
    }
    return data;
  } catch (err: any) {
    return { success: false, message: err?.message || 'Reconciliation failed.' };
  }
}

/**
 * Returns a Supabase client scoped with x-terminal-id header so RLS policies
 * enforce that each terminal can only write its own summary records.
 */
export function getTerminalScopedSupabase(terminalId: string): SupabaseClient | null {
  if (!supabaseUrl || !supabaseAnonKey || supabaseUrl.includes('your-project-id')) {
    return null;
  }
  if (cachedTerminalClient && cachedTerminalClient.terminalId === terminalId) {
    return cachedTerminalClient.client;
  }
  const client = createClient(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: {
        'x-terminal-id': terminalId
      }
    }
  });
  cachedTerminalClient = { terminalId, client };
  return client;
}
