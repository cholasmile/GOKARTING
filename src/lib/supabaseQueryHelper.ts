import { supabase, isSupabaseConfigured } from './supabase';

const IS_DEV = typeof import.meta !== 'undefined' && Boolean((import.meta as any).env?.DEV);

export const devLog = (...args: any[]) => {
  if (IS_DEV) {
    console.log(...args);
  }
};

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
  }
): Promise<{ data: T[] | null; error: any; fromCache: boolean }> {
  if (!isSupabaseConfigured || !supabase) {
    return { data: null, error: null, fromCache: false };
  }

  const cacheKey = options?.cacheKey;
  if (cacheKey) {
    const cached = queryCache.get<T[]>(cacheKey);
    if (cached !== null) {
      return { data: cached, error: null, fromCache: true };
    }
  }

  const runQuery = async (cols: string) => {
    let q = supabase!.from(table).select(cols);
    if (options?.dateColumn && options?.startDate) {
      q = q.gte(options.dateColumn, options.startDate);
    }
    if (options?.dateColumn && options?.endDate) {
      // If endDate is YYYY-MM-DD and column is ISO timestamp, include the entire end day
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

  const primaryCols = TABLE_SELECT_COLUMNS[table] || '*';
  let { data, error } = await runQuery(primaryCols);

  // Fallback to guaranteed base columns if an optional migrated column is absent
  if (error && (error.code === '42703' || error.code === 'PGRST204') && BASE_SELECT_COLUMNS[table]) {
    const fallbackRes = await runQuery(BASE_SELECT_COLUMNS[table]);
    data = fallbackRes.data;
    error = fallbackRes.error;
  }

  if (!error && data && cacheKey && options?.ttlMs) {
    queryCache.set(cacheKey, data, options.ttlMs, table);
  }

  return { data: (data as T[]) || null, error, fromCache: false };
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
  if (cached) return cached;

  try {
    const { data, error } = await supabase.rpc('get_dashboard_stats', {
      p_start_date: startDate,
      p_end_date: endDate,
    });
    if (error || !data) return null;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    queryCache.set(cacheKey, row as DashboardStatsRPC, CACHE_TTL.SUMMARY, 'payments');
    return row as DashboardStatsRPC;
  } catch {
    return null;
  }
}
