import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Database,
  Download,
  HardDrive,
  Image as ImageIcon,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  Trash2,
  Upload,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { supabaseTelemetry, TableSyncStats } from '../../lib/supabaseTelemetry';
import { syncEngine } from '../../lib/syncEngine';
import { isSupabaseConfigured } from '../../lib/supabase';
import { clearUnusedImageCache, getImageCacheStats, migrateBase64ImagesToStorage } from '../../lib/imageCache';

interface DatabaseSyncManagementProps {
  onFullSync?: () => Promise<any>;
  addNotification?: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(3)} GB`;
}

export const DatabaseSyncManagement: React.FC<DatabaseSyncManagementProps> = ({
  onFullSync,
  addNotification,
}) => {
  const [snapshot, setSnapshot] = useState(() => supabaseTelemetry.getMetricsSnapshot());
  const [queueStats, setQueueStats] = useState({ pending: 0, failed: 0, total: 0 });
  const [imageStats, setImageStats] = useState({ count: 0, totalBytes: 0 });
  const [sqliteStats, setSqliteStats] = useState<any>(null);
  const [backups, setBackups] = useState<any[]>([]);
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [isBusy, setIsBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  // Editable config state
  const [bgIntervalSec, setBgIntervalSec] = useState(Math.round(snapshot.config.backgroundSyncIntervalMs / 1000));
  const [summaryIntervalMin, setSummaryIntervalMin] = useState(Math.round(snapshot.config.summarySyncIntervalMs / 60000));
  const [retActivityDays, setRetActivityDays] = useState(snapshot.config.retentionDays.activitySummaries);
  const [retDailyDays, setRetDailyDays] = useState(snapshot.config.retentionDays.dailySummaries);

  const refreshAll = async () => {
    setSnapshot(supabaseTelemetry.getMetricsSnapshot());
    const qs = await syncEngine.getQueueStats();
    setQueueStats(qs);
    const im = await getImageCacheStats();
    setImageStats(im);

    try {
      const [statsRes, bkpRes] = await Promise.all([
        fetch('/api/sqlite/stats').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/backups').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (statsRes?.success) setSqliteStats(statsRes);
      if (bkpRes?.success) {
        setBackups(bkpRes.backups || []);
        setLastBackupAt(bkpRes.lastBackupAt || null);
      }
    } catch {}
  };

  useEffect(() => {
    refreshAll();
    const unsub = supabaseTelemetry.subscribe(() => {
      setSnapshot(supabaseTelemetry.getMetricsSnapshot());
    });
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const timer = setInterval(refreshAll, 15_000);
    return () => {
      unsub();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      clearInterval(timer);
    };
  }, []);

  const notify = (msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    setStatusMsg(msg);
    if (addNotification) addNotification(msg, type);
  };

  const handleSyncNow = async () => {
    setIsBusy(true);
    try {
      await syncEngine.triggerSync(true);
      if (onFullSync) await onFullSync();
      await refreshAll();
      notify('Synchronization completed.', 'success');
    } catch (err: any) {
      notify(`Sync error: ${err?.message || String(err)}`, 'error');
    } finally {
      setIsBusy(false);
    }
  };

  const handleRetryFailed = async () => {
    setIsBusy(true);
    try {
      const res = await syncEngine.triggerSync(true);
      await refreshAll();
      notify(`Retried pending/failed queue: ${res.syncedCount} synced.`, 'success');
    } finally {
      setIsBusy(false);
    }
  };

  const handleTogglePause = () => {
    const next = !snapshot.config.nonEssentialPaused;
    supabaseTelemetry.updateConfig({ nonEssentialPaused: next });
    supabaseTelemetry.addHistory(
      'protection',
      undefined,
      next ? 'Non-essential cloud sync paused by administrator' : 'Non-essential cloud sync resumed'
    );
    notify(next ? 'Non-essential cloud sync paused.' : 'Cloud sync resumed.', 'info');
  };

  const handleCreateBackup = async () => {
    setIsBusy(true);
    try {
      const res = await fetch('/api/backups/create', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        supabaseTelemetry.addHistory('backup', 'sqlite', `Verified backup created: ${data.filename}`);
        await refreshAll();
        notify(`Verified SQLite backup created: ${data.filename}`, 'success');
      } else {
        notify(data.message || 'Backup failed (local server offline?).', 'error');
      }
    } catch {
      notify('Local Express/SQLite server unreachable for backup.', 'error');
    } finally {
      setIsBusy(false);
    }
  };

  const handleRestoreBackup = async (filename: string) => {
    if (!window.confirm(`Restore local SQLite database from "${filename}"? A safety backup of the current DB will be created first.`)) {
      return;
    }
    setIsBusy(true);
    try {
      const res = await fetch('/api/backups/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename }),
      });
      const data = await res.json();
      if (data.success) {
        supabaseTelemetry.addHistory('backup', 'sqlite', `Restored database from ${filename}`);
        await refreshAll();
        notify(`Database restored from ${filename}.`, 'success');
      } else {
        notify(data.message || 'Restore failed.', 'error');
      }
    } catch {
      notify('Restore request failed.', 'error');
    } finally {
      setIsBusy(false);
    }
  };

  const handleClearImageCache = async () => {
    const cleared = await clearUnusedImageCache(0);
    await refreshAll();
    notify(`Cleared ${cleared} cached image(s). Operational sync records untouched.`, 'success');
  };

  const handleMigrateImages = async () => {
    setIsBusy(true);
    try {
      const res = await migrateBase64ImagesToStorage();
      await refreshAll();
      notify(
        `Image migration: ${res.migratedCount} migrated, ${res.skippedCount} skipped, ${res.errors.length} error(s).`,
        res.errors.length > 0 ? 'info' : 'success'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveConfig = () => {
    supabaseTelemetry.updateConfig({
      backgroundSyncIntervalMs: Math.max(30, bgIntervalSec) * 1000,
      summarySyncIntervalMs: Math.max(5, summaryIntervalMin) * 60_000,
      retentionDays: {
        ...snapshot.config.retentionDays,
        activitySummaries: Math.max(7, retActivityDays),
        dailySummaries: Math.max(30, retDailyDays),
      },
    });
    notify('Sync & retention settings saved.', 'success');
  };

  const handleExportDiagnostics = () => {
    const report = {
      exportedAt: new Date().toISOString(),
      note: 'Application-measured estimates (distinct from official Supabase billing metrics).',
      isOnline,
      isSupabaseConfigured,
      realtimeConnected: syncEngine.isRealtimeConnected(),
      queueStats,
      imageCacheStats: imageStats,
      sqliteStats,
      checkpoints: syncEngine.getAllCheckpoints(),
      telemetry: snapshot,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `deuce-sync-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify('Diagnostic report exported.', 'success');
  };

  const protectionBadge = (() => {
    switch (snapshot.protectionLevel) {
      case 'quota_exceeded':
        return { label: 'HTTP 402 / Quota Restricted (Local-First)', cls: 'bg-red-500/20 text-red-300 border-red-500/40' };
      case 'essential_95':
        return { label: '95%+ Critical — Essential-Only Mode', cls: 'bg-red-500/20 text-red-300 border-red-500/40' };
      case 'restrict_85':
        return { label: '85%+ High — Background Downloads Paused', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
      case 'warning_70':
        return { label: '70%+ Usage Warning', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
      case 'info_50':
        return { label: '50%+ Usage Info', cls: 'bg-blue-500/20 text-blue-300 border-blue-500/40' };
      default:
        return { label: 'Normal (< 50% Quota)', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
    }
  })();

  const tableStatsList = Object.values(snapshot.tableStats || {}) as TableSyncStats[];

  return (
    <div className="space-y-6 text-slate-200">
      {/* Header & Bandwidth Protection Banner */}
      <div className="bg-slate-900/80 border border-slate-700/80 rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-white flex items-center gap-2">
              <Database className="h-5 w-5 text-emerald-400" />
              Database &amp; Sync Management
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              Application-measured traffic estimates &amp; offline-first health (distinct from official Supabase billing metrics).
            </p>
          </div>
          <div className={`px-3 py-1.5 rounded-full border text-xs font-semibold flex items-center gap-1.5 ${protectionBadge.cls}`}>
            <ShieldAlert className="h-3.5 w-3.5" />
            {protectionBadge.label}
          </div>
        </div>

        {statusMsg && (
          <div className="mt-3 px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-xs text-slate-200">
            {statusMsg}
          </div>
        )}

        {/* Quota Progress Bar */}
        <div className="mt-4">
          <div className="flex justify-between text-xs text-slate-400 mb-1">
            <span>Estimated Monthly Egress: {formatBytes(snapshot.estimatedDownloadBytes)} / {formatBytes(snapshot.config.monthlyQuotaBytes)}</span>
            <span>{snapshot.quotaUsagePercent}%</span>
          </div>
          <div className="w-full h-2.5 bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all ${
                snapshot.quotaUsagePercent >= 85
                  ? 'bg-red-500'
                  : snapshot.quotaUsagePercent >= 70
                  ? 'bg-amber-500'
                  : 'bg-emerald-500'
              }`}
              style={{ width: `${Math.min(100, snapshot.quotaUsagePercent)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Status Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-900/80 border border-slate-700/70 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Connectivity</span>
            {isOnline ? <Wifi className="h-4 w-4 text-emerald-400" /> : <WifiOff className="h-4 w-4 text-red-400" />}
          </div>
          <div className="mt-2 space-y-1 text-xs">
            <div className="flex justify-between"><span>Internet:</span><span className={isOnline ? 'text-emerald-400 font-semibold' : 'text-red-400 font-semibold'}>{isOnline ? 'Online' : 'Offline'}</span></div>
            <div className="flex justify-between"><span>Local Server:</span><span className={sqliteStats ? 'text-emerald-400 font-semibold' : 'text-amber-400'}>{sqliteStats ? 'Connected' : 'Unreachable'}</span></div>
            <div className="flex justify-between"><span>Supabase:</span><span className={isSupabaseConfigured ? 'text-emerald-400 font-semibold' : 'text-slate-400'}>{isSupabaseConfigured ? 'Configured' : 'Not Configured'}</span></div>
            <div className="flex justify-between"><span>Realtime Subs:</span><span className="text-white font-semibold">{syncEngine.getActiveRealtimeCount()}</span></div>
          </div>
        </div>

        <div className="bg-slate-900/80 border border-slate-700/70 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Sync Queue</span>
            <Activity className="h-4 w-4 text-blue-400" />
          </div>
          <div className="mt-2 space-y-1 text-xs">
            <div className="flex justify-between"><span>Pending:</span><span className="text-amber-300 font-semibold">{queueStats.pending}</span></div>
            <div className="flex justify-between"><span>Failed:</span><span className={queueStats.failed > 0 ? 'text-red-400 font-semibold' : 'text-slate-300'}>{queueStats.failed}</span></div>
            <div className="flex justify-between"><span>Last Sync:</span><span className="text-slate-300">{syncEngine.getLastSyncTime() ? new Date(syncEngine.getLastSyncTime()).toLocaleTimeString() : 'Never'}</span></div>
            <div className="flex justify-between"><span>Cache Hit Ratio:</span><span className="text-emerald-400 font-semibold">{snapshot.cacheHitRatio}%</span></div>
          </div>
        </div>

        <div className="bg-slate-900/80 border border-slate-700/70 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>API &amp; Bandwidth (Est.)</span>
            <Cloud className="h-4 w-4 text-purple-400" />
          </div>
          <div className="mt-2 space-y-1 text-xs">
            <div className="flex justify-between"><span>API Requests:</span><span className="text-white font-semibold">{snapshot.apiRequests}</span></div>
            <div className="flex justify-between"><span>Reads / Writes / RPC:</span><span className="text-slate-300">{snapshot.readRequests} / {snapshot.writeRequests} / {snapshot.rpcRequests}</span></div>
            <div className="flex justify-between"><span>Downloaded:</span><span className="text-blue-300 font-semibold">{formatBytes(snapshot.estimatedDownloadBytes)}</span></div>
            <div className="flex justify-between"><span>Uploaded:</span><span className="text-emerald-300 font-semibold">{formatBytes(snapshot.estimatedUploadBytes)}</span></div>
          </div>
        </div>

        <div className="bg-slate-900/80 border border-slate-700/70 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Storage &amp; Backups</span>
            <HardDrive className="h-4 w-4 text-amber-400" />
          </div>
          <div className="mt-2 space-y-1 text-xs">
            <div className="flex justify-between"><span>Local SQLite:</span><span className="text-white font-semibold">{sqliteStats ? `${sqliteStats.fileSizeKb} KB` : 'N/A'}</span></div>
            <div className="flex justify-between"><span>Image Cache:</span><span className="text-slate-300">{imageStats.count} ({formatBytes(imageStats.totalBytes)})</span></div>
            <div className="flex justify-between"><span>Backups:</span><span className="text-emerald-300 font-semibold">{backups.length}</span></div>
            <div className="flex justify-between"><span>Last Backup:</span><span className="text-slate-300">{lastBackupAt ? new Date(lastBackupAt).toLocaleDateString() : 'None'}</span></div>
          </div>
        </div>
      </div>

      {/* Action Controls */}
      <div className="bg-slate-900/80 border border-slate-700/70 rounded-2xl p-5">
        <h4 className="text-sm font-bold text-white mb-3">Administrator Controls</h4>
        <div className="flex flex-wrap gap-2.5">
          <button onClick={handleSyncNow} disabled={isBusy} className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} /> Sync Now
          </button>
          <button onClick={handleRetryFailed} disabled={isBusy} className="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50">
            <RotateCcw className="h-3.5 w-3.5" /> Retry Failed ({queueStats.failed})
          </button>
          <button onClick={handleTogglePause} className="px-3.5 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-xs font-semibold flex items-center gap-1.5">
            {snapshot.config.nonEssentialPaused ? <Play className="h-3.5 w-3.5 text-emerald-400" /> : <Pause className="h-3.5 w-3.5 text-amber-400" />}
            {snapshot.config.nonEssentialPaused ? 'Resume Cloud Sync' : 'Pause Non-Essential Sync'}
          </button>
          <button onClick={handleCreateBackup} disabled={isBusy} className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50">
            <Server className="h-3.5 w-3.5" /> Create Backup
          </button>
          <button onClick={handleClearImageCache} className="px-3.5 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-xs font-semibold flex items-center gap-1.5">
            <Trash2 className="h-3.5 w-3.5 text-amber-300" /> Clear Image Cache
          </button>
          <button onClick={handleMigrateImages} disabled={isBusy} className="px-3.5 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50">
            <ImageIcon className="h-3.5 w-3.5" /> Migrate Base64 to Storage
          </button>
          <button onClick={() => { syncEngine.resetCheckpoints(); notify('Checkpoints reset.', 'info'); }} className="px-3.5 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-xs font-semibold flex items-center gap-1.5">
            <Upload className="h-3.5 w-3.5" /> Reset Checkpoints
          </button>
          {snapshot.quotaExceededAt && (
            <button onClick={() => { supabaseTelemetry.clearQuotaExceeded(); notify('Quota flag cleared.', 'info'); }} className="px-3.5 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5" /> Clear Quota Lock
            </button>
          )}
          <button onClick={handleExportDiagnostics} className="px-3.5 py-2 rounded-lg bg-slate-800 border border-slate-600 hover:bg-slate-700 text-white text-xs font-semibold flex items-center gap-1.5">
            <Download className="h-3.5 w-3.5" /> Export Diagnostic Report
          </button>
        </div>
      </div>

      {/* Sync Intervals & Retention Settings */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-slate-900/80 border border-slate-700/70 rounded-2xl p-5 space-y-3">
          <h4 className="text-sm font-bold text-white">Sync Intervals &amp; Retention Policies</h4>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-400">Background Sync (sec)</span>
              <input type="number" min={30} value={bgIntervalSec} onChange={e => setBgIntervalSec(Number(e.target.value))} className="w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white" />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Summary Sync (min)</span>
              <input type="number" min={5} value={summaryIntervalMin} onChange={e => setSummaryIntervalMin(Number(e.target.value))} className="w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white" />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Activity Summary Retention (days)</span>
              <input type="number" min={7} value={retActivityDays} onChange={e => setRetActivityDays(Number(e.target.value))} className="w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white" />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Daily Summary Retention (days)</span>
              <input type="number" min={30} value={retDailyDays} onChange={e => setRetDailyDays(Number(e.target.value))} className="w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white" />
            </label>
          </div>
          <button onClick={handleSaveConfig} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1.5">
            <Save className="h-3.5 w-3.5" /> Save Policies
          </button>
        </div>

        {/* Local SQLite Backups List */}
        <div className="bg-slate-900/80 border border-slate-700/70 rounded-2xl p-5">
          <h4 className="text-sm font-bold text-white mb-3">Local SQLite Backups ({backups.length})</h4>
          {backups.length === 0 ? (
            <p className="text-xs text-slate-400">No backups listed (local Express server may be offline in static mode).</p>
          ) : (
            <div className="max-h-44 overflow-y-auto space-y-2 pr-1">
              {backups.slice(0, 10).map((b) => (
                <div key={b.filename} className="flex items-center justify-between gap-2 bg-slate-800/70 px-3 py-2 rounded-lg text-xs">
                  <div className="truncate">
                    <div className="font-semibold text-white truncate">{b.filename}</div>
                    <div className="text-slate-400">{b.sizeKb} KB • {new Date(b.createdAt).toLocaleString()}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <a href={`/api/backups/download/${encodeURIComponent(b.filename)}`} className="px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200">Download</a>
                    <button onClick={() => handleRestoreBackup(b.filename)} className="px-2 py-1 rounded bg-amber-600/80 hover:bg-amber-600 text-white">Restore</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Per-Table Sync Statistics */}
      <div className="bg-slate-900/80 border border-slate-700/70 rounded-2xl p-5">
        <h4 className="text-sm font-bold text-white mb-3">Per-Table Synchronization Statistics</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="text-slate-400 border-b border-slate-700">
              <tr>
                <th className="py-2 pr-3">Table</th>
                <th className="py-2 pr-3">Uploaded</th>
                <th className="py-2 pr-3">Downloaded</th>
                <th className="py-2 pr-3">Errors</th>
                <th className="py-2 pr-3">Checkpoint</th>
                <th className="py-2">Last Sync</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {tableStatsList.length === 0 ? (
                <tr><td colSpan={6} className="py-3 text-slate-500">No table sync activity recorded yet in this session.</td></tr>
              ) : (
                tableStatsList.map((st) => (
                  <tr key={st.table}>
                    <td className="py-2 pr-3 font-semibold text-white">{st.table}</td>
                    <td className="py-2 pr-3 text-emerald-400">{st.uploadedCount}</td>
                    <td className="py-2 pr-3 text-blue-400">{st.downloadedCount}</td>
                    <td className="py-2 pr-3 text-red-400">{st.errorCount}</td>
                    <td className="py-2 pr-3 text-slate-400 font-mono">{st.checkpoint ? st.checkpoint.slice(0, 19) : '—'}</td>
                    <td className="py-2 text-slate-400">{st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleTimeString() : '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent Sync History */}
      <div className="bg-slate-900/80 border border-slate-700/70 rounded-2xl p-5">
        <h4 className="text-sm font-bold text-white mb-3">Recent Synchronization History</h4>
        <div className="max-h-48 overflow-y-auto space-y-1.5 text-xs">
          {snapshot.history.length === 0 ? (
            <p className="text-slate-500">No history events recorded yet.</p>
          ) : (
            snapshot.history.slice(0, 25).map((h) => (
              <div key={h.id} className="flex items-start justify-between gap-3 py-1.5 border-b border-slate-800/70">
                <div className="flex items-center gap-2">
                  {h.type === 'error' ? (
                    <CloudOff className="h-3.5 w-3.5 text-red-400 shrink-0" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                  )}
                  <span className="text-slate-200">{h.message}</span>
                </div>
                <span className="text-slate-500 shrink-0">{new Date(h.timestamp).toLocaleTimeString()}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
