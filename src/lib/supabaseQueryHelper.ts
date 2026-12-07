import { supabase, isSupabaseConfigured } from './supabase';
import { supabaseTelemetry, estimateJsonBytes } from './supabaseTelemetry';

const IS_DEV = typeof import.meta !== 'undefined' && Boolean((import.meta as any).env?.DEV);

export const devLog = (...args: any[]) => {
  if (IS_DEV) {
    console.log(...args);
  }
};

// In-flight request deduplication map (prevents duplicate concurrent queries)
const inFlightRequests = new Map<string, Promise<any>>();

/**
 * Explicit column projections replacing unbounded select('*') queries.
 * Reduces Supabase egress by excluding unnecessary/unrequested columns.
 */
export const TABLE_SELECT_COLUMNS: Record<string, string> = {
  activities:
    'id,name,description,adultPrice,childPrice,image,dailyLimit,safetyInstructions,packages,type,duration,ageRequirement,isActive,displayOrder,offers,updatedAt',
  food_vendors: 'id,name,type,image,ownerName,stallNumber,updatedAt',
  menu_items:
    'id,vendorId,name,description,price,category,isAvailable,image,currentStock,stockQuantity,unit,purchasePrice,updatedAt',
  inventory:
    'id,vendorId,name,currentStock,minStockLevel,unit,category,openingStock,totalPurchased,totalConsumed,totalSold,totalWasted,lastPurchaseDate,lastPurchasePrice,costPrice,updatedAt',
  bookings:
    'id,customerName,customerEmail,customerPhone,activityId,activityName,date,timeSlot,ticketType,details,quantity,totalAmount,paymentStatus,bookingDate,discountType,discountPercentage,discountAmount,originalAmount,status,packageId,packageName,unitPrice,refundAmount,refundMethod,refundedAt,updatedAt',
  tickets:
    'id,bookingId,customerName,customerEmail,customerPhone,activityId,activityName,date,timeSlot,ticketType,quantity,qrCodeValue,status,scannedAt,scannedBy,packageId,packageName,unitPrice,refundAmount,refundedAt,updatedAt',
  food_orders:
    'id,customerName,customerEmail,customerPhone,items,totalAmount,subtotal,taxRate,taxAmount,cgstAmount,sgstAmount,status,paymentStatus,paymentMethod,invoiceNumber,tokenNumber,createdAt,updatedAt',
  payments:
    'id,orderId,bookingId,amount,method,status,transactionId,timestamp,invoice_id,customer_id,currency,payment_method,payment_status,gateway,ticketId,customerName,customerPhone,activityName,counterId,staffId,referenceNumber,amountReceived,changeGiven,confirmedAt,razorpayOrderId,razorpayPaymentId,updatedAt',
  users: 'id,name,email,role,department,phone,vendorId,employmentStatus,employeeId,designation,updatedAt',
  notifications: 'id,recipient,title,body,channel,sentAt,read',
  daily_sales_summary:
    'id,business_date,computer_id,total_tickets,single_kart_tickets,double_kart_tickets,silver_package_tickets,golden_package_tickets,total_gokart_sales,air_rifle_sales,horse_riding_sales,car_simulator_sales,moto_simulation_sales,cash_total,upi_total,card_total,total_sales,last_synced_at',
  combo_packs:
    'id,name,description,price,originalPrice,image,isActive,validityDays,entitlements,updatedAt',
  combo_redemptions:
    'id,comboPackId,comboPackName,bookingId,ticketId,customerName,customerPhone,activityId,activityName,redeemedQuantity,remainingQuantity,redeemedBy,terminalId,redeemedAt,updatedAt',
};

/**
 * Guaranteed base columns from the initial Supabase schema (used as fallback if optional columns are unmigrated).
 */
