import React, { useState, useEffect } from 'react';
import {
  BarChart3, Calendar, RefreshCw, CheckCircle2, AlertTriangle,
  Clock, HardDrive, FileText, Lock, ShieldCheck
} from 'lucide-react';
import {
  abstractSalesEngine,
  getKolkataToday,
  getKolkataThreeMonthsAgo,
  validateThreeMonthRange
} from '../../lib/abstractSalesEngine';

interface SalesAnalyticsDashboardProps {
  onOpenBackupModal?: () => void;
}

interface ActivityReportRow {
  activity_id: string;
  activity_name: string;
  sales_count: number;
  total_net_sales: number;
}

export const SalesAnalyticsDashboard: React.FC<SalesAnalyticsDashboardProps> = ({ onOpenBackupModal }) => {
  const todayKolkata = getKolkataToday();
  const minRollingDate = getKolkataThreeMonthsAgo();

  // Only two report options: 'today' (default) and 'custom'
  const [reportMode, setReportMode] = useState<'today' | 'custom'>('today');
  const [fromDate, setFromDate] = useState<string>(todayKolkata);
  const [toDate, setToDate] = useState<string>(todayKolkata);

  // Active applied range (only updated when Today's Sales is selected or Generate Report is clicked)
  const [appliedRange, setAppliedRange] = useState<{ start: string; end: string }>({
    start: todayKolkata,
    end: todayKolkata
  });

  const [rows, setRows] = useState<ActivityReportRow[]>([]);
  const [grandTotalSalesCount, setGrandTotalSalesCount] = useState<number>(0);
  const [grandTotalAmount, setGrandTotalAmount] = useState<number>(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>(() => abstractSalesEngine.getLastSyncedAt());
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSyncingNow, setIsSyncingNow] = useState<boolean>(false);
  const [isClosingSync, setIsClosingSync] = useState<boolean>(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const loadReport = async (start: string, end: string) => {
    setIsLoading(true);
    setValidationError(null);
    try {
      const res = await abstractSalesEngine.fetchOnlineAbstractReport(start, end);
      if (res.error) {
        setValidationError(res.error);
        setRows([]);
        setGrandTotalSalesCount(0);
        setGrandTotalAmount(0);
      } else {
        setRows(res.rows);
        setGrandTotalSalesCount(res.grandTotalSalesCount);
        setGrandTotalAmount(res.grandTotalAmount);
        if (res.lastSyncedAt) setLastSyncedAt(res.lastSyncedAt);
      }
    } finally {
      setIsLoading(false);
    }
  };

  // Load Today's Sales by default on mount
  useEffect(() => {
    loadReport(todayKolkata, todayKolkata);
  }, []);

  const handleSelectToday = () => {
    const today = getKolkataToday();
    setReportMode('today');
    setFromDate(today);
    setToDate(today);
    setAppliedRange({ start: today, end: today });
    loadReport(today, today);
  };

  const handleSelectCustomMode = () => {
    setReportMode('custom');
    setValidationError(null);
  };

  // Fetch custom date range ONLY when administrator clicks Generate Report
  const handleGenerateReport = () => {
    const check = validateThreeMonthRange(fromDate, toDate);
    if (!check.valid) {
      setValidationError(check.error || 'Invalid date range.');
      return;
    }
    setAppliedRange({ start: fromDate, end: toDate });
    loadReport(fromDate, toDate);
  };

  const handleSyncNow = async () => {
    setIsSyncingNow(true);
    setSyncMessage(null);
    try {
      const res = await abstractSalesEngine.syncChangedAbstracts(true);
      if (res.lastSyncedAt) setLastSyncedAt(res.lastSyncedAt);
      await loadReport(appliedRange.start, appliedRange.end);
      setSyncMessage(`Synced ${res.syncedCount} changed abstract record(s).`);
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
      await loadReport(appliedRange.start, appliedRange.end);
      setSyncMessage(`Daily closing sync complete (${res.syncedCount} record(s) synchronized).`);
    } finally {
      setIsClosingSync(false);
    }
  };

  const formattedLastSync = lastSyncedAt
    ? new Date(lastSyncedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
    : 'Not synced yet';

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-[#0B1120] text-white p-5 rounded-2xl border border-gray-800 shadow-xl flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <BarChart3 className="w-6 h-6 text-[#14F1D9]" />
            <h1 className="text-xl font-bold tracking-tight">Online Abstract Sales Dashboard</h1>
            <span className="bg-[#14F1D9]/20 text-[#14F1D9] border border-[#14F1D9]/30 text-xs px-2.5 py-0.5 rounded-full font-mono font-semibold">
              3-Month Cloud Retention
            </span>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Activity-wise abstract totals only (Asia/Kolkata). Detailed transactions are stored permanently in local SQLite.
          </p>
        </div>

        {/* Sync Controls & Last Synced Time */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="bg-[#050816] border border-gray-700/80 rounded-xl px-3 py-1.5 flex items-center gap-2 text-xs">
            <Clock className="w-3.5 h-3.5 text-[#14F1D9]" />
            <span className="text-gray-400">Last Synced:</span>
            <span className="font-mono font-semibold text-white">{formattedLastSync}</span>
          </div>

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
            title="Immediately synchronize daily closing abstract summaries"
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>{isClosingSync ? 'Closing Sync...' : 'Daily Closing Sync'}</span>
          </button>

          {onOpenBackupModal && (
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

      {/* Report Mode Selector: ONLY Today's Sales & Custom Date Range */}
      <div className="bg-[#0B1120] p-4 rounded-2xl border border-gray-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <button
            onClick={handleSelectToday}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
              reportMode === 'today'
                ? 'bg-[#14F1D9] text-black shadow-sm'
                : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
            }`}
          >
            Today&apos;s Sales
          </button>
          <button
            onClick={handleSelectCustomMode}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
              reportMode === 'custom'
                ? 'bg-[#14F1D9] text-black shadow-sm'
                : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
            }`}
          >
            Custom Date Range
          </button>
        </div>

        {reportMode === 'custom' && (
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-2 bg-[#050816] border border-gray-700 rounded-xl px-3 py-1.5 text-xs">
              <Calendar className="w-3.5 h-3.5 text-[#14F1D9]" />
              <span className="text-gray-400">From:</span>
              <input
                type="date"
                value={fromDate}
                min={minRollingDate}
                max={todayKolkata}
                onChange={e => {
                  setFromDate(e.target.value);
                  setValidationError(null);
                }}
                className="bg-transparent border-0 text-white text-xs font-mono focus:outline-none"
              />
              <span className="text-gray-500">To:</span>
              <input
                type="date"
                value={toDate}
                min={minRollingDate}
                max={todayKolkata}
                onChange={e => {
                  setToDate(e.target.value);
                  setValidationError(null);
                }}
                className="bg-transparent border-0 text-white text-xs font-mono focus:outline-none"
              />
            </div>

            <button
              onClick={handleGenerateReport}
              disabled={isLoading}
              className="bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs px-4 py-2 rounded-xl flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Generate Report</span>
            </button>
          </div>
        )}
      </div>

      {/* Rolling 3-Month Policy Notice & Feedback */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-400 px-1">
        <span className="flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 text-[#14F1D9]" />
          Rolling 3-month cloud window (IST): <strong className="text-gray-200 font-mono">{minRollingDate}</strong> to{' '}
          <strong className="text-gray-200 font-mono">{todayKolkata}</strong> • Auto-sync every 15 mins
        </span>
        {syncMessage && (
          <span className="flex items-center gap-1.5 text-emerald-400 font-medium">
            <CheckCircle2 className="w-3.5 h-3.5" />
            {syncMessage}
          </span>
        )}
      </div>

      {validationError && (
        <div className="bg-rose-950/50 border border-rose-500/40 text-rose-300 px-4 py-3 rounded-xl text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{validationError}</span>
        </div>
      )}

      {/* Grand Totals Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-5">
          <span className="text-[11px] font-mono uppercase text-gray-400 font-bold block">
            Grand Total Number of Sales
          </span>
          <span className="text-3xl font-black font-mono text-white mt-2 block">
            {grandTotalSalesCount.toLocaleString('en-IN')}
          </span>
          <span className="text-[11px] text-gray-500 font-mono mt-1 block">
            {appliedRange.start === appliedRange.end
              ? `Date: ${appliedRange.start}`
              : `${appliedRange.start} to ${appliedRange.end}`}
          </span>
        </div>

        <div className="bg-[#0B1120] border border-[#14F1D9]/30 rounded-2xl p-5">
          <span className="text-[11px] font-mono uppercase text-[#14F1D9] font-bold block">
            Grand Total Sales Amount
          </span>
          <span className="text-3xl font-black font-mono text-[#14F1D9] mt-2 block">
            ₹{grandTotalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </span>
          <span className="text-[11px] text-gray-500 font-mono mt-1 block">
            Combo packages included without double-counting
          </span>
        </div>

        <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-5">
          <span className="text-[11px] font-mono uppercase text-gray-400 font-bold block">
            Last Synchronized Time
          </span>
          <span className="text-lg font-bold font-mono text-emerald-400 mt-2 block">
            {formattedLastSync}
          </span>
          <span className="text-[11px] text-gray-500 font-mono mt-1 block">
            Asia/Kolkata (IST)
          </span>
        </div>
      </div>

      {/* Abstract Activity-Wise Sales Table */}
      <div className="bg-[#0B1120] border border-gray-800 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-800 flex items-center justify-between">
          <h2 className="text-sm font-bold text-white uppercase tracking-wider font-mono">
            Activity-Wise Abstract Sales
          </h2>
          <span className="text-xs text-gray-400 font-mono">{rows.length} Activity Row(s)</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="bg-[#050816] border-b border-gray-800 text-gray-400 font-mono uppercase">
                <th className="p-4">Activity Name</th>
                <th className="p-4 text-right">Number of Sales</th>
                <th className="p-4 text-right">Total Sales Amount (INR)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/80 font-mono">
              {isLoading ? (
                <tr>
                  <td colSpan={3} className="p-10 text-center text-gray-400">
                    Loading abstract sales summary...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={3} className="p-10 text-center text-gray-400">
                    No sales recorded for the selected date range.
                  </td>
                </tr>
              ) : (
                rows.map(row => (
                  <tr key={row.activity_id} className="hover:bg-white/[0.02] transition-colors">
                    <td className="p-4 font-sans font-semibold text-white text-sm">
                      {row.activity_name}
                    </td>
                    <td className="p-4 text-right text-gray-200 font-bold">
                      {row.sales_count.toLocaleString('en-IN')}
                    </td>
                    <td className="p-4 text-right text-[#14F1D9] font-bold">
                      ₹{row.total_net_sales.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot>
                <tr className="bg-[#050816] border-t-2 border-gray-700 font-mono font-black text-white">
                  <td className="p-4 uppercase">Grand Total</td>
                  <td className="p-4 text-right">{grandTotalSalesCount.toLocaleString('en-IN')}</td>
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
  );
};
