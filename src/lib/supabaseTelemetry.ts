/**
 * DEUCE OS — Supabase Telemetry, Structured Logging & Automatic Bandwidth Protection
 *
 * Tracks application-measured API requests, estimated upload/download bytes,
 * cache hit/miss ratios, per-table sync checkpoints & stats, and enforces
 * quota warning thresholds (50%, 70%, 85%, 95%) + HTTP 402 circuit breaking.
 *
 * Note: Bandwidth figures are application-measured estimates, distinct from
 * official Supabase dashboard billing metrics.
 */

export type ProtectionLevel = 'normal' | 'info_50' | 'warning_70' | 'restrict_85' | 'essential_95' | 'quota_exceeded';

export interface TableSyncStats {
  table: string;
  lastSyncAt: string;
  checkpoint: string;
  uploadedCount: number;
  downloadedCount: number;
  errorCount: number;
  lastError?: string;
}

export interface SyncHistoryEntry {
  id: string;
  timestamp: string;
  type: 'sync' | 'query' | 'realtime' | 'backup' | 'error' | 'protection';
  table?: string;
  message: string;
  bytes?: number;
}

export interface SyncConfigSettings {
  monthlyQuotaBytes: number; // Default 5 GB (Supabase Free Plan)
  backgroundSyncIntervalMs: number; // Default 120s
  summarySyncIntervalMs: number; // Default 15 min
  nonEssentialPaused: boolean;
  retentionDays: {
    activitySummaries: number; // 90
    dailySummaries: number; // 365
    notifications: number; // 30
  };
}

const STORAGE_KEY_METRICS = 'deuce_sb_telemetry_v1';
const STORAGE_KEY_CONFIG = 'deuce_sb_sync_config_v1';
const STORAGE_KEY_HISTORY = 'deuce_sb_sync_history_v1';

const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

const DEFAULT_CONFIG: SyncConfigSettings = {
  monthlyQuotaBytes: DEFAULT_QUOTA_BYTES,
  backgroundSyncIntervalMs: 120_000,
  summarySyncIntervalMs: 15 * 60 * 1000,
  nonEssentialPaused: false,
  retentionDays: {
    activitySummaries: 90,
    dailySummaries: 365,
    notifications: 30,
  },
};

interface PersistedMetrics {
  monthKey: string; // YYYY-MM
  apiRequests: number;
  readRequests: number;
  writeRequests: number;
  rpcRequests: number;
  estimatedDownloadBytes: number;
  estimatedUploadBytes: number;
  cacheHits: number;
  cacheMisses: number;
  quotaExceededAt: string | null;
  tableStats: Record<string, TableSyncStats>;
}

const SENSITIVE_KEYS = /password|token|secret|key|authorization|signaturedata|base64/i;

/**
 * Redacts sensitive fields and large base64 strings before logging.
 */
export function sanitizeLogPayload(input: unknown): unknown {
  if (typeof input === 'string') {
    if (input.startsWith('data:image/') || input.length > 500) {
      return `[REDACTED_STRING len=${input.length}]`;
    }
    return input;
  }
  if (Array.isArray(input)) {
    return `[Array len=${input.length}]`;
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogPayload(v);
      }
    }
    return out;
  }
  return input;
}