export const BASE_SELECT_COLUMNS: Record<string, string> = {
  activities: 'id,name,description,adultPrice,childPrice,image,dailyLimit,safetyInstructions,packages,type',
  food_vendors: 'id,name,type,image,ownerName,stallNumber',
  menu_items: 'id,vendorId,name,description,price,category,isAvailable,image',
  inventory: 'id,vendorId,name,currentStock,minStockLevel,unit',
  bookings:
    'id,customerName,customerEmail,activityId,activityName,date,timeSlot,ticketType,details,quantity,totalAmount,paymentStatus,bookingDate',
  tickets:
    'id,bookingId,customerName,customerEmail,activityId,activityName,date,timeSlot,ticketType,quantity,qrCodeValue,status,scannedAt,scannedBy',
  food_orders: 'id,customerName,customerEmail,items,totalAmount,status,paymentStatus,createdAt',
  payments: 'id,orderId,bookingId,amount,method,status,transactionId,timestamp',
  users: 'id,name,email,role,department',
  notifications: 'id,recipient,title,body,channel,sentAt',
  daily_sales_summary:
    'id,business_date,computer_id,total_tickets,single_kart_tickets,double_kart_tickets,silver_package_tickets,golden_package_tickets,total_gokart_sales,air_rifle_sales,horse_riding_sales,car_simulator_sales,moto_simulation_sales,cash_total,upi_total,card_total,total_sales,last_synced_at',
  combo_packs:
    'id,name,description,price,originalPrice,image,isActive,validityDays,entitlements,updatedAt',
  combo_redemptions:
    'id,comboPackId,comboPackName,bookingId,ticketId,customerName,customerPhone,activityId,activityName,redeemedQuantity,remainingQuantity,redeemedBy,terminalId,redeemedAt,updatedAt',
};

// ── TTL Cache with Explicit Invalidation ─────────────────────────────────────
interface CacheEntry<T> {
  data: T;
  expiresAt: number;
  table?: string;
}

class SupabaseQueryCache {
  private store = new Map<string, CacheEntry<any>>();

  get<T>(key: string): T | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.data as T;
  }

  set<T>(key: string, data: T, ttlMs: number, table?: string): void {
    this.store.set(key, {
      data,
      expiresAt: Date.now() + ttlMs,
      table,
    });
  }

  invalidateTable(table: string): void {
    for (const [key, entry] of this.store.entries()) {
      if (entry.table === table || key.startsWith(`${table}:`)) {
        this.store.delete(key);
      }
    }
  }

  invalidateKey(key: string): void {
    this.store.delete(key);
  }

  clearAll(): void {
    this.store.clear();
  }
}

export const queryCache = new SupabaseQueryCache();

// Default TTLs (in milliseconds)
export const CACHE_TTL = {
  CATALOG: 5 * 60 * 1000,      // 5 minutes for activities, vendors, menu_items, users
  TRANSACTIONAL: 60 * 1000,    // 1 minute for recent bookings, tickets, payments, orders
  SUMMARY: 60 * 1000,          // 1 minute for daily_sales_summary & RPC aggregates
};

/**
 * Returns YYYY-MM-DD for N days ago in local timezone.
 */
