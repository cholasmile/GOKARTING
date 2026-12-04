import { db } from '../db/db';
import { supabase, isSupabaseConfigured } from './supabase';
import { devLog, queryCache, CACHE_TTL } from './supabaseQueryHelper';
import { Booking, FoodOrder } from '../types';

export interface ActivityDailyAbstract {
  id: string; // `${business_date}_${activity_id}`
  business_date: string; // YYYY-MM-DD (Asia/Kolkata)
  activity_id: string;
  activity_name: string;
  sales_count: number;
  total_net_sales: number;
  last_synced_at: string;
}

export interface DateRangeValidation {
  valid: boolean;
  error?: string;
  minDate: string;
  maxDate: string;
}

const KOLKATA_TZ = 'Asia/Kolkata';
const ABSTRACT_SYNC_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const ABSTRACT_COLUMNS =
  'id,business_date,activity_id,activity_name,sales_count,total_net_sales,last_synced_at';

/**
 * Formats any Date or ISO string to YYYY-MM-DD in Asia/Kolkata timezone.
 */
export function toKolkataDateString(input?: Date | string): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const d = input ? new Date(input) : new Date();
  if (isNaN(d.getTime())) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: KOLKATA_TZ }).format(new Date());
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: KOLKATA_TZ }).format(d);
}

export function getKolkataToday(): string {
  return toKolkataDateString(new Date());
}

/**
 * Returns YYYY-MM-DD exactly 3 calendar months ago in Asia/Kolkata timezone.
 */
export function getKolkataThreeMonthsAgo(): string {
  const todayStr = getKolkataToday();
  const [y, m, d] = todayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 - 3, d));
  return dt.toISOString().slice(0, 10);
}

/**
 * Validates that a custom date range falls strictly within the latest rolling 3 months
 * and does not include future dates (Asia/Kolkata timezone).
 */
export function validateThreeMonthRange(fromDate: string, toDate: string): DateRangeValidation {
  const minDate = getKolkataThreeMonthsAgo();
  const maxDate = getKolkataToday();

  if (!fromDate || !toDate || !/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    return { valid: false, error: 'Please select valid From Date and To Date.', minDate, maxDate };
  }
  if (fromDate > toDate) {
    return { valid: false, error: 'From Date cannot be later than To Date.', minDate, maxDate };
  }
  if (fromDate < minDate) {
    return { valid: false, error: `Dates older than 3 months (${minDate}) are not available in the online dashboard.`, minDate, maxDate };
  }
  if (toDate > maxDate) {
    return { valid: false, error: `Future dates beyond today (${maxDate}) are not allowed.`, minDate, maxDate };
  }
  return { valid: true, minDate, maxDate };
}

