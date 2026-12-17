import React, { useState, useEffect, useCallback } from 'react';
import {
  BarChart3, Calendar, RefreshCw, CheckCircle2, AlertTriangle,
  Clock, HardDrive, ShieldCheck, Server, Wifi, WifiOff, Banknote,
  Smartphone, CreditCard, Receipt
} from 'lucide-react';
import {
  abstractSalesEngine,
  getKolkataToday,
  getKolkataDateOffset,
  getKolkataThreeMonthsAgo,
  validateThreeMonthRange,
  TerminalRegistryRow,
  MultiTerminalMatrixRow
} from '../../lib/abstractSalesEngine';

interface SalesAnalyticsDashboardProps {
  onOpenBackupModal?: () => void;
  standalone?: boolean;
  readOnly?: boolean;
}

type DatePreset = 'today' | 'yesterday' | 'week' | 'month' | 'custom';

function getWeekStartKolkata(): string {
  const today = getKolkataToday();
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? 6 : day - 1; // Monday start
  dt.setUTCDate(dt.getUTCDate() - diff);
  return dt.toISOString().slice(0, 10);
}

function getMonthStartKolkata(): string {
  return `${getKolkataToday().slice(0, 7)}-01`;
}

function getFreshnessInfo(t: TerminalRegistryRow): {
  label: string;
  tone: 'live' | 'stale' | 'disabled';
} {
  if (!t.enabled) {
    return { label: 'Disabled', tone: 'disabled' };
  }
  const refTs = t.last_seen_at || t.last_synced_at;
  if (!refTs) {
    return { label: 'Awaiting Heartbeat', tone: 'stale' };
  }
  const ageMs = Date.now() - new Date(refTs).getTime();
  // Stale if no heartbeat/sync for > 10 minutes
  if (ageMs > 10 * 60_000) {
    return { label: 'Potentially Outdated', tone: 'stale' };
  }
  return { label: 'Live', tone: 'live' };
}