export function getDateDaysAgo(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getTodayDate(): string {
  return getDateDaysAgo(0);
}

/**
 * Executes a Supabase select query with explicit column projection,
 * automatic fallback to base columns on PGRST204/42703, and optional TTL caching.
 */
export async function safeSelect<T = any>(
  table: string,
  options?: {
    cacheKey?: string;
    ttlMs?: number;
    limit?: number;
    dateColumn?: string;
    startDate?: string;
    endDate?: string;
    orderBy?: { column: string; ascending?: boolean };
    isEssential?: boolean;
    customColumns?: string;
  }
): Promise<{ data: T[] | null; error: any; fromCache: boolean }> {
  if (!isSupabaseConfigured || !supabase) {
    return { data: null, error: null, fromCache: false };
  }

  const cacheKey = options?.cacheKey;
  if (cacheKey) {
    const cached = queryCache.get<T[]>(cacheKey);
    if (cached !== null) {
      supabaseTelemetry.recordCacheHit();
      return { data: cached, error: null, fromCache: true };
    }
  }

  if (!options?.isEssential && !supabaseTelemetry.shouldAllowBackgroundDownload()) {
    return { data: null, error: null, fromCache: false };
  }

  const dedupKey = cacheKey || `select:${table}:${options?.dateColumn || ''}:${options?.startDate || ''}:${options?.endDate || ''}:${options?.limit || 0}`;
  const existingFlight = inFlightRequests.get(dedupKey);
  if (existingFlight) {
    return existingFlight;
  }

  supabaseTelemetry.recordCacheMiss();

  const flightPromise = (async () => {
    try {
      const runQuery = async (cols: string) => {
        let q = supabase!.from(table).select(cols);
        if (options?.dateColumn && options?.startDate) {
          q = q.gte(options.dateColumn, options.startDate);
        }
        if (options?.dateColumn && options?.endDate) {
          const endVal =
            options.endDate.length === 10 &&
            (options.dateColumn === 'timestamp' || options.dateColumn === 'createdAt')
              ? `${options.endDate}T23:59:59.999Z`
              : options.endDate;
          q = q.lte(options.dateColumn, endVal);
        }
        if (options?.orderBy) {
          q = q.order(options.orderBy.column, { ascending: options.orderBy.ascending ?? false });
        }
        if (options?.limit && options.limit > 0) {
          q = q.limit(options.limit);
        }
        return q;
      };

      const primaryCols = options?.customColumns || TABLE_SELECT_COLUMNS[table] || '*';
      let { data, error } = await runQuery(primaryCols);

      if (error && (error.code === '42703' || error.code === 'PGRST204') && BASE_SELECT_COLUMNS[table]) {
        const fallbackRes = await runQuery(BASE_SELECT_COLUMNS[table]);
        data = fallbackRes.data;
        error = fallbackRes.error;
      }

      if (error) {
        supabaseTelemetry.checkAndHandleQuotaError(error);
        supabaseTelemetry.recordTableError(table, error.message || String(error));
      } else {
        const rows = (data as T[]) || [];
        supabaseTelemetry.recordRead(table, rows.length, estimateJsonBytes(rows));
        if (cacheKey && options?.ttlMs) {
          queryCache.set(cacheKey, rows, options.ttlMs, table);
        }
      }

      return { data: (data as T[]) || null, error, fromCache: false };
    } finally {
      inFlightRequests.delete(dedupKey);
    }
  })();

  inFlightRequests.set(dedupKey, flightPromise);
  return flightPromise;
}

export interface PaginatedQueryOptions {
  page: number;        // 1-indexed
  pageSize: number;
  startDate?: string;  // YYYY-MM-DD
  endDate?: string;    // YYYY-MM-DD
  dateColumn?: string;
  eqFilters?: Record<string, string | number | boolean>;
  searchColumn?: string;
  searchTerm?: string;
  orderBy?: { column: string; ascending?: boolean };
}

export interface PaginatedResult<T> {
  data: T[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  error: any;
}

/**
 * Server-side paginated and date-filtered query for historical reports,
 * ticket history, and transaction ledgers.
 */
export async function fetchPaginatedTable<T = any>(
  table: string,
  opts: PaginatedQueryOptions
): Promise<PaginatedResult<T>> {
  const page = Math.max(1, opts.page || 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize || 25));
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  if (!isSupabaseConfigured || !supabase) {
    return { data: [], totalCount: 0, page, pageSize, totalPages: 0, error: null };
  }

  const cacheKey = `${table}:page:${page}:${pageSize}:${opts.startDate || ''}:${opts.endDate || ''}:${JSON.stringify(opts.eqFilters || {})}:${opts.searchTerm || ''}`;
  const cached = queryCache.get<PaginatedResult<T>>(cacheKey);
  if (cached) return cached;

  const execute = async (cols: string) => {
    let q = supabase!.from(table).select(cols, { count: 'exact' });

    if (opts.dateColumn && opts.startDate) {
      q = q.gte(opts.dateColumn, opts.startDate);
    }
    if (opts.dateColumn && opts.endDate) {
      const endVal =
        opts.endDate.length === 10 &&
        (opts.dateColumn === 'timestamp' || opts.dateColumn === 'createdAt')
          ? `${opts.endDate}T23:59:59.999Z`
          : opts.endDate;
      q = q.lte(opts.dateColumn, endVal);
    }
    if (opts.eqFilters) {
      for (const [col, val] of Object.entries(opts.eqFilters)) {
        if (val !== undefined && val !== '' && val !== 'all') {
          q = q.eq(col, val);
        }
      }
    }
    if (opts.searchColumn && opts.searchTerm && opts.searchTerm.trim()) {
      q = q.ilike(opts.searchColumn, `%${opts.searchTerm.trim()}%`);
    }
    if (opts.orderBy) {
      q = q.order(opts.orderBy.column, { ascending: opts.orderBy.ascending ?? false });
    }
    return q.range(from, to);
  };

  const primaryCols = TABLE_SELECT_COLUMNS[table] || '*';
  let { data, count, error } = await execute(primaryCols);

  if (error && (error.code === '42703' || error.code === 'PGRST204') && BASE_SELECT_COLUMNS[table]) {
    const fallback = await execute(BASE_SELECT_COLUMNS[table]);
    data = fallback.data;
    count = fallback.count;
    error = fallback.error;
  }

  const totalCount = count || 0;
  const result: PaginatedResult<T> = {
    data: (data as T[]) || [],
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
    error,
  };

  if (!error) {
    queryCache.set(cacheKey, result, CACHE_TTL.TRANSACTIONAL, table);
  }

  return result;
}

export interface DashboardStatsRPC {
  total_bookings: number;
  total_tickets: number;
  paid_revenue: number;
  cash_revenue: number;
  upi_revenue: number;
  card_revenue: number;
  refunded_amount: number;
}

/**
 * Calls Postgres RPC `get_dashboard_stats` for server-side aggregation
 * with 60s caching. Returns null if RPC is not deployed yet (caller falls back gracefully).
 */
export async function fetchDashboardStatsRPC(
  startDate: string,
  endDate: string
): Promise<DashboardStatsRPC | null> {
  if (!isSupabaseConfigured || !supabase) return null;

  const cacheKey = `rpc:dashboard_stats:${startDate}:${endDate}`;
  const cached = queryCache.get<DashboardStatsRPC>(cacheKey);
  if (cached) {
    supabaseTelemetry.recordCacheHit();
    return cached;
  }

  const existingFlight = inFlightRequests.get(cacheKey);
  if (existingFlight) return existingFlight;

  supabaseTelemetry.recordCacheMiss();

  const flight = (async () => {
    try {
      const { data, error } = await supabase!.rpc('get_dashboard_stats', {
        p_start_date: startDate,
        p_end_date: endDate,
      });
      if (error || !data) {
        if (error) supabaseTelemetry.checkAndHandleQuotaError(error);
        return null;
      }
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) return null;
      supabaseTelemetry.recordRpc('get_dashboard_stats', estimateJsonBytes(row));
      queryCache.set(cacheKey, row as DashboardStatsRPC, CACHE_TTL.SUMMARY, 'payments');
      return row as DashboardStatsRPC;
    } catch {
      return null;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  })();

  inFlightRequests.set(cacheKey, flight);
  return flight;
}

export interface IncrementalFetchResult<T> {
  data: T[];
  nextCheckpoint: string;
  hasMore: boolean;
  error: any;
}

/**
 * Fetches only records created/updated since `sinceTimestamp` using deterministic
 * `(updatedAt, id)` ordering and pagination. Falls back gracefully if `updatedAt`
 * column is missing in an unmigrated table.
 */
export async function fetchIncrementalTable<T = any>(
  table: string,
  sinceCheckpoint: string,
  options?: {
    pageSize?: number;
    maxPages?: number;
    isEssential?: boolean;
    timestampColumn?: string;
  }
): Promise<IncrementalFetchResult<T>> {
  if (!isSupabaseConfigured || !supabase) {
    return { data: [], nextCheckpoint: sinceCheckpoint, hasMore: false, error: null };
  }

  if (!options?.isEssential && !supabaseTelemetry.shouldAllowBackgroundDownload()) {
    return { data: [], nextCheckpoint: sinceCheckpoint, hasMore: false, error: null };
  }

  const pageSize = Math.min(200, Math.max(25, options?.pageSize || 100));
  const maxPages = options?.maxPages || 5;
  const tsCol = options?.timestampColumn || 'updatedAt';
  const dedupKey = `inc:${table}:${sinceCheckpoint}:${tsCol}`;

  const existing = inFlightRequests.get(dedupKey);
  if (existing) return existing;

  const flight = (async (): Promise<IncrementalFetchResult<T>> => {
    try {
      const cols = TABLE_SELECT_COLUMNS[table] || '*';
      const allRows: T[] = [];
      let page = 0;
      let hasMore = false;
      let lastError: any = null;

      while (page < maxPages) {
        const from = page * pageSize;
        const to = from + pageSize - 1;

        let q = supabase!
          .from(table)
          .select(cols)
          .order(tsCol, { ascending: true })
          .order('id', { ascending: true })
          .range(from, to);

        if (sinceCheckpoint) {
          q = q.gte(tsCol, sinceCheckpoint);
        }

        const { data, error } = await q;
        if (error) {
          lastError = error;
          supabaseTelemetry.checkAndHandleQuotaError(error);
          if (error.code !== '42703' && error.code !== 'PGRST204' && error.code !== 'PGRST205') {
            supabaseTelemetry.recordTableError(table, error.message || String(error));
          }
          break;
        }

        const rows = (data as T[]) || [];
        allRows.push(...rows);
        supabaseTelemetry.recordRead(table, rows.length, estimateJsonBytes(rows));

        if (rows.length < pageSize) {
          hasMore = false;
          break;
        }
        hasMore = true;
        page++;
      }

      let nextCheckpoint = sinceCheckpoint;
      for (const r of allRows as any[]) {
        const val = r?.[tsCol];
        if (val && (!nextCheckpoint || String(val) > nextCheckpoint)) {
          nextCheckpoint = String(val);
        }
      }

      return { data: allRows, nextCheckpoint, hasMore, error: lastError };
    } finally {
      inFlightRequests.delete(dedupKey);
    }
  })();

  inFlightRequests.set(dedupKey, flight);
  return flight;
}