class AbstractSalesEngine {
  private lastSyncedHashes = new Map<string, string>();
  private syncTimer: any = null;
  private isSyncing = false;
  private lastSyncedAt: string = '';

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        this.lastSyncedAt = localStorage.getItem('deuce_abstract_last_sync') || '';
        const savedHashes = localStorage.getItem('deuce_abstract_sync_hashes');
        if (savedHashes) {
          const parsed = JSON.parse(savedHashes);
          Object.entries(parsed).forEach(([k, v]) => this.lastSyncedHashes.set(k, String(v)));
        }
      } catch {}

      // Synchronize changed abstract records every 15 minutes
      this.syncTimer = setInterval(() => {
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          this.syncChangedAbstracts(false);
        }
      }, ABSTRACT_SYNC_INTERVAL_MS);
    }
  }

  public getLastSyncedAt(): string {
    return this.lastSyncedAt;
  }

  public destroy(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  /**
   * Computes consolidated activity-wise sales from local Dexie records for a given date range.
   * Combo packages are counted once via their Booking net amount (never double-counted).
   */
  public async computeLocalActivityAbstracts(
    startDate: string,
    endDate: string
  ): Promise<ActivityDailyAbstract[]> {
    const [allBookings, allOrders] = await Promise.all([
      db.bookings.toArray(),
      db.orders.toArray()
    ]);

    const grouped = new Map<string, ActivityDailyAbstract>();
    const nowIso = new Date().toISOString();

    const addEntry = (bDate: string, actId: string, actName: string, count: number, netAmount: number) => {
      const id = `${bDate}_${actId}`;
      const existing = grouped.get(id);
      if (existing) {
        existing.sales_count += count;
        existing.total_net_sales = Math.round((existing.total_net_sales + netAmount) * 100) / 100;
      } else {
        grouped.set(id, {
          id,
          business_date: bDate,
          activity_id: actId,
          activity_name: actName,
          sales_count: count,
          total_net_sales: Math.round(netAmount * 100) / 100,
          last_synced_at: nowIso
        });
      }
    };

    // 1. Bookings (includes standard, package, and combo bookings without double-counting)
    for (const b of allBookings as Booking[]) {
      if (b.paymentStatus === 'cancelled' || b.paymentStatus === 'failed' || b.status === 'cancelled') {
        continue;
      }
      const bDate = toKolkataDateString(b.date || b.bookingDate || b.updatedAt);
      if (bDate < startDate || bDate > endDate) continue;

      const gross = Number(b.totalAmount) || 0;
      const refund = b.paymentStatus === 'refunded' ? gross : Number(b.refundAmount) || 0;
      const net = Math.max(0, gross - refund);
      if (b.paymentStatus === 'refunded' && net === 0) continue;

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

      const qty = Math.max(1, Number(b.quantity) || 1);
      addEntry(bDate, actId, actName, qty, net);
    }

    // 2. Cafe & Gift Shop orders
    for (const o of allOrders as FoodOrder[]) {
      const oStatus = o.status as string;
      const oPayStatus = o.paymentStatus as string;
      if (oStatus === 'cancelled' || oPayStatus === 'failed' || oPayStatus === 'refunded') {
        continue;
      }
      const oDate = toKolkataDateString(o.createdAt || o.updatedAt);
      if (oDate < startDate || oDate > endDate) continue;

      const net = Math.max(0, Number(o.totalAmount) || 0);
      const isGift = Array.isArray(o.items) && o.items.some(i => i.vendorId === 'vendor-gift-shop');
      const actId = isGift ? 'retail-gift-shop' : 'retail-food-cafe';
      const actName = isGift ? 'Deuce Souvenir & Gift Shop' : 'Forest Cafe & Food Street';
      addEntry(oDate, actId, actName, 1, net);
    }

    return Array.from(grouped.values()).sort((a, b) =>
      b.business_date.localeCompare(a.business_date) || b.total_net_sales - a.total_net_sales
    );
  }

  private hashRow(row: ActivityDailyAbstract): string {
    return `${row.sales_count}:${row.total_net_sales.toFixed(2)}:${row.activity_name}`;
  }

  /**
   * Batch upserts only changed abstract rows to local SQLite and Supabase (within 3-month window).
   */
  public async syncChangedAbstracts(forceAll = false): Promise<{ syncedCount: number; lastSyncedAt: string }> {
    if (this.isSyncing) {
      return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
    }

    this.isSyncing = true;
    try {
      const minDate = getKolkataThreeMonthsAgo();
      const maxDate = getKolkataToday();
      const rows = await this.computeLocalActivityAbstracts(minDate, maxDate);

      const changedRows = forceAll
        ? rows
        : rows.filter(r => this.lastSyncedHashes.get(r.id) !== this.hashRow(r));

      if (changedRows.length === 0) {
        return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
      }

      const nowIso = new Date().toISOString();
      const payload = changedRows.map(r => ({ ...r, last_synced_at: nowIso }));

      // 1. Always persist to local SQLite backend first
      try {
        await fetch('/api/abstract-sales/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rows: payload })
        });
      } catch {
        // Local Express server may not be running in static/Vercel mode
      }

      // 2. Batch upsert to Supabase if online & configured
      if (isSupabaseConfigured && supabase && (typeof navigator === 'undefined' || navigator.onLine)) {
        const { error } = await supabase
          .from('daily_activity_sales_summary')
          .upsert(payload, { onConflict: 'business_date,activity_id' });

        if (error) {
          // Graceful fallback if table hasn't been created in Supabase yet
          if (error.code !== 'PGRST205') {
            console.warn('[AbstractSalesEngine] Supabase batch upsert warning:', error.message);
          }
          return { syncedCount: 0, lastSyncedAt: this.lastSyncedAt };
        }

        // Prune expired records (> 3 months) after verifying local retention
        await this.pruneExpiredCloudSummaries(minDate);
      }

      for (const r of payload) {
        this.lastSyncedHashes.set(r.id, this.hashRow(r));
      }
      this.lastSyncedAt = nowIso;
      try {
        localStorage.setItem('deuce_abstract_last_sync', nowIso);
        localStorage.setItem(
          'deuce_abstract_sync_hashes',
          JSON.stringify(Object.fromEntries(this.lastSyncedHashes.entries()))
        );
      } catch {}

      queryCache.invalidateTable('daily_activity_sales_summary');
      devLog(`[AbstractSalesEngine] Batch synced ${payload.length} changed abstract records.`);
      return { syncedCount: payload.length, lastSyncedAt: nowIso };
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Immediate sync triggered during Daily Closing.
   */
  public async syncOnDailyClosing(): Promise<{ syncedCount: number; lastSyncedAt: string }> {
    return this.syncChangedAbstracts(true);
  }

  /**
   * Automatically removes expired summary records older than 3 months from Supabase
   * ONLY after verifying local retention exists.
   */
  public async pruneExpiredCloudSummaries(minRetentionDate: string): Promise<void> {
    if (!isSupabaseConfigured || !supabase) return;
    try {
      // Verify local retention (SQLite or Dexie has data) before pruning cloud summaries
      const localCount = await db.bookings.count();
      let sqliteVerified = localCount > 0;
      if (!sqliteVerified) {
        try {
          const res = await fetch('/api/sqlite/stats');
          if (res.ok) {
            const stats = await res.json();
            sqliteVerified = Boolean(stats && (stats.tickets > 0 || stats.summaries > 0));
          }
        } catch {}
      }
      if (!sqliteVerified) return;

      const { error } = await supabase
        .from('daily_activity_sales_summary')
        .delete()
        .lt('business_date', minRetentionDate);

      if (error && error.code !== 'PGRST205') {
        console.warn('[AbstractSalesEngine] Cloud retention prune warning:', error.message);
      }
    } catch {}
  }

  /**
   * Fetches consolidated activity-wise abstract sales for the Online Dashboard.
   * Only called on Today's Sales load or when user clicks "Generate Report".
   */
  public async fetchOnlineAbstractReport(
    startDate: string,
    endDate: string
  ): Promise<{
    rows: Array<{ activity_id: string; activity_name: string; sales_count: number; total_net_sales: number }>;
    grandTotalSalesCount: number;
    grandTotalAmount: number;
    lastSyncedAt: string;
    error?: string;
  }> {
    const validation = validateThreeMonthRange(startDate, endDate);
    if (!validation.valid) {
      return {
        rows: [],
        grandTotalSalesCount: 0,
        grandTotalAmount: 0,
        lastSyncedAt: this.lastSyncedAt,
        error: validation.error
      };
    }

    const cacheKey = `daily_activity_sales_summary:report:${startDate}:${endDate}`;
    const cached = queryCache.get<ActivityDailyAbstract[]>(cacheKey);

    let rawRows: ActivityDailyAbstract[] = cached || [];

    if (!cached) {
      let fetchedFromCloud = false;

      if (isSupabaseConfigured && supabase && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          const { data, error } = await supabase
            .from('daily_activity_sales_summary')
            .select(ABSTRACT_COLUMNS)
            .gte('business_date', startDate)
            .lte('business_date', endDate)
            .order('business_date', { ascending: false });

          if (!error && Array.isArray(data) && data.length > 0) {
            rawRows = data as ActivityDailyAbstract[];
            fetchedFromCloud = true;
          }
        } catch {}
      }

      // Overlay/fallback with local computation for today or offline mode
      const localRows = await this.computeLocalActivityAbstracts(startDate, endDate);
      if (!fetchedFromCloud) {
        rawRows = localRows;
      } else {
        // Merge today's live local figures so Today's Sales is always up to the second
        const today = getKolkataToday();
        if (endDate >= today) {
          const map = new Map<string, ActivityDailyAbstract>();
          for (const r of rawRows) map.set(r.id || `${r.business_date}_${r.activity_id}`, r);
          for (const lr of localRows) {
            if (lr.business_date === today) {
              map.set(lr.id, lr);
            }
          }
          rawRows = Array.from(map.values());
        }
      }

      queryCache.set(cacheKey, rawRows, CACHE_TTL.SUMMARY, 'daily_activity_sales_summary');
    }

    // Aggregate across the selected date range by activity
    const byActivity = new Map<
      string,
      { activity_id: string; activity_name: string; sales_count: number; total_net_sales: number }
    >();
    let latestSync = this.lastSyncedAt;

    for (const r of rawRows) {
      if (r.last_synced_at && (!latestSync || r.last_synced_at > latestSync)) {
        latestSync = r.last_synced_at;
      }
      const existing = byActivity.get(r.activity_id);
      if (existing) {
        existing.sales_count += Number(r.sales_count) || 0;
        existing.total_net_sales = Math.round((existing.total_net_sales + (Number(r.total_net_sales) || 0)) * 100) / 100;
      } else {
        byActivity.set(r.activity_id, {
          activity_id: r.activity_id,
          activity_name: r.activity_name,
          sales_count: Number(r.sales_count) || 0,
          total_net_sales: Math.round((Number(r.total_net_sales) || 0) * 100) / 100
        });
      }
    }

    const aggregatedRows = Array.from(byActivity.values()).sort(
      (a, b) => b.total_net_sales - a.total_net_sales
    );

    const grandTotalSalesCount = aggregatedRows.reduce((s, r) => s + r.sales_count, 0);
    const grandTotalAmount =
      Math.round(aggregatedRows.reduce((s, r) => s + r.total_net_sales, 0) * 100) / 100;

    return {
      rows: aggregatedRows,
      grandTotalSalesCount,
      grandTotalAmount,
      lastSyncedAt: latestSync || ''
    };
  }
}

export const abstractSalesEngine = new AbstractSalesEngine();