export const SalesAnalyticsDashboard: React.FC<SalesAnalyticsDashboardProps> = ({
  onOpenBackupModal,
  standalone = false,
  readOnly = false
}) => {
  const todayKolkata = getKolkataToday();
  const minRollingDate = getKolkataThreeMonthsAgo();

  const [preset, setPreset] = useState<DatePreset>('today');
  const [fromDate, setFromDate] = useState<string>(todayKolkata);
  const [toDate, setToDate] = useState<string>(todayKolkata);
  const [appliedRange, setAppliedRange] = useState<{ start: string; end: string }>({
    start: todayKolkata,
    end: todayKolkata
  });
  const [terminalFilter, setTerminalFilter] = useState<string>('ALL');

  const [terminals, setTerminals] = useState<TerminalRegistryRow[]>([]);
  const [matrixRows, setMatrixRows] = useState<MultiTerminalMatrixRow[]>([]);
  const [kpis, setKpis] = useState({
    invoiceCount: 0,
    totalUnits: 0,
    grossSales: 0,
    refundAmount: 0,
    netSales: 0,
    cashAmount: 0,
    upiAmount: 0,
    cardAmount: 0,
    otherPaymentAmount: 0
  });
  const [lastSyncedAt, setLastSyncedAt] = useState<string>(() => abstractSalesEngine.getLastSyncedAt());
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSyncingNow, setIsSyncingNow] = useState<boolean>(false);
  const [isClosingSync, setIsClosingSync] = useState<boolean>(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const loadReport = useCallback(
    async (start: string, end: string, termFilter: string, forceRefresh = false) => {
      setIsLoading(true);
      setValidationError(null);
      try {
        const res = await abstractSalesEngine.fetchMultiTerminalReport(start, end, termFilter, forceRefresh);
        if (res.error) {
          setValidationError(res.error);
          setMatrixRows([]);
        } else {
          setTerminals(res.terminals);
          setMatrixRows(res.matrixRows);
          setKpis(res.kpis);
          if (res.lastSyncedAt) setLastSyncedAt(res.lastSyncedAt);
        }
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  // Initial load
  useEffect(() => {
    loadReport(appliedRange.start, appliedRange.end, terminalFilter, true);
  }, [appliedRange.start, appliedRange.end, terminalFilter, loadReport]);

  // Visibility-aware 30-second live refresh (pauses when tab is inactive)
  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (intervalId) clearInterval(intervalId);
      intervalId = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          loadReport(appliedRange.start, appliedRange.end, terminalFilter, true);
        }
      }, 30_000);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        loadReport(appliedRange.start, appliedRange.end, terminalFilter, true);
        startPolling();
      } else if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    startPolling();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      if (intervalId) clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [appliedRange.start, appliedRange.end, terminalFilter, loadReport]);

  const applyPreset = (next: DatePreset) => {
    setPreset(next);
    setValidationError(null);
    const today = getKolkataToday();
    let start = today;
    let end = today;

    if (next === 'yesterday') {
      start = getKolkataDateOffset(-1);
      end = start;
    } else if (next === 'week') {
      start = getWeekStartKolkata();
      if (start < minRollingDate) start = minRollingDate;
      end = today;
    } else if (next === 'month') {
      start = getMonthStartKolkata();
      if (start < minRollingDate) start = minRollingDate;
      end = today;
    } else if (next === 'custom') {
      return;
    }

    setFromDate(start);
    setToDate(end);
    setAppliedRange({ start, end });
  };

  const handleGenerateCustom = () => {
    const check = validateThreeMonthRange(fromDate, toDate);
    if (!check.valid) {
      setValidationError(check.error || 'Invalid date range.');
      return;
    }
    setAppliedRange({ start: fromDate, end: toDate });
  };

  const handleSyncNow = async () => {
    setIsSyncingNow(true);
    setSyncMessage(null);
    try {
      const res = await abstractSalesEngine.syncChangedAbstracts(true);
      if (res.lastSyncedAt) setLastSyncedAt(res.lastSyncedAt);
      await loadReport(appliedRange.start, appliedRange.end, terminalFilter, true);
      setSyncMessage(`Synced ${res.syncedCount} summary record(s).`);
    } finally {
      setIsSyncingNow(false);
    }
  };

  const handleDailyClosingSync = async () => {
    setIsClosingSync(true);
    setSyncMessage(null);
    try {
      const res = await abstractSalesEngine.syncOnDailyClosing();
      if (res.lastSyncedAt) setLastSyncedAt(res.lastSyncedAt);
      await loadReport(appliedRange.start, appliedRange.end, terminalFilter, true);
      setSyncMessage(`Daily closing sync complete (${res.syncedCount} record(s)).`);
    } finally {
      setIsClosingSync(false);
    }
  };

  const displayedTerminals =
    terminalFilter === 'ALL'
      ? terminals
      : terminals.filter(t => t.terminal_id === terminalFilter);

  const formattedLastSync = lastSyncedAt
    ? new Date(lastSyncedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
    : 'Awaiting sync';

  // Compute column totals per terminal
  const terminalColTotals: Record<string, { units: number; amount: number }> = {};
  for (const t of displayedTerminals) {
    terminalColTotals[t.terminal_id] = { units: 0, amount: 0 };
  }
  let grandTotalUnits = 0;
  let grandTotalAmount = 0;
  for (const row of matrixRows) {
    grandTotalUnits += row.totalUnits;
    grandTotalAmount = Math.round((grandTotalAmount + row.totalAmount) * 100) / 100;
    for (const t of displayedTerminals) {
      const cell = row.byTerminal[t.terminal_id];
      if (cell) {
        terminalColTotals[t.terminal_id].units += cell.units;
        terminalColTotals[t.terminal_id].amount =
          Math.round((terminalColTotals[t.terminal_id].amount + cell.amount) * 100) / 100;
      }
    }
  }

  return (
    <div className={standalone ? 'min-h-screen bg-[#050816] text-white p-4 md:p-8' : ''}>
      <div className={standalone ? 'max-w-7xl mx-auto space-y-6' : 'space-y-6'}>
        {/* Header */}
        <div className="bg-[#0B1120] text-white p-5 rounded-2xl border border-gray-800 shadow-xl flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <BarChart3 className="w-6 h-6 text-[#14F1D9]" />
              <h1 className="text-xl font-bold tracking-tight">Consolidated Multi-Terminal Sales Abstract</h1>
              <span className="bg-[#14F1D9]/20 text-[#14F1D9] border border-[#14F1D9]/30 text-xs px-2.5 py-0.5 rounded-full font-mono font-semibold">
                {readOnly ? 'Read-Only Live Monitor' : '3-Month Cloud Retention'}
              </span>
            </div>
            <p className="text-xs text-gray-400 mt-1">
              Live consolidated activity &amp; terminal summaries (Asia/Kolkata). Auto-refreshes every 30s while active.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="bg-[#050816] border border-gray-700/80 rounded-xl px-3 py-1.5 flex items-center gap-2 text-xs">
              <Clock className="w-3.5 h-3.5 text-[#14F1D9]" />
              <span className="text-gray-400">Latest Sync:</span>
              <span className="font-mono font-semibold text-white">{formattedLastSync}</span>
            </div>

            <button
              onClick={() => loadReport(appliedRange.start, appliedRange.end, terminalFilter, true)}
              disabled={isLoading}
              className="bg-gray-800 hover:bg-gray-700 text-white border border-gray-700 text-xs font-bold px-3.5 py-2 rounded-xl flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>

            {!readOnly && (
              <>
                <button
                  onClick={handleSyncNow}
                  disabled={isSyncingNow || isClosingSync}
                  className="bg-[#14F1D9] hover:bg-white text-black font-bold text-xs px-3.5 py-2 rounded-xl flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncingNow ? 'animate-spin' : ''}`} />
                  <span>{isSyncingNow ? 'Syncing...' : 'Sync Now'}</span>
                </button>

                <button
                  onClick={handleDailyClosingSync}
                  disabled={isSyncingNow || isClosingSync}
                  className="bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 font-bold text-xs px-3.5 py-2 rounded-xl flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{isClosingSync ? 'Closing...' : 'Daily Closing Sync'}</span>
                </button>
              </>
            )}

            {!readOnly && onOpenBackupModal && (
              <button
                onClick={onOpenBackupModal}
                className="bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700 px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-1.5 transition cursor-pointer"
              >
                <HardDrive className="w-3.5 h-3.5 text-[#14F1D9]" />
                <span>Local Backup</span>
              </button>
            )}
          </div>
        </div>

        {/* Terminal Freshness & Connectivity Strip */}
        {terminals.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {terminals.map(t => {
              const freshness = getFreshnessInfo(t);
              const syncTime = t.last_synced_at
                ? new Date(t.last_synced_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
                : 'No sync yet';
              return (
                <div
                  key={t.terminal_id}
                  className="bg-[#0B1120] border border-gray-800 rounded-xl p-3.5 flex flex-col justify-between gap-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Server className="w-4 h-4 text-[#14F1D9] shrink-0" />
                      <span className="text-xs font-bold text-white truncate">{t.terminal_name || t.terminal_id}</span>
                    </div>
                    <span
                      className={`text-[10px] font-mono px-2 py-0.5 rounded-full border flex items-center gap-1 shrink-0 ${
                        freshness.tone === 'live'
                          ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                          : freshness.tone === 'stale'
                          ? 'bg-amber-950/60 border-amber-500/40 text-amber-300'
                          : 'bg-gray-900 border-gray-700 text-gray-400'
                      }`}
                    >
                      {freshness.tone === 'live' ? (
                        <Wifi className="w-3 h-3" />
                      ) : (
                        <WifiOff className="w-3 h-3" />
                      )}
                      {freshness.label}
                    </span>
                  </div>
                  <div className="text-[11px] text-gray-400 font-mono flex justify-between">
                    <span>{t.terminal_id}</span>
                    <span>{syncTime}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Filter Bar: Date Presets + Terminal Filter */}
        <div className="bg-[#0B1120] p-4 rounded-2xl border border-gray-800 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { key: 'today', label: 'Today' },
                { key: 'yesterday', label: 'Yesterday' },
                { key: 'week', label: 'This Week' },
                { key: 'month', label: 'This Month' },
                { key: 'custom', label: 'Custom Range' }
              ] as { key: DatePreset; label: string }[]
            ).map(item => (
              <button
                key={item.key}
                onClick={() => applyPreset(item.key)}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
                  preset === item.key
                    ? 'bg-[#14F1D9] text-black shadow-sm'
                    : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {preset === 'custom' && (
              <>
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-gray-400">From:</span>
                  <input
                    type="date"
                    value={fromDate}
                    min={minRollingDate}
                    max={todayKolkata}
                    onChange={e => setFromDate(e.target.value)}
                    className="bg-[#050816] border border-gray-700 text-white text-xs rounded-xl px-3 py-2 font-mono"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-gray-400">To:</span>
                  <input
                    type="date"
                    value={toDate}
                    min={minRollingDate}
                    max={todayKolkata}
                    onChange={e => setToDate(e.target.value)}
                    className="bg-[#050816] border border-gray-700 text-white text-xs rounded-xl px-3 py-2 font-mono"
                  />
                </div>
                <button
                  onClick={handleGenerateCustom}
                  disabled={isLoading}
                  className="bg-[#14F1D9] hover:bg-white text-black font-bold text-xs px-4 py-2 rounded-xl flex items-center gap-1.5 cursor-pointer"
                >
                  <Calendar className="w-3.5 h-3.5" />
                  <span>Apply</span>
                </button>
              </>
            )}

            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-400">Terminal:</span>
              <select
                value={terminalFilter}
                onChange={e => setTerminalFilter(e.target.value)}
                className="bg-[#050816] border border-gray-700 text-white text-xs rounded-xl px-3 py-2 font-mono"
              >
                <option value="ALL">All Terminals ({terminals.length})</option>
                {terminals.map(t => (
                  <option key={t.terminal_id} value={t.terminal_id}>
                    {t.terminal_name || t.terminal_id} ({t.terminal_id})
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Alerts */}
        {validationError && (
          <div className="bg-red-950/40 border border-red-500/40 text-red-300 p-4 rounded-xl flex items-center gap-3 text-xs">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{validationError}</span>
          </div>
        )}
        {syncMessage && (
          <div className="bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 p-3.5 rounded-xl flex items-center gap-2 text-xs">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{syncMessage}</span>
          </div>
        )}

        {/* Consolidated KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-4">
            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400">Net Revenue</div>
            <div className="text-2xl font-black font-mono text-[#14F1D9] mt-1">
              ₹{kpis.netSales.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div className="text-[11px] text-gray-500 mt-1">
              {appliedRange.start === appliedRange.end
                ? appliedRange.start
                : `${appliedRange.start} → ${appliedRange.end}`}
            </div>
          </div>

          <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-4">
            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 flex items-center gap-1">
              <Receipt className="w-3.5 h-3.5 text-sky-400" /> Total Invoices
            </div>
            <div className="text-2xl font-black font-mono text-white mt-1">
              {kpis.invoiceCount.toLocaleString('en-IN')}
            </div>
            <div className="text-[11px] text-gray-500 mt-1">
              Gross: ₹{kpis.grossSales.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
            </div>
          </div>

          <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-4">
            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400">Total Units Sold</div>
            <div className="text-2xl font-black font-mono text-white mt-1">
              {(kpis.totalUnits || grandTotalUnits).toLocaleString('en-IN')}
            </div>
            <div className="text-[11px] text-amber-400 mt-1">
              Refunds: ₹{kpis.refundAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
            </div>
          </div>

          <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-4">
            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 flex items-center gap-1">
              <Banknote className="w-3.5 h-3.5 text-emerald-400" /> Cash / UPI
            </div>
            <div className="text-sm font-bold font-mono text-emerald-300 mt-1.5">
              Cash: ₹{kpis.cashAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
            </div>
            <div className="text-sm font-bold font-mono text-sky-300 mt-0.5">
              UPI: ₹{kpis.upiAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
            </div>
          </div>

          <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-4">
            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 flex items-center gap-1">
              <CreditCard className="w-3.5 h-3.5 text-purple-400" /> Card / Other
            </div>
            <div className="text-sm font-bold font-mono text-purple-300 mt-1.5">
              Card: ₹{kpis.cardAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
            </div>
            <div className="text-sm font-bold font-mono text-gray-300 mt-0.5 flex items-center gap-1">
              <Smartphone className="w-3 h-3 text-gray-500" />
              Other: ₹{kpis.otherPaymentAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
            </div>
          </div>
        </div>

        {/* Dynamic Multi-Terminal Matrix Table */}
        <div className="bg-[#0B1120] border border-gray-800 rounded-2xl overflow-hidden shadow-xl">
          <div className="p-4 border-b border-gray-800 flex items-center justify-between">
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">
              Activity × Terminal Sales Matrix
            </h2>
            <span className="text-xs font-mono text-gray-400">
              {matrixRows.length} activities · {displayedTerminals.length} terminal(s)
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#050816] text-gray-400 text-[11px] uppercase tracking-wider border-b border-gray-800">
                  <th className="p-4 font-bold sticky left-0 bg-[#050816] z-10 min-w-[200px]">Activity Name</th>
                  {displayedTerminals.map(t => (
                    <React.Fragment key={t.terminal_id}>
                      <th className="p-4 font-bold text-right whitespace-nowrap">
                        {t.terminal_name || t.terminal_id} Units
                      </th>
                      <th className="p-4 font-bold text-right whitespace-nowrap text-sky-300">
                        {t.terminal_name || t.terminal_id} Amount (₹)
                      </th>
                    </React.Fragment>
                  ))}
                  <th className="p-4 font-bold text-right whitespace-nowrap text-white">Total Units</th>
                  <th className="p-4 font-bold text-right whitespace-nowrap text-[#14F1D9]">Total Amount (₹)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800/80 text-sm">
                {isLoading && matrixRows.length === 0 ? (
                  <tr>
                    <td colSpan={3 + displayedTerminals.length * 2} className="p-10 text-center text-gray-400">
                      Loading multi-terminal sales abstract...
                    </td>
                  </tr>
                ) : matrixRows.length === 0 ? (
                  <tr>
                    <td colSpan={3 + displayedTerminals.length * 2} className="p-10 text-center text-gray-500">
                      No sales recorded for this date range.
                    </td>
                  </tr>
                ) : (
                  matrixRows.map(row => (
                    <tr key={row.activity_id} className="hover:bg-white/[0.02] transition">
                      <td className="p-4 font-semibold text-white sticky left-0 bg-[#0B1120] z-10">
                        {row.activity_name}
                      </td>
                      {displayedTerminals.map(t => {
                        const cell = row.byTerminal[t.terminal_id] || { units: 0, amount: 0 };
                        return (
                          <React.Fragment key={t.terminal_id}>
                            <td className="p-4 text-right font-mono text-gray-300">
                              {cell.units.toLocaleString('en-IN')}
                            </td>
                            <td className="p-4 text-right font-mono text-sky-300">
                              ₹{cell.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </td>
                          </React.Fragment>
                        );
                      })}
                      <td className="p-4 text-right font-mono font-bold text-white">
                        {row.totalUnits.toLocaleString('en-IN')}
                      </td>
                      <td className="p-4 text-right font-mono font-bold text-[#14F1D9]">
                        ₹{row.totalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {matrixRows.length > 0 && (
                <tfoot>
                  <tr className="bg-[#050816] border-t-2 border-gray-700 font-mono font-black text-white">
                    <td className="p-4 uppercase sticky left-0 bg-[#050816] z-10">Grand Total</td>
                    {displayedTerminals.map(t => {
                      const col = terminalColTotals[t.terminal_id] || { units: 0, amount: 0 };
                      return (
                        <React.Fragment key={t.terminal_id}>
                          <td className="p-4 text-right">{col.units.toLocaleString('en-IN')}</td>
                          <td className="p-4 text-right text-sky-300">
                            ₹{col.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                        </React.Fragment>
                      );
                    })}
                    <td className="p-4 text-right">{grandTotalUnits.toLocaleString('en-IN')}</td>
                    <td className="p-4 text-right text-[#14F1D9]">
                      ₹{grandTotalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
