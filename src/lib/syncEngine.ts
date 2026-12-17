import { db, SyncQueueItem } from '../db/db';
import { supabase, isSupabaseConfigured } from './supabase';
import { salesSummaryEngine } from './salesSummaryEngine';
import { devLog, queryCache } from './supabaseQueryHelper';
import { supabaseTelemetry, estimateJsonBytes } from './supabaseTelemetry';

const MAX_SYNC_RETRIES = 5;
const FOCUS_SYNC_COOLDOWN_MS = 30_000;
const AUTO_RETRY_INTERVAL_MS = 60_000;

export type SyncStatus = 'idle' | 'syncing' | 'error';

export interface RealtimeChangeEvent {
  table: string;
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  record: any;
}

export const TABLE_MAP_TO_DEXIE: Record<string, string> = {
  'food_vendors': 'vendors',
  'vendors': 'vendors',
  'menu_items': 'menuItems',
  'menuItems': 'menuItems',
  'food_orders': 'orders',
  'orders': 'orders',
  'lap_records': 'lapRecords',
  'lapRecords': 'lapRecords',
  'activities': 'activities',
  'bookings': 'bookings',
  'tickets': 'tickets',
  'notifications': 'notifications',
  'payments': 'payments',
  'users': 'users',
  'karts': 'karts',
  'sessions': 'sessions',
  'waivers': 'waivers',
  'inventory': 'inventory',
  'staffAttendance': 'staffAttendance',
  'staff_attendance': 'staffAttendance',
  'staffSalaryPayments': 'staffSalaryPayments',
  'salary_payments': 'staffSalaryPayments',
  'shifts': 'shifts',
  'leaveRequests': 'leaveRequests',
  'leave_requests': 'leaveRequests',
  'foodStreetPurchases': 'foodStreetPurchases',
  'food_purchases': 'foodStreetPurchases',
  'stockMovements': 'stockMovements',
  'stock_movements': 'stockMovements',
  'menuItemRecipes': 'menuItemRecipes',
  'menu_recipes': 'menuItemRecipes',
  'suppliers': 'suppliers',
  'purchaseItems': 'purchaseItems',
  'purchase_items': 'purchaseItems',
  'dayExpenses': 'dayExpenses',
  'day_expenses': 'dayExpenses',
  'financeAuditLogs': 'financeAuditLogs',
  'finance_audit': 'financeAuditLogs',
  'comboPacks': 'comboPacks',
  'combo_packs': 'comboPacks',
  'comboRedemptions': 'comboRedemptions',
  'combo_redemptions': 'comboRedemptions'
};

// Verified base schema columns physically existing in the Supabase database
export const BASE_SUPABASE_COLUMNS: Record<string, string[]> = {
  'activities': ['id', 'name', 'description', 'adultPrice', 'childPrice', 'image', 'dailyLimit', 'safetyInstructions', 'packages', 'type'],
  'bookings': ['id', 'customerName', 'customerEmail', 'activityId', 'activityName', 'date', 'timeSlot', 'ticketType', 'details', 'quantity', 'totalAmount', 'paymentStatus', 'bookingDate'],
  'tickets': ['id', 'bookingId', 'customerName', 'customerEmail', 'activityId', 'activityName', 'date', 'timeSlot', 'ticketType', 'quantity', 'qrCodeValue', 'status', 'scannedAt', 'scannedBy'],
  'payments': ['id', 'orderId', 'bookingId', 'amount', 'method', 'status', 'transactionId', 'timestamp'],
  'food_orders': ['id', 'customerName', 'customerEmail', 'items', 'totalAmount', 'status', 'paymentStatus', 'createdAt'],
  'users': ['id', 'name', 'email', 'role', 'department'],
  'food_vendors': ['id', 'name', 'type', 'image', 'ownerName', 'stallNumber'],
  'menu_items': ['id', 'vendorId', 'name', 'description', 'price', 'category', 'isAvailable', 'image'],
  'inventory': ['id', 'vendorId', 'name', 'currentStock', 'minStockLevel', 'unit'],
  'notifications': ['id', 'recipient', 'title', 'body', 'channel', 'sentAt']
};

export const TABLE_MAP_TO_SUPABASE: Record<string, string> = {
  'vendors': 'food_vendors',
  'food_vendors': 'food_vendors',
  'menuItems': 'menu_items',
  'menu_items': 'menu_items',
  'orders': 'food_orders',
  'food_orders': 'food_orders',
  'lapRecords': 'lap_records',
  'lap_records': 'lap_records',
  'activities': 'activities',
  'bookings': 'bookings',
  'tickets': 'tickets',
  'notifications': 'notifications',
  'payments': 'payments',
  'users': 'users',
  'karts': 'karts',
  'sessions': 'sessions',
  'waivers': 'waivers',
  'inventory': 'inventory',
  'comboPacks': 'combo_packs',
  'combo_packs': 'combo_packs',
  'comboRedemptions': 'combo_redemptions',
  'combo_redemptions': 'combo_redemptions'
  // NOTE: staffAttendance, shifts, leaveRequests, suppliers, purchaseItems,
  // dayExpenses, financeAuditLogs, foodStreetPurchases, stockMovements, menuItemRecipes
  // do NOT have Supabase tables in the current schema. Operations for these tables
  // are stored locally (Dexie + localStorage) and via the Express backend only.
  // Supabase upsert is gracefully skipped for these tables (no entry = skip).
};