class SupabaseTelemetry {
  private metrics: PersistedMetrics;
  private config: SyncConfigSettings;
  private history: SyncHistoryEntry[] = [];
  private listeners = new Set<() => void>();
  private recentErrorLogs = new Map<string, number>(); // rate-limit duplicate errors
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.config = this.loadConfig();
    this.metrics = this.loadMetrics();
    this.history = this.loadHistory();
  }

  private getCurrentMonthKey(): string {
    return new Date().toISOString().slice(0, 7);
  }

  private loadConfig(): SyncConfigSettings {
    if (typeof window === 'undefined') return { ...DEFAULT_CONFIG };
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CONFIG);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          ...DEFAULT_CONFIG,
          ...parsed,
          retentionDays: { ...DEFAULT_CONFIG.retentionDays, ...(parsed.retentionDays || {}) },
        };
      }
    } catch {}
    return { ...DEFAULT_CONFIG };
  }

  private loadMetrics(): PersistedMetrics {
    const monthKey = this.getCurrentMonthKey();
    const empty: PersistedMetrics = {
      monthKey,
      apiRequests: 0,
      readRequests: 0,
      writeRequests: 0,
      rpcRequests: 0,
      estimatedDownloadBytes: 0,
      estimatedUploadBytes: 0,
      cacheHits: 0,
      cacheMisses: 0,
      quotaExceededAt: null,
      tableStats: {},
    };
    if (typeof window === 'undefined') return empty;
    try {
      const raw = localStorage.getItem(STORAGE_KEY_METRICS);
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedMetrics;
        if (parsed.monthKey === monthKey) {
          return { ...empty, ...parsed, tableStats: parsed.tableStats || {} };
        }
      }
    } catch {}
    return empty;
  }

  private loadHistory(): SyncHistoryEntry[] {
    if (typeof window === 'undefined') return [];
    try {
      const raw = localStorage.getItem(STORAGE_KEY_HISTORY);
      if (raw) return JSON.parse(raw);
    } catch {}
    return [];
  }

  private schedulePersist() {
    if (typeof window === 'undefined') return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        localStorage.setItem(STORAGE_KEY_METRICS, JSON.stringify(this.metrics));
        localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(this.history.slice(0, 100)));
      } catch {}
      this.notify();
    }, 1000);
  }

  private notify() {
    this.listeners.forEach((fn) => {
      try { fn(); } catch {}
    });
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getConfig(): SyncConfigSettings {
    return { ...this.config, retentionDays: { ...this.config.retentionDays } };
  }

  public updateConfig(partial: Partial<SyncConfigSettings>) {
    this.config = {
      ...this.config,
      ...partial,
      retentionDays: { ...this.config.retentionDays, ...(partial.retentionDays || {}) },
    };
    if (typeof window !== 'undefined') {
      try { localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(this.config)); } catch {}
    }
    this.notify();
  }

  public recordRead(table: string, rowCount: number, estimatedBytes: number) {
    this.ensureCurrentMonth();
    this.metrics.apiRequests++;
    this.metrics.readRequests++;
    this.metrics.estimatedDownloadBytes += Math.max(0, estimatedBytes);
    const stat = this.getOrCreateTableStat(table);
    stat.downloadedCount += rowCount;
    stat.lastSyncAt = new Date().toISOString();
    this.schedulePersist();
  }

  public recordWrite(table: string, rowCount: number, estimatedBytes: number) {
    this.ensureCurrentMonth();
    this.metrics.apiRequests++;
    this.metrics.writeRequests++;
    this.metrics.estimatedUploadBytes += Math.max(0, estimatedBytes);
    const stat = this.getOrCreateTableStat(table);
    stat.uploadedCount += rowCount;
    stat.lastSyncAt = new Date().toISOString();
    this.schedulePersist();
  }

  public recordRpc(name: string, estimatedBytes: number) {
    this.ensureCurrentMonth();
    this.metrics.apiRequests++;
    this.metrics.rpcRequests++;
    this.metrics.estimatedDownloadBytes += Math.max(0, estimatedBytes);
    this.addHistory('query', name, `RPC ${name} (~${Math.round(estimatedBytes / 1024)} KB)`, estimatedBytes);
    this.schedulePersist();
  }

  public recordCacheHit() {
    this.metrics.cacheHits++;
    this.schedulePersist();
  }

  public recordCacheMiss() {
    this.metrics.cacheMisses++;
    this.schedulePersist();
  }

  public recordTableCheckpoint(table: string, checkpoint: string) {
    const stat = this.getOrCreateTableStat(table);
    stat.checkpoint = checkpoint;
    stat.lastSyncAt = new Date().toISOString();
    this.schedulePersist();
  }

  public recordTableError(table: string, errorMessage: string) {
    const stat = this.getOrCreateTableStat(table);
    stat.errorCount++;
    stat.lastError = errorMessage.slice(0, 200);
    this.logErrorRateLimited(`table:${table}:${stat.lastError}`, `[${table}] ${stat.lastError}`);
    this.schedulePersist();
  }

  /**
   * Detects HTTP 402 or Supabase quota-exceeded errors and activates the circuit breaker.
   */
  public checkAndHandleQuotaError(error: any): boolean {
    if (!error) return false;
    const status = error.status || error.code;
    const msg = String(error.message || error.details || '').toLowerCase();
    const isQuota =
      status === 402 ||
      status === '402' ||
      msg.includes('quota') ||
      msg.includes('payment required') ||
      msg.includes('egress limit') ||
      msg.includes('exceeded');

    if (isQuota) {
      this.metrics.quotaExceededAt = new Date().toISOString();
      this.addHistory('protection', undefined, 'Supabase quota restriction detected (HTTP 402/limit). Switched to local-first essential mode.');
      this.schedulePersist();
      this.notify();
    }
    return isQuota;
  }

  public clearQuotaExceeded() {
    this.metrics.quotaExceededAt = null;
    this.addHistory('protection', undefined, 'Cloud quota restriction flag cleared by administrator.');
    this.schedulePersist();
    this.notify();
  }

  public isQuotaExceeded(): boolean {
    if (!this.metrics.quotaExceededAt) return false;
    // Auto-check again after 30 minutes unless manually cleared
    const elapsed = Date.now() - new Date(this.metrics.quotaExceededAt).getTime();
    return elapsed < 30 * 60 * 1000;
  }

  public getProtectionLevel(): ProtectionLevel {
    if (this.isQuotaExceeded()) return 'quota_exceeded';
    const pct = this.getQuotaUsagePercent();
    if (pct >= 95) return 'essential_95';
    if (pct >= 85) return 'restrict_85';
    if (pct >= 70) return 'warning_70';
    if (pct >= 50) return 'info_50';
    return 'normal';
  }

  public getQuotaUsagePercent(): number {
    const quota = this.config.monthlyQuotaBytes || DEFAULT_QUOTA_BYTES;
    return Math.min(999, Math.round((this.metrics.estimatedDownloadBytes / quota) * 1000) / 10);
  }

  public shouldAllowBackgroundDownload(): boolean {
    if (this.config.nonEssentialPaused) return false;
    const level = this.getProtectionLevel();
    return level !== 'restrict_85' && level !== 'essential_95' && level !== 'quota_exceeded';
  }

  public shouldAllowEssentialOnly(): boolean {
    const level = this.getProtectionLevel();
    return level === 'essential_95' || level === 'quota_exceeded' || this.config.nonEssentialPaused;
  }

  /**
   * Rate-limited error logging (suppresses identical errors within 60 seconds).
   */
  public logErrorRateLimited(key: string, message: string) {
    const now = Date.now();
    const last = this.recentErrorLogs.get(key) || 0;
    if (now - last < 60_000) return;
    this.recentErrorLogs.set(key, now);
    if (this.recentErrorLogs.size > 200) {
      const firstKey = this.recentErrorLogs.keys().next().value;
      if (firstKey) this.recentErrorLogs.delete(firstKey);
    }
    this.addHistory('error', undefined, message);
    console.warn('[DeuceSync]', message);
  }

  public addHistory(
    type: SyncHistoryEntry['type'],
    table: string | undefined,
    message: string,
    bytes?: number
  ) {
    this.history.unshift({
      id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      type,
      table,
      message,
      bytes,
    });
    if (this.history.length > 100) {
      this.history = this.history.slice(0, 100);
    }
    this.schedulePersist();
  }

  public getMetricsSnapshot() {
    this.ensureCurrentMonth();
    const totalCache = this.metrics.cacheHits + this.metrics.cacheMisses;
    return {
      ...this.metrics,
      cacheHitRatio: totalCache > 0 ? Math.round((this.metrics.cacheHits / totalCache) * 1000) / 10 : 0,
      quotaUsagePercent: this.getQuotaUsagePercent(),
      protectionLevel: this.getProtectionLevel(),
      history: [...this.history],
      config: this.getConfig(),
    };
  }

  public resetMonthlyMetrics() {
    this.metrics = {
      ...this.metrics,
      monthKey: this.getCurrentMonthKey(),
      apiRequests: 0,
      readRequests: 0,
      writeRequests: 0,
      rpcRequests: 0,
      estimatedDownloadBytes: 0,
      estimatedUploadBytes: 0,
      cacheHits: 0,
      cacheMisses: 0,
      quotaExceededAt: null,
    };
    this.schedulePersist();
    this.notify();
  }

  private getOrCreateTableStat(table: string): TableSyncStats {
    if (!this.metrics.tableStats[table]) {
      this.metrics.tableStats[table] = {
        table,
        lastSyncAt: '',
        checkpoint: '',
        uploadedCount: 0,
        downloadedCount: 0,
        errorCount: 0,
      };
    }
    return this.metrics.tableStats[table];
  }

  private ensureCurrentMonth() {
    const mk = this.getCurrentMonthKey();
    if (this.metrics.monthKey !== mk) {
      this.metrics.monthKey = mk;
      this.metrics.apiRequests = 0;
      this.metrics.readRequests = 0;
      this.metrics.writeRequests = 0;
      this.metrics.rpcRequests = 0;
      this.metrics.estimatedDownloadBytes = 0;
      this.metrics.estimatedUploadBytes = 0;
    }
  }
}

export const supabaseTelemetry = new SupabaseTelemetry();

export function estimateJsonBytes(data: unknown): number {
  if (!data) return 0;
  try {
    return new Blob([JSON.stringify(data)]).size;
  } catch {
    return JSON.stringify(data).length;
  }
}
