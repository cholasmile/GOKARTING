import { db } from '../db/db';
import { supabase, isSupabaseConfigured } from './supabase';
import { queryCache, CACHE_TTL } from './supabaseQueryHelper';
import { devLog } from './supabaseQueryHelper';
import {
  fetchTerminalConfig,
  getDefaultTerminalConfig,
  getTerminalScopedSupabase,
  TerminalConfig
} from './terminalConfig';
import type { Booking, FoodOrder, Payment } from '../types';

export interface ActivityDailyAbstract {
  id: string;
  business_date: string;
  terminal_id: string;
  activity_id: string;
  activity_name: string;
  sales_count: number;
  units_sold: number;
  total_net_sales: number;
  revision: number;
  updated_at: string;
}

export interface TerminalDailyAbstract {
  id: string;
  business_date: string;
  terminal_id: string;
  invoice_count: number;
  total_units: number;
  gross_sales: number;
  refund_amount: number;
  net_sales: number;
  cash_amount: number;
  upi_amount: number;
  card_amount: number;
  other_payment_amount: number;
  revision: number;
  updated_at: string;
}

export interface TerminalRegistryRow {
  terminal_id: string;
  terminal_name: string;
  enabled: boolean;
  invoice_start?: number | null;
  invoice_end?: number | null;
  last_synced_at?: string | null;
  last_seen_at?: string | null;
}

export interface MultiTerminalMatrixRow {
  activity_id: string;
  activity_name: string;
  byTerminal: Record<string, { units: number; amount: number; salesCount: number }>;
  totalUnits: number;
  totalAmount: number;
}

export interface MultiTerminalReportResult {
  terminals: TerminalRegistryRow[];
  matrixRows: MultiTerminalMatrixRow[];
  terminalSummaries: TerminalDailyAbstract[];
  kpis: {
    invoiceCount: number;
    totalUnits: number;
    grossSales: number;
    refundAmount: number;
    netSales: number;
    cashAmount: number;
    upiAmount: number;
    cardAmount: number;
    otherPaymentAmount: number;
  };
  lastSyncedAt: string;
  error?: string;
}

const HASH_STORAGE_KEY = 'deuce_abstract_sync_hashes_v2';
const REV_STORAGE_KEY = 'deuce_abstract_revisions_v2';
const LAST_SYNC_STORAGE_KEY = 'deuce_abstract_last_sync';
const OFFLINE_QUEUE_KEY = 'deuce_abstract_offline_queue_v1';

interface QueuedBatch {
  id: string;
  terminalId: string;
  activityRows: ActivityDailyAbstract[];
  terminalRows: TerminalDailyAbstract[];
  createdAt: string;
  retryCount: number;
}

export function getKolkataDateOffset(daysOffset = 0): string {
  const now = new Date();
  const shifted = new Date(now.getTime() + daysOffset * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(shifted);
}

export function getKolkataToday(): string {
  return getKolkataDateOffset(0);
}

export function getKolkataThreeMonthsAgo(): string {
  const todayStr = getKolkataToday();
  const [y, m, d] = todayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 - 3, d));
  return dt.toISOString().slice(0, 10);
}

export function toKolkataDateString(input?: string | Date | null): string {
  if (!input) return getKolkataToday();
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const dt = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(dt.getTime())) return getKolkataToday();
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(dt);
}

export function validateThreeMonthRange(
  startDate: string,
  endDate: string
): { valid: boolean; error?: string; minDate: string; maxDate: string } {
  const maxDate = getKolkataToday();
  const minDate = getKolkataThreeMonthsAgo();
  if (!startDate || !endDate) {
    return { valid: false, error: 'Start Date and End Date are required.', minDate, maxDate };
  }
  if (startDate > endDate) {
    return { valid: false, error: 'From Date cannot be later than To Date.', minDate, maxDate };
  }
  if (startDate < minDate) {
    return {
      valid: false,
      error: `Online reporting retains the latest rolling 3 months only (earliest allowed: ${minDate}).`,
      minDate,
      maxDate
    };
  }
  if (endDate > maxDate) {
    return {
      valid: false,
      error: `Future dates beyond today (${maxDate}) are not allowed.`,
      minDate,
      maxDate
    };
  }
  return { valid: true, minDate, maxDate };
}