export const SUPABASE_COLUMNS: Record<string, string[]> = {
  'bookings': [
    'id', 'customerName', 'customerEmail', 'customerPhone',
    'activityId', 'activityName', 'date', 'timeSlot', 'ticketType', 'details',
    'quantity', 'totalAmount', 'paymentStatus', 'bookingDate',
    'discountType', 'discountPercentage', 'discountAmount', 'originalAmount',
    'status', 'packageId', 'packageName', 'unitPrice',
    'cancellationReason', 'refundAmount', 'refundMethod', 'refundedAt', 'refundedBy',
    'organizationId', 'updatedAt'
  ],
  'tickets': [
    'id', 'bookingId', 'customerName', 'customerEmail', 'customerPhone',
    'activityId', 'activityName', 'date', 'timeSlot', 'ticketType',
    'quantity', 'qrCodeValue', 'status', 'scannedAt', 'scannedBy',
    'packageId', 'packageName', 'unitPrice',
    'cancellationReason', 'refundAmount', 'refundedAt', 'refundedBy',
    'organizationId', 'updatedAt'
  ],
  'payments': [
    'id', 'orderId', 'bookingId', 'amount', 'method', 'status', 'transactionId', 'timestamp',
    'invoice_id', 'customer_id', 'currency', 'payment_method', 'payment_status',
    'gateway', 'gateway_order_id', 'gateway_payment_id', 'gateway_reference_id',
    'pos_transaction_id', 'terminal_id',
    'created_at', 'updated_at', 'paid_at', 'failure_reason', 'refund_status',
    'ticketId', 'customerName', 'customerPhone', 'activityName', 'counterId', 'staffId',
    'referenceNumber', 'amountReceived', 'changeGiven', 'confirmedAt',
    'razorpayOrderId', 'razorpayPaymentId',
    'organizationId', 'updatedAt'
  ],
  'food_orders': [
    'id', 'customerName', 'customerEmail', 'customerPhone',
    'items', 'totalAmount', 'subtotal', 'taxRate', 'taxAmount', 'cgstAmount', 'sgstAmount',
    'status', 'paymentStatus', 'paymentMethod', 'invoiceNumber', 'tokenNumber',
    'createdAt', 'updatedAt'
  ],
  'users': [
    'id', 'name', 'email', 'role', 'department',
    'phone', 'password', 'vendorId', 'employmentStatus',
    'employeeId', 'joiningDate', 'designation', 'salary',
    'organizationId', 'updatedAt'
  ],
  'activities': [
    'id', 'name', 'description', 'adultPrice', 'childPrice', 'image', 'dailyLimit',
    'safetyInstructions', 'packages', 'type',
    'videoUrl', 'shortDescription', 'detailedDescription',
    'photos', 'coverPhotoId', 'duration', 'ageRequirement', 'rules',
    'isActive', 'displayOrder', 'offers',
    'organizationId', 'updatedAt'
  ],
  'food_vendors': [
    'id', 'name', 'type', 'image', 'ownerName', 'stallNumber',
    'organizationId', 'updatedAt'
  ],
  'menu_items': [
    'id', 'vendorId', 'name', 'description', 'price', 'category', 'isAvailable', 'image',
    'currentStock', 'stockQuantity', 'unit',
    'purchasePrice', 'supplierName', 'purchaseDate', 'purchaseQuantity',
    'openingStock', 'wastageQuantity', 'stockAdjustment',
    'quantitySold', 'salesAmount',
    'organizationId', 'updatedAt'
  ],
  'inventory': [
    'id', 'vendorId', 'name', 'currentStock', 'minStockLevel', 'unit',
    'category', 'openingStock', 'totalPurchased', 'totalConsumed', 'totalSold', 'totalWasted',
    'lastPurchaseDate', 'lastPurchasePrice', 'supplier', 'costPrice',
    'organizationId', 'updatedAt'
  ],
  'notifications': [
    'id', 'recipient', 'title', 'body', 'channel', 'sentAt', 'read'
  ],
  'karts': [
    'id', 'kartNumber', 'name', 'status', 'batteryLevel', 'fuelLevel',
    'assignedDriver', 'assignedSessionId', 'currentDriverId',
    'lastMaintenance', 'totalLaps', 'isAvailable', 'updatedAt'
  ],
  'sessions': [
    'id', 'sessionName', 'startTime', 'endTime', 'status',
    'maxDrivers', 'driverIds', 'kartAssignments', 'activityId', 'raceType', 'updatedAt'
  ],
  'waivers': [
    'id', 'customerName', 'customerEmail', 'customerPhone',
    'ticketId', 'activityId', 'signedAt', 'guardianName',
    'waiverVersion', 'agreedToTerms', 'signatureData', 'updatedAt'
  ],
  'lap_records': [
    'id', 'sessionId', 'driverId', 'driverName', 'kartId', 'kartNumber',
    'lapNumber', 'lapTime', 'sector1Time', 'sector2Time', 'sector3Time',
    'timestamp', 'isFastestLap', 'updatedAt'
  ],
  'combo_packs': [
    'id', 'name', 'description', 'price', 'originalPrice', 'image',
    'isActive', 'validityDays', 'entitlements', 'updatedAt'
  ],
  'combo_redemptions': [
    'id', 'comboPackId', 'comboPackName', 'bookingId', 'ticketId',
    'customerName', 'customerPhone', 'activityId', 'activityName',
    'redeemedQuantity', 'remainingQuantity', 'redeemedBy', 'terminalId',
    'redeemedAt', 'updatedAt'
  ]
};

// Dependency order: push parent tables before dependent foreign-key children
const TABLE_DEPENDENCY_ORDER: string[] = [
  'users',
  'food_vendors',
  'vendors',
  'activities',
  'combo_packs',
  'comboPacks',
  'menu_items',
  'menuItems',
  'inventory',
  'bookings',
  'tickets',
  'combo_redemptions',
  'comboRedemptions',
  'food_orders',
  'orders',
  'payments',
  'notifications',
  'karts',
  'sessions',
  'waivers',
  'lap_records',
  'lapRecords'
];

class SyncEngine {
  private isSyncing = false;
  private isRealtimeActive = false;
  private eventSource: EventSource | null = null;
  private realTimeChannel: any = null;
  private broadcastChannel: BroadcastChannel | null = null;
  private syncListeners: ((status: SyncStatus, pendingCount: number, isRealtime: boolean, lastSyncTime?: string) => void)[] = [];
  private changeListeners: ((event: RealtimeChangeEvent) => void)[] = [];
  private syncCompletedListeners: ((syncedCount: number) => void)[] = [];
  private lastSyncTime: string = '';
  private autoRetryTimer: any = null;
  private lastFocusSyncAt: number = 0;
  private sseReconnectAttempts: number = 0;
  private sseReconnectTimer: any = null;
  private nextRetryAtMap = new Map<number, number>();
  private boundHandlers: {
    online?: () => void;
    offline?: () => void;
    focus?: () => void;
    visibility?: () => void;
  } = {};

  constructor() {
    // Load last sync time from localStorage if available
    if (typeof window !== 'undefined') {
      try {
        this.lastSyncTime = localStorage.getItem('deuce_last_sync_time') || '';
      } catch (e) {}

      // 1. Online reconnection event
      this.boundHandlers.online = () => {
        devLog('[SyncEngine] Network reconnected – triggering immediate sync and subscribing to realtime');
        this.sseReconnectAttempts = 0;
        this.triggerSync();
        this.setupRealtimeSubscription(false);
      };
      window.addEventListener('online', this.boundHandlers.online);

      // 2. Offline event
      this.boundHandlers.offline = () => {
        devLog('[SyncEngine] Network went offline – operating in offline-first mode');
        this.isRealtimeActive = false;
        if (this.eventSource) {
          try { this.eventSource.close(); } catch (e) {}
          this.eventSource = null;
        }
        this.broadcastStatus('idle');
      };
      window.addEventListener('offline', this.boundHandlers.offline);

      // 3. Tab focus / activation sync (debounced with 30s cooldown, never tears down active Supabase channel)
      const handleTabActive = () => {
        if (typeof navigator === 'undefined' || !navigator.onLine) return;
        const now = Date.now();
        if (now - this.lastFocusSyncAt < FOCUS_SYNC_COOLDOWN_MS) return;
        this.lastFocusSyncAt = now;
        this.triggerSync();
        if (isSupabaseConfigured && supabase && !this.realTimeChannel) {
          this.setupSupabaseRealtimeSubscription(false);
        }
      };

      this.boundHandlers.focus = handleTabActive;
      window.addEventListener('focus', this.boundHandlers.focus);

      // 4. Document visibility change
      this.boundHandlers.visibility = () => {
        if (document.visibilityState === 'visible') {
          handleTabActive();
        }
      };
      document.addEventListener('visibilitychange', this.boundHandlers.visibility);

      // 5. Cross-tab broadcast channel for immediate multi-tab sync on same machine
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          this.broadcastChannel = new BroadcastChannel('deuce_realtime_sync');
          this.broadcastChannel.onmessage = (event) => {
            if (event.data && event.data.table && event.data.record) {
              this.notifyChangeListeners(event.data);
            }
          };
        }
      } catch (e) {
        console.warn('[SyncEngine] BroadcastChannel not supported in this environment');
      }