class AbstractSalesEngine {
  private lastSyncedHashes = new Map<string, string>();
  private revisions = new Map<string, number>();
  private lastSyncedAt = '';
  private isSyncing = false;
  private backoffMs = 30_000;
  private nextAllowedSyncAt = 0;
  private lastHeartbeatAt = 0;

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        this.lastSyncedAt = localStorage.getItem(LAST_SYNC_STORAGE_KEY) || '';
        const rawHashes = localStorage.getItem(HASH_STORAGE_KEY);
        if (rawHashes) {
          Object.entries(JSON.parse(rawHashes)).forEach(([k, v]) => this.lastSyncedHashes.set(k, String(v)));
        }
        const rawRevs = localStorage.getItem(REV_STORAGE_KEY);
        if (rawRevs) {
          Object.entries(JSON.parse(rawRevs)).forEach(([k, v]) => this.revisions.set(k, Number(v) || 1));
        }
      } catch {}

      window.addEventListener('online', () => {
        this.backoffMs = 30_000;
        this.nextAllowedSyncAt = 0;
        this.flushOfflineQueue().catch(() => {});
        this.syncChangedAbstracts(false).catch(() => {});
      });
    }
  }

  public getLastSyncedAt(): string {
    return this.lastSyncedAt;
  }

  private nextRevision(key: string): number {
    const rev = (this.revisions.get(key) || 0) + 1;
    this.revisions.set(key, rev);
    return rev;
  }

  private persistSyncState(): void {
    try {
      localStorage.setItem(HASH_STORAGE_KEY, JSON.stringify(Object.fromEntries(this.lastSyncedHashes.entries())));
      localStorage.setItem(REV_STORAGE_KEY, JSON.stringify(Object.fromEntries(this.revisions.entries())));
      if (this.lastSyncedAt) {
        localStorage.setItem(LAST_SYNC_STORAGE_KEY, this.lastSyncedAt);
      }
    } catch {}
  }

  private loadQueue(): QueuedBatch[] {
    try {
      const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
      return raw ? (JSON.parse(raw) as QueuedBatch[]) : [];
    } catch {
      return [];
    }
  }

  private saveQueue(queue: QueuedBatch[]): void {
    try {
      localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue.slice(-100)));
    } catch {}
  }

  /**
   * Computes both activity-wise and terminal-wise daily summaries from local Dexie records.
   * - Uses Asia/Kolkata timezone
   * - Counts combo packages only once (never from combo_redemptions)
   * - Deduplicates invoices when a single invoice contains multiple activities
   * - Emits zero-value corrections for previously synced keys whose sales were all cancelled/refunded
   */
  public async computeLocalAbstracts(
    startDate: string,
    endDate: string,
    terminalId: string
  ): Promise<{
    activityRows: ActivityDailyAbstract[];
    terminalRows: TerminalDailyAbstract[];
  }> {
    const [allBookings, allOrders, allPayments] = await Promise.all([
      db.bookings.toArray(),
      db.orders.toArray(),
      db.payments.toArray()
    ]);

    const nowIso = new Date().toISOString();
    const activityMap = new Map<string, ActivityDailyAbstract>();
    const terminalMap = new Map<string, TerminalDailyAbstract>();
    const dateInvoiceSets = new Map<string, Set<string>>();

    const ensureTerminalDay = (bDate: string): TerminalDailyAbstract => {
      const id = `${bDate}_${terminalId}`;
      let row = terminalMap.get(id);
      if (!row) {
        row = {
          id,
          business_date: bDate,
          terminal_id: terminalId,
          invoice_count: 0,
          total_units: 0,
          gross_sales: 0,
          refund_amount: 0,
          net_sales: 0,
          cash_amount: 0,
          upi_amount: 0,
          card_amount: 0,
          other_payment_amount: 0,
          revision: this.revisions.get(id) || 1,
          updated_at: nowIso
        };
        terminalMap.set(id, row);
      }
      return row;
    };

    const addInvoiceRef = (bDate: string, invoiceKey: string) => {
      let set = dateInvoiceSets.get(bDate);
      if (!set) {
        set = new Set<string>();
        dateInvoiceSets.set(bDate, set);
      }
      set.add(invoiceKey);
    };

    const addActivityEntry = (bDate: string, actId: string, actName: string, salesCount: number, units: number, net: number) => {
      const id = `${bDate}_${terminalId}_${actId}`;
      const existing = activityMap.get(id);
      if (existing) {
        existing.sales_count += salesCount;
        existing.units_sold += units;
        existing.total_net_sales = Math.round((existing.total_net_sales + net) * 100) / 100;
      } else {
        activityMap.set(id, {
          id,
          business_date: bDate,
          terminal_id: terminalId,
          activity_id: actId,
          activity_name: actName,
          sales_count: salesCount,
          units_sold: units,
          total_net_sales: Math.round(net * 100) / 100,
          revision: this.revisions.get(id) || 1,
          updated_at: nowIso
        });
      }
    };

    // Map payments by bookingId/orderId for payment method breakdown
    const paymentsByRef = new Map<string, Payment[]>();
    for (const p of allPayments as Payment[]) {
      const ref = p.bookingId || p.orderId;
      if (!ref) continue;
      const list = paymentsByRef.get(ref) || [];
      list.push(p);
      paymentsByRef.set(ref, list);
    }

    const addPaymentBreakdown = (termDay: TerminalDailyAbstract, methodRaw: string, netAmt: number) => {
      if (netAmt <= 0) return;
      const m = (methodRaw || '').toLowerCase();
      if (m.includes('cash')) {
        termDay.cash_amount = Math.round((termDay.cash_amount + netAmt) * 100) / 100;
      } else if (m.includes('upi') || m.includes('qr')) {
        termDay.upi_amount = Math.round((termDay.upi_amount + netAmt) * 100) / 100;
      } else if (m.includes('card') || m.includes('pos') || m.includes('credit') || m.includes('debit')) {
        termDay.card_amount = Math.round((termDay.card_amount + netAmt) * 100) / 100;
      } else {
        termDay.other_payment_amount = Math.round((termDay.other_payment_amount + netAmt) * 100) / 100;
      }
    };

    // 1. Bookings (standard, package, and combo bookings — counted once)
    for (const b of allBookings as Booking[]) {
      if (b.paymentStatus === 'failed') continue;
      const bDate = toKolkataDateString(b.date || b.bookingDate || b.updatedAt);
      if (bDate < startDate || bDate > endDate) continue;

      const isCancelled = b.status === 'cancelled' || b.paymentStatus === 'cancelled';
      const gross = Number(b.totalAmount) || 0;
      const refund = isCancelled || b.paymentStatus === 'refunded'
        ? gross
        : Math.min(gross, Number(b.refundAmount) || 0);
      const net = Math.max(0, gross - refund);

      const termDay = ensureTerminalDay(bDate);
      termDay.gross_sales = Math.round((termDay.gross_sales + gross) * 100) / 100;
      termDay.refund_amount = Math.round((termDay.refund_amount + refund) * 100) / 100;
      termDay.net_sales = Math.round((termDay.net_sales + net) * 100) / 100;

      if (isCancelled || (b.paymentStatus === 'refunded' && net === 0)) {
        continue;
      }

      const invoiceKey = (b as any).invoiceNumber ? String((b as any).invoiceNumber) : b.id;
      addInvoiceRef(bDate, invoiceKey);

      const qty = Math.max(1, Number(b.quantity) || 1);
      termDay.total_units += qty;

      const linkedPayments = paymentsByRef.get(b.id) || [];
      if (linkedPayments.length > 0) {
        const payMethod =
          linkedPayments.find(p => p.status === 'paid' || p.status === 'success')?.method ||
          linkedPayments[0].method ||
          'cash';
        addPaymentBreakdown(termDay, payMethod, net);
      } else {
        addPaymentBreakdown(termDay, (b as any).paymentMethod || 'cash', net);
      }

      const isCombo =
        b.ticketType === 'combo' ||
        b.activityId === 'combo' ||
        (b.activityId || '').startsWith('combo-');

      const actId = isCombo
        ? b.packageId || 'combo-package'
        : b.activityId || 'general-activity';
      const actName = isCombo
        ? `Combo: ${b.packageName || b.activityName || 'Combo Package'}`
        : b.activityName || 'Activity';

      addActivityEntry(bDate, actId, actName, 1, qty, net);
    }

    // 2. Cafe & Gift Shop orders (separate categories)
    for (const o of allOrders as FoodOrder[]) {
      const oStatus = o.status as string;
      const oPayStatus = o.paymentStatus as string;
      if (oPayStatus === 'failed') continue;

      const oDate = toKolkataDateString(o.createdAt || o.updatedAt);
      if (oDate < startDate || oDate > endDate) continue;

      const isCancelledOrRefunded = oStatus === 'cancelled' || oPayStatus === 'refunded' || oPayStatus === 'cancelled';
      const gross = Number(o.totalAmount) || 0;
      const refund = isCancelledOrRefunded ? gross : 0;
      const net = Math.max(0, gross - refund);

      const termDay = ensureTerminalDay(oDate);
      termDay.gross_sales = Math.round((termDay.gross_sales + gross) * 100) / 100;
      termDay.refund_amount = Math.round((termDay.refund_amount + refund) * 100) / 100;
      termDay.net_sales = Math.round((termDay.net_sales + net) * 100) / 100;

      if (isCancelledOrRefunded) continue;

      const invoiceKey = o.invoiceNumber ? String(o.invoiceNumber) : o.id;
      addInvoiceRef(oDate, invoiceKey);

      const units = Array.isArray(o.items)
        ? Math.max(1, o.items.reduce((s, item) => s + (Number(item.quantity) || 1), 0))
        : 1;
      termDay.total_units += units;
      addPaymentBreakdown(termDay, o.paymentMethod || 'cash', net);

      const isGift = Array.isArray(o.items) && o.items.some(i => i.vendorId === 'vendor-gift-shop');
      const actId = isGift ? 'retail-gift-shop' : 'retail-food-cafe';
      const actName = isGift ? 'Deuce Souvenir & Gift Shop' : 'Forest Cafe & Food Street';
      addActivityEntry(oDate, actId, actName, 1, units, net);
    }

    // Finalize deduplicated invoice_count per date
    for (const [bDate, set] of dateInvoiceSets.entries()) {
      const td = terminalMap.get(`${bDate}_${terminalId}`);
      if (td) td.invoice_count = set.size;
    }

    // Zero-value corrections for previously synced activity keys within [startDate, endDate]
    // when all sales in that category were cancelled or refunded
    for (const key of this.lastSyncedHashes.keys()) {
      if (key.startsWith(`act:${terminalId}:`)) {
        const parts = key.split(':'); // act:<terminalId>:<business_date>:<activity_id>
        const bDate = parts[2];
        const actId = parts.slice(3).join(':');
        if (bDate >= startDate && bDate <= endDate) {
          const id = `${bDate}_${terminalId}_${actId}`;
          if (!activityMap.has(id)) {
            activityMap.set(id, {
              id,
              business_date: bDate,
              terminal_id: terminalId,
              activity_id: actId,
              activity_name: actId,
              sales_count: 0,
              units_sold: 0,
              total_net_sales: 0,
              revision: this.revisions.get(id) || 1,
              updated_at: nowIso
            });
          }
        }
      }
    }

    return {
      activityRows: Array.from(activityMap.values()).sort(
        (a, b) => b.business_date.localeCompare(a.business_date) || b.total_net_sales - a.total_net_sales
      ),
      terminalRows: Array.from(terminalMap.values()).sort((a, b) => b.business_date.localeCompare(a.business_date))
    };
  }

  private hashActivityRow(r: ActivityDailyAbstract): string {
    return `${r.sales_count}:${r.units_sold}:${r.total_net_sales.toFixed(2)}:${r.activity_name}`;
  }

  private hashTerminalRow(r: TerminalDailyAbstract): string {
    return [
      r.invoice_count,
      r.total_units,
      r.gross_sales.toFixed(2),
      r.refund_amount.toFixed(2),
      r.net_sales.toFixed(2),
      r.cash_amount.toFixed(2),
      r.upi_amount.toFixed(2),
      r.card_amount.toFixed(2),
      r.other_payment_amount.toFixed(2)
    ].join(':');
  }

  public async sendHeartbeat(cfg?: TerminalConfig): Promise<void> {
    if (!isSupabaseConfigured || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
    const config = cfg || (await fetchTerminalConfig());
    if (!config.cloudReportingEnabled) return;

    const intervalMs = Math.max(1, config.heartbeatIntervalMinutes || 5) * 60_000;
    if (Date.now() - this.lastHeartbeatAt < intervalMs) return;

    const client = getTerminalScopedSupabase(config.terminalId) || supabase;
    if (!client) return;

    const nowIso = new Date().toISOString();
    const { error } = await client.from('terminal_registry').upsert(
      {
        terminal_id: config.terminalId,
        terminal_name: config.terminalName,
        enabled: true,
        invoice_start: config.invoiceStart,
        invoice_end: config.invoiceEnd,
        last_seen_at: nowIso,
        last_synced_at: config.lastSuccessfulSyncAt || this.lastSyncedAt || null,
        updated_at: nowIso
      },
      { onConflict: 'terminal_id' }
    );
    if (!error) {
      this.lastHeartbeatAt = Date.now();
    }
  }

  public async flushOfflineQueue(): Promise<number> {
    if (!isSupabaseConfigured || (typeof navigator !== 'undefined' && !navigator.onLine)) return 0;
    const queue = this.loadQueue();
    if (queue.length === 0) return 0;

    const minDate = getKolkataThreeMonthsAgo();
    const remaining: QueuedBatch[] = [];
    let flushed = 0;

    for (const item of queue) {
      // Never recreate expired cloud records (> 3 months)
      const validActivities = item.activityRows.filter(r => r.business_date >= minDate);
      const validTerminals = item.terminalRows.filter(r => r.business_date >= minDate);
      if (validActivities.length === 0 && validTerminals.length === 0) {
        continue;
      }

      const client = getTerminalScopedSupabase(item.terminalId) || supabase;
      if (!client) {
        remaining.push(item);
        continue;
      }

      let ok = true;
      if (validActivities.length > 0) {
        const { error } = await client
          .from('daily_activity_sales_summary')
          .upsert(validActivities, { onConflict: 'business_date,terminal_id,activity_id' });
        if (error) ok = false;
      }
      if (ok && validTerminals.length > 0) {
        const { error } = await client
          .from('daily_terminal_sales_summary')
          .upsert(validTerminals, { onConflict: 'business_date,terminal_id' });
        if (error) ok = false;
      }

      if (ok) {
        flushed += validActivities.length + validTerminals.length;
      } else {
        remaining.push({ ...item, retryCount: item.retryCount + 1 });
      }
    }

    this.saveQueue(remaining);
    return flushed;
  }

  /**
   * Checks for local changes and uploads only changed summary records to Supabase.
   */
  public async syncChangedAbstracts(forceAll = false): Promise<{ syncedCount: number; lastSyncedAt: string }> {
    if (this.isSyncing) {
      return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
    }
    if (!forceAll && Date.now() < this.nextAllowedSyncAt) {
      return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
    }

    this.isSyncing = true;
    try {
      const cfg = await fetchTerminalConfig();
      const minDate = getKolkataThreeMonthsAgo();
      const maxDate = getKolkataToday();
      const { activityRows, terminalRows } = await this.computeLocalAbstracts(minDate, maxDate, cfg.terminalId);

      const changedActivities: ActivityDailyAbstract[] = [];
      for (const r of activityRows) {
        const hKey = `act:${cfg.terminalId}:${r.business_date}:${r.activity_id}`;
        const h = this.hashActivityRow(r);
        if (forceAll || this.lastSyncedHashes.get(hKey) !== h) {
          r.revision = this.nextRevision(r.id);
          changedActivities.push(r);
        }
      }

      const changedTerminals: TerminalDailyAbstract[] = [];
      for (const r of terminalRows) {
        const hKey = `term:${cfg.terminalId}:${r.business_date}`;
        const h = this.hashTerminalRow(r);
        if (forceAll || this.lastSyncedHashes.get(hKey) !== h) {
          r.revision = this.nextRevision(r.id);
          changedTerminals.push(r);
        }
      }

      // 1. Always persist to local SQLite first (offline-safe)
      if (changedActivities.length > 0 || changedTerminals.length > 0) {
        try {
          await fetch('/api/abstract-sales/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rows: changedActivities, terminalRows: changedTerminals })
          });
        } catch {}
      }

      if (!cfg.cloudReportingEnabled || !isSupabaseConfigured) {
        return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
      }

      // Flush any previously queued offline batches first
      await this.flushOfflineQueue();

      // Send heartbeat if due
      await this.sendHeartbeat(cfg);

      if (changedActivities.length === 0 && changedTerminals.length === 0) {
        return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
      }

      const isOnline = typeof navigator === 'undefined' || navigator.onLine;
      if (!isOnline) {
        const q = this.loadQueue();
        q.push({
          id: `abq-${Date.now()}`,
          terminalId: cfg.terminalId,
          activityRows: changedActivities,
          terminalRows: changedTerminals,
          createdAt: new Date().toISOString(),
          retryCount: 0
        });
        this.saveQueue(q);
        return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
      }

      const client = getTerminalScopedSupabase(cfg.terminalId) || supabase;
      if (!client) {
        return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
      }

      let uploadFailed = false;
      if (changedActivities.length > 0) {
        const { error } = await client
          .from('daily_activity_sales_summary')
          .upsert(changedActivities, { onConflict: 'business_date,terminal_id,activity_id' });
        if (error) {
          uploadFailed = true;
          console.warn('[AbstractSalesEngine] Activity summary upsert warning:', error.message);
        }
      }

      if (!uploadFailed && changedTerminals.length > 0) {
        const { error } = await client
          .from('daily_terminal_sales_summary')
          .upsert(changedTerminals, { onConflict: 'business_date,terminal_id' });
        if (error) {
          uploadFailed = true;
          console.warn('[AbstractSalesEngine] Terminal summary upsert warning:', error.message);
        }
      }

      if (uploadFailed) {
        // Exponential backoff + queue for retry
        const q = this.loadQueue();
        q.push({
          id: `abq-${Date.now()}`,
          terminalId: cfg.terminalId,
          activityRows: changedActivities,
          terminalRows: changedTerminals,
          createdAt: new Date().toISOString(),
          retryCount: 0
        });
        this.saveQueue(q);
        this.nextAllowedSyncAt = Date.now() + this.backoffMs;
        this.backoffMs = Math.min(300_000, this.backoffMs * 2);
        return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
      }

      // Success! Reset backoff, update hashes, registry, and local SQLite sync timestamp
      this.backoffMs = 30_000;
      this.nextAllowedSyncAt = 0;
      const nowIso = new Date().toISOString();
      this.lastSyncedAt = nowIso;

      for (const r of changedActivities) {
        this.lastSyncedHashes.set(`act:${cfg.terminalId}:${r.business_date}:${r.activity_id}`, this.hashActivityRow(r));
      }
      for (const r of changedTerminals) {
        this.lastSyncedHashes.set(`term:${cfg.terminalId}:${r.business_date}`, this.hashTerminalRow(r));
      }
      this.persistSyncState();

      await client.from('terminal_registry').upsert(
        {
          terminal_id: cfg.terminalId,
          terminal_name: cfg.terminalName,
          enabled: true,
          invoice_start: cfg.invoiceStart,
          invoice_end: cfg.invoiceEnd,
          last_synced_at: nowIso,
          last_seen_at: nowIso,
          updated_at: nowIso
        },
        { onConflict: 'terminal_id' }
      );
      this.lastHeartbeatAt = Date.now();

      try {
        await fetch('/api/terminal/sync-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lastSuccessfulSyncAt: nowIso })
        });
      } catch {}

      await this.pruneExpiredCloudSummaries(minDate, cfg.terminalId);

      const totalSynced = changedActivities.length + changedTerminals.length;
      devLog(`[AbstractSalesEngine] Synced ${totalSynced} summary record(s) for ${cfg.terminalId}.`);
      return { syncedCount: totalSynced, lastSyncedAt: this.lastSyncedAt };
    } finally {
      this.isSyncing = false;
    }
  }

  public async syncOnDailyClosing(): Promise<{ syncedCount: number; lastSyncedAt: string }> {
    return this.syncChangedAbstracts(true);
  }

  private async pruneExpiredCloudSummaries(minRetentionDate: string, terminalId: string): Promise<void> {
    try {
      const localCount = await db.bookings.count();
      let sqliteVerified = localCount > 0;
      if (!sqliteVerified) {
        try {
          const res = await fetch('/api/sqlite/stats');
          if (res.ok) {
            const stats = await res.json();
            sqliteVerified = Boolean(stats && (stats.ticketCount > 0 || stats.summaryCount > 0));
          }
        } catch {}
      }
      if (!sqliteVerified) return;

      const client = getTerminalScopedSupabase(terminalId) || supabase;
      if (!client) return;

      await client
        .from('daily_activity_sales_summary')
        .delete()
        .eq('terminal_id', terminalId)
        .lt('business_date', minRetentionDate);

      await client
        .from('daily_terminal_sales_summary')
        .delete()
        .eq('terminal_id', terminalId)
        .lt('business_date', minRetentionDate);
    } catch {}
  }

  /**
   * Consolidated multi-terminal online reporting query for /abstract-sales.
   */
  public async fetchMultiTerminalReport(
    startDate: string,
    endDate: string,
    terminalFilter = 'ALL',
    forceRefresh = false
  ): Promise<MultiTerminalReportResult> {
    const emptyKpis = {
      invoiceCount: 0,
      totalUnits: 0,
      grossSales: 0,
      refundAmount: 0,
      netSales: 0,
      cashAmount: 0,
      upiAmount: 0,
      cardAmount: 0,
      otherPaymentAmount: 0
    };

    const validation = validateThreeMonthRange(startDate, endDate);
    if (!validation.valid) {
      return {
        terminals: [],
        matrixRows: [],
        terminalSummaries: [],
        kpis: emptyKpis,
        lastSyncedAt: this.lastSyncedAt,
        error: validation.error
      };
    }

    const cacheKey = `multi_terminal_report:${startDate}:${endDate}:${terminalFilter}`;
    const cached = forceRefresh ? null : queryCache.get<MultiTerminalReportResult>(cacheKey);
    if (cached) return cached;

    let terminals: TerminalRegistryRow[] = [];
    let activityRows: ActivityDailyAbstract[] = [];
    let terminalSummaries: TerminalDailyAbstract[] = [];

    if (isSupabaseConfigured && supabase && (typeof navigator === 'undefined' || navigator.onLine)) {
      try {
        let actQuery = supabase
          .from('daily_activity_sales_summary')
          .select('id,business_date,terminal_id,activity_id,activity_name,sales_count,units_sold,total_net_sales,revision,updated_at')
          .gte('business_date', startDate)
          .lte('business_date', endDate);

        let termQuery = supabase
          .from('daily_terminal_sales_summary')
          .select('id,business_date,terminal_id,invoice_count,total_units,gross_sales,refund_amount,net_sales,cash_amount,upi_amount,card_amount,other_payment_amount,revision,updated_at')
          .gte('business_date', startDate)
          .lte('business_date', endDate);

        if (terminalFilter !== 'ALL') {
          actQuery = actQuery.eq('terminal_id', terminalFilter);
          termQuery = termQuery.eq('terminal_id', terminalFilter);
        }

        const [regRes, actRes, termRes] = await Promise.all([
          supabase
            .from('terminal_registry')
            .select('terminal_id,terminal_name,enabled,invoice_start,invoice_end,last_synced_at,last_seen_at')
            .order('terminal_id', { ascending: true }),
          actQuery,
          termQuery
        ]);

        if (!regRes.error && Array.isArray(regRes.data)) {
          terminals = regRes.data as TerminalRegistryRow[];
        }
        if (!actRes.error && Array.isArray(actRes.data)) {
          activityRows = actRes.data as ActivityDailyAbstract[];
        }
        if (!termRes.error && Array.isArray(termRes.data)) {
          terminalSummaries = termRes.data as TerminalDailyAbstract[];
        }
      } catch (err) {
        console.warn('[AbstractSalesEngine] Cloud fetch error:', err);
      }
    }

    // Local fallback if cloud unavailable
    if (activityRows.length === 0 && terminalSummaries.length === 0) {
      const cfg = getDefaultTerminalConfig();
      const local = await this.computeLocalAbstracts(startDate, endDate, cfg.terminalId);
      if (terminalFilter === 'ALL' || terminalFilter === cfg.terminalId) {
        activityRows = local.activityRows;
        terminalSummaries = local.terminalRows;
      }
      if (terminals.length === 0) {
        terminals = [
          {
            terminal_id: cfg.terminalId,
            terminal_name: cfg.terminalName,
            enabled: true,
            invoice_start: cfg.invoiceStart,
            invoice_end: cfg.invoiceEnd,
            last_synced_at: cfg.lastSuccessfulSyncAt || this.lastSyncedAt || null,
            last_seen_at: new Date().toISOString()
          }
        ];
      }
    }

    // Ensure any terminal present in summary rows appears dynamically in terminals list
    const knownTermIds = new Set(terminals.map(t => t.terminal_id));
    for (const r of activityRows) {
      if (r.terminal_id && !knownTermIds.has(r.terminal_id)) {
        knownTermIds.add(r.terminal_id);
        terminals.push({ terminal_id: r.terminal_id, terminal_name: r.terminal_id, enabled: true });
      }
    }
    for (const r of terminalSummaries) {
      if (r.terminal_id && !knownTermIds.has(r.terminal_id)) {
        knownTermIds.add(r.terminal_id);
        terminals.push({ terminal_id: r.terminal_id, terminal_name: r.terminal_id, enabled: true });
      }
    }
    terminals.sort((a, b) => a.terminal_id.localeCompare(b.terminal_id));

    // Build dynamic Activity × Terminal matrix
    const matrixMap = new Map<string, MultiTerminalMatrixRow>();
    for (const r of activityRows) {
      const actKey = r.activity_id;
      let row = matrixMap.get(actKey);
      if (!row) {
        row = {
          activity_id: r.activity_id,
          activity_name: r.activity_name,
          byTerminal: {},
          totalUnits: 0,
          totalAmount: 0
        };
        matrixMap.set(actKey, row);
      }
      const termId = r.terminal_id || 'TERM-1';
      const units = Number(r.units_sold ?? r.sales_count) || 0;
      const amt = Number(r.total_net_sales) || 0;
      const sc = Number(r.sales_count) || 0;

      if (!row.byTerminal[termId]) {
        row.byTerminal[termId] = { units: 0, amount: 0, salesCount: 0 };
      }
      row.byTerminal[termId].units += units;
      row.byTerminal[termId].amount = Math.round((row.byTerminal[termId].amount + amt) * 100) / 100;
      row.byTerminal[termId].salesCount += sc;

      row.totalUnits += units;
      row.totalAmount = Math.round((row.totalAmount + amt) * 100) / 100;
    }

    const matrixRows = Array.from(matrixMap.values()).sort((a, b) => b.totalAmount - a.totalAmount);

    // Aggregate KPIs from terminalSummaries (or fallback to matrixRows if terminalSummaries empty)
    const kpis = { ...emptyKpis };
    if (terminalSummaries.length > 0) {
      for (const ts of terminalSummaries) {
        kpis.invoiceCount += Number(ts.invoice_count) || 0;
        kpis.totalUnits += Number(ts.total_units) || 0;
        kpis.grossSales = Math.round((kpis.grossSales + (Number(ts.gross_sales) || 0)) * 100) / 100;
        kpis.refundAmount = Math.round((kpis.refundAmount + (Number(ts.refund_amount) || 0)) * 100) / 100;
        kpis.netSales = Math.round((kpis.netSales + (Number(ts.net_sales) || 0)) * 100) / 100;
        kpis.cashAmount = Math.round((kpis.cashAmount + (Number(ts.cash_amount) || 0)) * 100) / 100;
        kpis.upiAmount = Math.round((kpis.upiAmount + (Number(ts.upi_amount) || 0)) * 100) / 100;
        kpis.cardAmount = Math.round((kpis.cardAmount + (Number(ts.card_amount) || 0)) * 100) / 100;
        kpis.otherPaymentAmount = Math.round((kpis.otherPaymentAmount + (Number(ts.other_payment_amount) || 0)) * 100) / 100;
      }
    } else {
      for (const mr of matrixRows) {
        kpis.totalUnits += mr.totalUnits;
        kpis.netSales = Math.round((kpis.netSales + mr.totalAmount) * 100) / 100;
      }
      kpis.grossSales = kpis.netSales;
    }

    let latestSync = this.lastSyncedAt;
    for (const t of terminals) {
      if (t.last_synced_at && (!latestSync || t.last_synced_at > latestSync)) {
        latestSync = t.last_synced_at;
      }
    }

    const result: MultiTerminalReportResult = {
      terminals,
      matrixRows,
      terminalSummaries,
      kpis,
      lastSyncedAt: latestSync || ''
    };
    queryCache.set(cacheKey, result, CACHE_TTL.SUMMARY, 'daily_activity_sales_summary');
    return result;
  }
}

export const abstractSalesEngine = new AbstractSalesEngine();