      // 6. Periodic background retry check (every 60s) with max retry cap & exponential backoff
      this.autoRetryTimer = setInterval(() => {
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          this.checkAndAutoRetry();
        }
      }, AUTO_RETRY_INTERVAL_MS);
    }

    // Initialize realtime connections on startup
    if (typeof window !== 'undefined' && navigator.onLine) {
      this.setupRealtimeSubscription(false);
      // Initial startup sync
      setTimeout(() => {
        this.triggerSync();
      }, 500);
    }
  }

  public isRealtimeConnected(): boolean {
    return this.isRealtimeActive;
  }

  public getActiveRealtimeCount(): number {
    return this.isRealtimeActive && this.realTimeChannel ? 1 : 0;
  }

  // ── Per-table Incremental Sync Checkpoints ────────────────────────────────
  private static CHECKPOINT_KEY = 'deuce_sync_checkpoints_v1';

  public getAllCheckpoints(): Record<string, string> {
    if (typeof window === 'undefined') return {};
    try {
      const raw = localStorage.getItem(SyncEngine.CHECKPOINT_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  public getCheckpoint(table: string): string {
    return this.getAllCheckpoints()[table] || '';
  }

  public setCheckpoint(table: string, checkpoint: string): void {
    if (typeof window === 'undefined' || !checkpoint) return;
    try {
      const all = this.getAllCheckpoints();
      all[table] = checkpoint;
      localStorage.setItem(SyncEngine.CHECKPOINT_KEY, JSON.stringify(all));
      supabaseTelemetry.recordTableCheckpoint(table, checkpoint);
    } catch {}
  }

  public resetCheckpoints(): void {
    if (typeof window === 'undefined') return;
    try {
      localStorage.removeItem(SyncEngine.CHECKPOINT_KEY);
      supabaseTelemetry.addHistory('sync', undefined, 'All table sync checkpoints reset (next pull will bootstrap)');
    } catch {}
  }

  public destroy(): void {
    if (this.autoRetryTimer) {
      clearInterval(this.autoRetryTimer);
      this.autoRetryTimer = null;
    }
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (this.eventSource) {
      try { this.eventSource.close(); } catch {}
      this.eventSource = null;
    }
    if (this.realTimeChannel && supabase) {
      try { supabase.removeChannel(this.realTimeChannel); } catch {}
      this.realTimeChannel = null;
    }
    if (this.broadcastChannel) {
      try { this.broadcastChannel.close(); } catch {}
      this.broadcastChannel = null;
    }
    if (typeof window !== 'undefined') {
      if (this.boundHandlers.online) window.removeEventListener('online', this.boundHandlers.online);
      if (this.boundHandlers.offline) window.removeEventListener('offline', this.boundHandlers.offline);
      if (this.boundHandlers.focus) window.removeEventListener('focus', this.boundHandlers.focus);
      if (this.boundHandlers.visibility) document.removeEventListener('visibilitychange', this.boundHandlers.visibility);
    }
  }

  public getLastSyncTime(): string {
    return this.lastSyncTime;
  }

  public subscribe(listener: (status: SyncStatus, pendingCount: number, isRealtime: boolean, lastSyncTime?: string) => void) {
    this.syncListeners.push(listener);
    this.broadcastStatus('idle');
    return () => {
      this.syncListeners = this.syncListeners.filter(l => l !== listener);
    };
  }

  public subscribeToChanges(listener: (event: RealtimeChangeEvent) => void) {
    this.changeListeners.push(listener);
    return () => {
      this.changeListeners = this.changeListeners.filter(l => l !== listener);
    };
  }

  public onSyncCompleted(listener: (syncedCount: number) => void) {
    this.syncCompletedListeners.push(listener);
    return () => {
      this.syncCompletedListeners = this.syncCompletedListeners.filter(l => l !== listener);
    };
  }

  private notifySyncCompleted(syncedCount: number) {
    this.syncCompletedListeners.forEach(listener => {
      try {
        listener(syncedCount);
      } catch (e) {
        console.error('[SyncEngine] SyncCompleted listener error:', e);
      }
    });
  }

  private async broadcastStatus(status: SyncStatus) {
    let pendingCount = 0;
    try {
      pendingCount = await db.syncQueue
        .where('status')
        .anyOf(['pending', 'syncing', 'failed'])
        .count();
    } catch (e) {
      console.warn('[SyncEngine] Error counting pending sync items:', e);
    }
    this.syncListeners.forEach(listener => listener(status, pendingCount, this.isRealtimeActive, this.lastSyncTime));
  }

  public setupRealtimeSubscription(forceReconnect = false) {
    this.setupBackendSSESubscription(forceReconnect);
    // Supabase Realtime is intentionally disabled: Supabase is used strictly for
    // summarized sales reporting via abstractSalesEngine.ts, never operational tables.
  }

  private setupBackendSSESubscription(forceReconnect = false) {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;

    if (this.eventSource) {
      if (!forceReconnect) return;
      try { this.eventSource.close(); } catch (e) {}
      this.eventSource = null;
    }

    try {
      devLog('[SyncEngine] Connecting to Central Backend SSE Stream (/api/sync/events)...');
      this.eventSource = new EventSource('/api/sync/events');

      this.eventSource.onopen = () => {
        devLog('[SyncEngine SSE]: CONNECTED & ACTIVE');
        this.sseReconnectAttempts = 0;
        this.isRealtimeActive = true;
        this.broadcastStatus('idle');
      };

      this.eventSource.onmessage = (e) => {
        if (!e.data) return;
        try {
          const parsed = JSON.parse(e.data);
          if (parsed && parsed.table && parsed.record) {
            devLog('[SyncEngine SSE Event Received]:', parsed.eventType, parsed.table);
            this.handleIncomingRealtimePayload(parsed);
          }
        } catch (err) {
          // ignore non-json messages like heartbeats
        }
      };

      this.eventSource.onerror = () => {
        this.isRealtimeActive = false;
        this.broadcastStatus('idle');
        try {
          if (this.eventSource) this.eventSource.close();
        } catch (e) {}
        this.eventSource = null;

        // Cap SSE reconnect attempts with exponential backoff (prevents infinite reconnect loops on serverless/Vercel)
        if (this.sseReconnectAttempts >= 3) return;
        this.sseReconnectAttempts++;
        const delayMs = Math.min(5000 * Math.pow(2, this.sseReconnectAttempts - 1), 60000);
        if (this.sseReconnectTimer) clearTimeout(this.sseReconnectTimer);
        this.sseReconnectTimer = setTimeout(() => {
          if (typeof navigator !== 'undefined' && navigator.onLine) {
            this.setupBackendSSESubscription(true);
          }
        }, delayMs);
      };
    } catch (err) {
      console.warn('[SyncEngine] Backend SSE stream setup error:', err);
    }
  }

  private setupSupabaseRealtimeSubscription(forceReconnect = false) {
    if (!isSupabaseConfigured || !supabase) return;
    if (supabaseTelemetry.shouldAllowEssentialOnly() && supabaseTelemetry.getConfig().nonEssentialPaused) {
      return;
    }

    if (this.realTimeChannel) {
      if (!forceReconnect) return;
      try {
        supabase.removeChannel(this.realTimeChannel);
      } catch (e) {}
      this.realTimeChannel = null;
    }

    try {
      devLog('[SyncEngine] Subscribing to Supabase Realtime Data Channels (priority tables)...');
      // Use a single deterministic channel name to prevent duplicate subscriptions
      const channel = supabase.channel('deuce-public-realtime');

      // Priority operational tables requiring immediate multi-terminal updates.
      // Static/low-frequency/historical tables (payments, food_orders, notifications,
      // users, food_vendors, menu_items, inventory) use incremental/on-demand sync to cut egress & logs.
      const tablesToWatch = [
        'online_bookings',
        'slot_capacities',
        'bookings',
        'tickets',
        'activities',
        'combo_packs',
        'combo_redemptions'
      ];

      for (const t of tablesToWatch) {
        channel.on(
          'postgres_changes',
          { event: '*', schema: 'public', table: t },
          (payload: any) => {
            devLog('[SyncEngine Realtime Event Received: ' + t + ']:', payload.eventType);
            this.handleIncomingRealtimePayload(payload);
          }
        );
      }

      this.realTimeChannel = channel.subscribe((status: string) => {
        if (status === 'SUBSCRIBED') {
          devLog('[SyncEngine Realtime Stream]: CONNECTED & ACTIVE');
          this.isRealtimeActive = true;
          supabaseTelemetry.addHistory('realtime', undefined, `Subscribed to ${tablesToWatch.length} priority realtime tables`);
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') {
          this.isRealtimeActive = false;
        }
        this.broadcastStatus('idle');
      });
    } catch (err) {
      supabaseTelemetry.logErrorRateLimited('realtime:connect', String(err));
    }
  }

  private notifyChangeListeners(changeEvent: RealtimeChangeEvent) {
    this.changeListeners.forEach(listener => {
      try {
        listener(changeEvent);
      } catch (e) {
        console.error('[SyncEngine] Change listener execution error:', e);
      }
    });
  }

  private async handleIncomingRealtimePayload(payload: any) {
    const { table, eventType, new: newRecord, old: oldRecord } = payload;
    const record = (newRecord && Object.keys(newRecord).length > 0 ? newRecord : oldRecord) || payload.record;

    if (!table || !record) return;

    // Invalidate query cache for this table so subsequent reads reflect the latest state
    const supabaseTable = TABLE_MAP_TO_SUPABASE[table] || table;
    queryCache.invalidateTable(supabaseTable);

    // 1. Write immediately into local Dexie IndexedDB
    const dexieTableName = TABLE_MAP_TO_DEXIE[table] || table;
    try {
      const dexieTable = (db as any)[dexieTableName];
      if (dexieTable) {
        if (eventType === 'DELETE') {
          if (record.id) await dexieTable.delete(record.id);
        } else {
          await dexieTable.put(record);
        }
      }
    } catch (err) {
      console.warn(`[SyncEngine] Dexie sync write error for ${table}:`, err);
    }

    // 2. Broadcast change event to AppContext / UI listeners
    const changeEvent: RealtimeChangeEvent = {
      table,
      eventType: eventType as any,
      record
    };

    this.notifyChangeListeners(changeEvent);
  }

  /**
   * Queues an operation to be synced. Always writes locally first.
   * Prevents duplicate entries for the same entity by updating existing pending items.
   */
  public async queueOperation(table: string, action: 'insert' | 'update' | 'delete', payload: any) {
    if (!payload) return;

    // Invalidate cached queries for this table on local mutation
    queryCache.invalidateTable(TABLE_MAP_TO_SUPABASE[table] || table);

    // Ensure updatedAt timestamp is always present
    const now = new Date().toISOString();
    if (!payload.updatedAt && typeof payload === 'object') {
      payload.updatedAt = now;
    }

    // 1. Write to local Dexie immediately (offline-first local database)
    const dexieTableName = TABLE_MAP_TO_DEXIE[table] || table;
    try {
      const dexieTable = (db as any)[dexieTableName];
      if (dexieTable && payload.id) {
        if (action === 'delete') {
          await dexieTable.delete(payload.id);
        } else {
          await dexieTable.put(payload);
        }
      }
    } catch (err) {
      console.warn(`[SyncEngine] Local Dexie write error:`, err);
    }

    // 2. De-duplicate in syncQueue: Check if a pending or failed item for the same record exists
    try {
      if (payload.id) {
        const existingItems = await db.syncQueue
          .where('table')
          .equals(table)
          .toArray();

        const match = existingItems.find(item => item.payload?.id === payload.id);
        if (match && match.id) {
          // If already queued, update action and payload with the latest version
          await db.syncQueue.update(match.id, {
            action: action === 'delete' ? 'delete' : match.action === 'insert' ? 'insert' : 'update',
            payload,
            status: 'pending',
            updatedAt: now
          });
        } else {
          // Add new queue item
          await db.syncQueue.add({
            table,
            action,
            payload,
            status: 'pending',
            retryCount: 0,
            createdAt: now,
            updatedAt: now
          });
        }
      } else {
        await db.syncQueue.add({
          table,
          action,
          payload,
          status: 'pending',
          retryCount: 0,
          createdAt: now,
          updatedAt: now
        });
      }
    } catch (queueErr) {
      console.error('[SyncEngine] Error enqueueing operation:', queueErr);
    }

    // Trigger atomic daily sales summary calculation when operational sales records are written locally
    if (['tickets', 'bookings', 'payments', 'orders', 'food_orders'].includes(table)) {
      try {
        salesSummaryEngine.triggerSummaryUpdate(payload.date || payload.timestamp || payload.bookingDate);
      } catch (sumErr) {
        console.warn('[SyncEngine] Error triggering summary calculation:', sumErr);
      }
    }

    // 3. Broadcast to other tabs on same machine
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage({
          table,
          eventType: action === 'insert' ? 'INSERT' : action === 'update' ? 'UPDATE' : 'DELETE',
          record: payload
        });
      } catch (e) {}
    }

    // 4. Attempt sync immediately if online
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      this.triggerSync();
    } else {
      this.broadcastStatus('idle');
    }
  }

  public async getQueueStats(): Promise<{ pending: number; failed: number; total: number }> {
    try {
      const items = await db.syncQueue.where('status').anyOf(['pending', 'failed']).toArray();
      const pending = items.filter(i => i.status === 'pending').length;
      const failed = items.filter(i => i.status === 'failed').length;
      return { pending, failed, total: items.length };
    } catch {
      return { pending: 0, failed: 0, total: 0 };
    }
  }

  private async checkAndAutoRetry() {
    if (this.isSyncing) return;
    try {
      const now = Date.now();
      const candidates = await db.syncQueue
        .where('status')
        .anyOf(['pending', 'failed'])
        .toArray();
      const eligible = candidates.filter(item => {
        if ((item.retryCount || 0) >= MAX_SYNC_RETRIES) return false;
        if (item.id && this.nextRetryAtMap.has(item.id)) {
          return now >= (this.nextRetryAtMap.get(item.id) || 0);
        }
        return true;
      });
      if (eligible.length > 0) {
        devLog(`[SyncEngine] Auto-retry triggered for ${eligible.length} eligible items`);
        this.triggerSync(false);
      }
    } catch (e) {}
  }

  /**
   * Main synchronization routine. Flushes all pending and failed operations to server/cloud.
   * @param includeExhausted When true (manual sync), retries items that hit MAX_SYNC_RETRIES.
   */
  public async triggerSync(includeExhausted = false): Promise<{ success: boolean; syncedCount: number }> {
    if (this.isSyncing) {
      devLog('[SyncEngine] Sync already in progress, skipping duplicate trigger.');
      return { success: false, syncedCount: 0 };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      devLog('[SyncEngine] Device is offline. Sync skipped until connection returns.');
      await this.broadcastStatus('idle');
      return { success: false, syncedCount: 0 };
    }

    this.isSyncing = true;
    await this.broadcastStatus('syncing');

    let totalSynced = 0;

    try {
      const now = Date.now();
      // Find all items that need to be synced, excluding permanently failed items unless manually retried
      const allQueued = await db.syncQueue
        .where('status')
        .anyOf(['pending', 'failed', 'syncing'])
        .toArray();

      const pendingItems = allQueued.filter(item => {
        if (includeExhausted) return true;
        if ((item.retryCount || 0) >= MAX_SYNC_RETRIES) return false;
        if (item.status === 'failed' && item.id && this.nextRetryAtMap.has(item.id)) {
          return now >= (this.nextRetryAtMap.get(item.id) || 0);
        }
        return true;
      });

      if (pendingItems.length === 0) {
        await this.broadcastStatus('idle');
        this.isSyncing = false;
        return { success: true, syncedCount: 0 };
      }

      devLog(`[SyncEngine] Starting synchronization of ${pendingItems.length} records...`);

      // Mark items as 'syncing'
      for (const item of pendingItems) {
        if (item.id) {
          await db.syncQueue.update(item.id, { status: 'syncing', lockedAt: new Date().toISOString() });
        }
      }

      // Sort items by dependency order (parent entities first)
      const sortedItems = [...pendingItems].sort((a, b) => {
        const orderA = TABLE_DEPENDENCY_ORDER.indexOf(a.table);
        const orderB = TABLE_DEPENDENCY_ORDER.indexOf(b.table);
        const rankA = orderA === -1 ? 999 : orderA;
        const rankB = orderB === -1 ? 999 : orderB;
        return rankA - rankB;
      });

      // 1. Primary Sync: Send batch to backend /api/sync/batch if available
      let apiBatchSuccess = false;
      try {
        const res = await fetch('/api/sync/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: sortedItems.map(item => ({
              table: TABLE_MAP_TO_SUPABASE[item.table] || item.table,
              action: item.action,
              payload: item.payload
            }))
          })
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.success) {
            apiBatchSuccess = true;
            devLog(`[SyncEngine] Backend /api/sync/batch acknowledged ${sortedItems.length} items.`);
          }
        }
      } catch (err) {
        console.warn('[SyncEngine] Backend /api/sync/batch not reachable or failed:', err);
      }

      // 2. Local-only operational sync: Supabase must NEVER receive detailed operational records
      // (invoices, tickets, customer info, inventory, staff, race records, payments, settings).
      // Summarized sales abstracts are uploaded separately by abstractSalesEngine.ts.
      if (apiBatchSuccess) {
        for (const item of sortedItems) {
          if (item.id) {
            await db.syncQueue.update(item.id, { status: 'synced' });
            await db.syncQueue.delete(item.id);
            totalSynced++;
          }
        }
      }
      let supabaseSuccessCount = totalSynced;
      const ESSENTIAL_TABLES = new Set<string>();
      if (false && isSupabaseConfigured && supabase && !supabaseTelemetry.isQuotaExceeded()) {
        // Pre-clear local-only items if API batch succeeded, and group upserts by targetTable
        const upsertGroups = new Map<string, { item: SyncQueueItem; payload: any }[]>();
        const deleteItems: { item: SyncQueueItem; targetTable: string }[] = [];

        for (const item of sortedItems) {
          const hasSupabaseMapping = Object.prototype.hasOwnProperty.call(TABLE_MAP_TO_SUPABASE, item.table);
          if (!hasSupabaseMapping) {
            if (apiBatchSuccess && item.id) {
              await db.syncQueue.update(item.id, { status: 'synced' });
              await db.syncQueue.delete(item.id);
              totalSynced++;
              supabaseSuccessCount++;
            }
            continue;
          }

          const targetTable = TABLE_MAP_TO_SUPABASE[item.table];
          if (supabaseTelemetry.shouldAllowEssentialOnly() && !ESSENTIAL_TABLES.has(targetTable)) {
            continue; // Defer non-essential sync safely in queue
          }

          if (item.action === 'delete') {
            deleteItems.push({ item, targetTable });
          } else {
            const targetCols = SUPABASE_COLUMNS[targetTable];
            let payloadToUpsert = item.payload;
            if (targetCols && Array.isArray(targetCols) && item.payload && typeof item.payload === 'object') {
              payloadToUpsert = {};
              for (const col of targetCols) {
                if (item.payload[col] !== undefined) {
                  payloadToUpsert[col] = item.payload[col];
                }
              }
            }
            if (!payloadToUpsert.id && item.payload?.id) {
              payloadToUpsert.id = item.payload.id;
            }
            if (!upsertGroups.has(targetTable)) {
              upsertGroups.set(targetTable, []);
            }
            upsertGroups.get(targetTable)!.push({ item, payload: payloadToUpsert });
          }
        }

        // Process batched upserts (chunks of 50) per table in dependency order
        for (const [targetTable, entries] of upsertGroups.entries()) {
          for (let i = 0; i < entries.length; i += 50) {
            const chunk = entries.slice(i, i + 50);
            const payloads = chunk.map(c => c.payload);
            let chunkSuccess = false;

            try {
              const { error } = await supabase.from(targetTable).upsert(payloads, { onConflict: 'id' });
              if (!error) {
                chunkSuccess = true;
                supabaseTelemetry.recordWrite(targetTable, payloads.length, estimateJsonBytes(payloads));
              } else if (supabaseTelemetry.checkAndHandleQuotaError(error)) {
                // Quota exceeded: preserve all pending items without marking failed
                break;
              } else if (error.code === 'PGRST204' && BASE_SUPABASE_COLUMNS[targetTable]) {
                const baseCols = BASE_SUPABASE_COLUMNS[targetTable];
                const fallbackPayloads = chunk.map(({ item }) => {
                  const fb: any = { id: item.payload?.id };
                  for (const col of baseCols) {
                    if (item.payload?.[col] !== undefined) fb[col] = item.payload[col];
                  }
                  return fb;
                });
                const retryRes = await supabase.from(targetTable).upsert(fallbackPayloads, { onConflict: 'id' });
                if (!retryRes.error) {
                  chunkSuccess = true;
                  supabaseTelemetry.recordWrite(targetTable, fallbackPayloads.length, estimateJsonBytes(fallbackPayloads));
                } else {
                  supabaseTelemetry.recordTableError(targetTable, retryRes.error.message || String(retryRes.error));
                }
              } else if (error.code === 'PGRST205') {
                chunkSuccess = true; // Table not migrated yet, synced locally
              } else {
                supabaseTelemetry.recordTableError(targetTable, error.message || String(error));
                if (apiBatchSuccess) chunkSuccess = true;
              }
            } catch (chunkErr: any) {
              supabaseTelemetry.recordTableError(targetTable, chunkErr?.message || String(chunkErr));
            }

            if (chunkSuccess) {
              for (const { item } of chunk) {
                supabaseSuccessCount++;
                if (item.id) {
                  this.nextRetryAtMap.delete(item.id);
                  await db.syncQueue.update(item.id, { status: 'synced' });
                  await db.syncQueue.delete(item.id);
                  totalSynced++;
                }
              }
            } else if (!apiBatchSuccess && !supabaseTelemetry.isQuotaExceeded()) {
              for (const { item } of chunk) {
                if (item.id) {
                  const nextCount = (item.retryCount || 0) + 1;
                  const backoffMs = Math.min(15_000 * Math.pow(2, nextCount), 300_000);
                  this.nextRetryAtMap.set(item.id, Date.now() + backoffMs);
                  await db.syncQueue.update(item.id, {
                    status: 'failed',
                    retryCount: nextCount,
                    error: nextCount >= MAX_SYNC_RETRIES
                      ? 'Max retries reached — paused until manual sync'
                      : 'Supabase batch upsert failed'
                  });
                }
              }
            }
          }
        }

        // Process deletes (and record tombstones if available)
        for (const { item, targetTable } of deleteItems) {
          let delSuccess = false;
          try {
            if (item.payload?.id) {
              const { error } = await supabase.from(targetTable).delete().eq('id', item.payload.id);
              if (!error) {
                delSuccess = true;
                supabaseTelemetry.recordWrite(targetTable, 1, 128);
                // Best-effort tombstone insert for cross-terminal deletion sync
                Promise.resolve(
                  supabase.from('sync_tombstones').upsert({
                    id: `${targetTable}:${item.payload.id}`,
                    table_name: targetTable,
                    record_id: String(item.payload.id),
                    deleted_at: new Date().toISOString()
                  }, { onConflict: 'id' })
                ).catch(() => {});
              } else if (!supabaseTelemetry.checkAndHandleQuotaError(error)) {
                supabaseTelemetry.recordTableError(targetTable, error.message || String(error));
              }
            }
          } catch (delErr: any) {
            supabaseTelemetry.recordTableError(targetTable, delErr?.message || String(delErr));
          }

          if (delSuccess) {
            supabaseSuccessCount++;
            if (item.id) {
              this.nextRetryAtMap.delete(item.id);
              await db.syncQueue.update(item.id, { status: 'synced' });
              await db.syncQueue.delete(item.id);
              totalSynced++;
            }
          } else if (!apiBatchSuccess && !supabaseTelemetry.isQuotaExceeded() && item.id) {
            const nextCount = (item.retryCount || 0) + 1;
            const backoffMs = Math.min(15_000 * Math.pow(2, nextCount), 300_000);
            this.nextRetryAtMap.set(item.id, Date.now() + backoffMs);
            await db.syncQueue.update(item.id, {
              status: 'failed',
              retryCount: nextCount,
              error: 'Supabase delete failed'
            });
          }
        }
      }

      // If backend API succeeded and Supabase is not configured (or Supabase synced everything)
      if (apiBatchSuccess && (!isSupabaseConfigured || supabaseSuccessCount === 0)) {
        for (const item of sortedItems) {
          if (item.id) {
            await db.syncQueue.update(item.id, { status: 'synced' });
            await db.syncQueue.delete(item.id);
            totalSynced++;
          }
        }
      }

      // If at least some items synced or all were processed
      const nowIso = new Date().toISOString();
      this.lastSyncTime = nowIso;
      try {
        localStorage.setItem('deuce_last_sync_time', nowIso);
      } catch (e) {}

      devLog(`[SyncEngine] Synchronisation completed. ${totalSynced}/${pendingItems.length} records successfully uploaded.`);

      // Notify AppContext & UI to refresh fresh authoritative data
      if (totalSynced > 0 || apiBatchSuccess || supabaseSuccessCount > 0) {
        this.notifySyncCompleted(totalSynced);
      }

      const remainingFailed = await db.syncQueue
        .where('status')
        .anyOf(['pending', 'failed'])
        .count();

      if (remainingFailed > 0) {
        await this.broadcastStatus('error');
      } else {
        await this.broadcastStatus('idle');
      }

      return { success: remainingFailed === 0, syncedCount: totalSynced };
    } catch (err) {
      console.error('[SyncEngine] Critical error during sync process:', err);
      await this.broadcastStatus('error');
      return { success: false, syncedCount: totalSynced };
    } finally {
      this.isSyncing = false;
    }
  }
}

export const syncEngine = new SyncEngine();
