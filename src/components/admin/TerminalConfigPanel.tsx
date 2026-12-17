import React, { useState, useEffect } from 'react';
import {
  Server, Hash, Cloud, CloudOff, CheckCircle2, AlertTriangle,
  RefreshCw, ShieldAlert, Save, Clock
} from 'lucide-react';
import {
  TerminalConfig,
  fetchTerminalConfig,
  saveTerminalConfig,
  reconcileInvoiceSequence
} from '../../lib/terminalConfig';
import { abstractSalesEngine } from '../../lib/abstractSalesEngine';

const TERMINAL_PRESETS = [
  { label: 'Terminal 1', id: 'TERM-1', start: 1000001, end: 1999999 },
  { label: 'Terminal 2', id: 'TERM-2', start: 2000001, end: 2999999 },
  { label: 'Terminal 3', id: 'TERM-3', start: 3000001, end: 3999999 },
  { label: 'Terminal 4', id: 'TERM-4', start: 4000001, end: 4999999 },
  { label: 'Terminal 5', id: 'TERM-5', start: 5000001, end: 5999999 }
];

export const TerminalConfigPanel: React.FC = () => {
  const [config, setConfig] = useState<TerminalConfig | null>(null);
  const [terminalId, setTerminalId] = useState('');
  const [terminalName, setTerminalName] = useState('');
  const [invoiceStart, setInvoiceStart] = useState(1000001);
  const [invoiceEnd, setInvoiceEnd] = useState(1999999);
  const [currentInvoiceSeq, setCurrentInvoiceSeq] = useState(1000000);
  const [cloudReportingEnabled, setCloudReportingEnabled] = useState(true);
  const [heartbeatMinutes, setHeartbeatMinutes] = useState(5);
  const [reconcileSeqInput, setReconcileSeqInput] = useState(1000000);

  const [isSaving, setIsSaving] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [status, setStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadConfig = async () => {
    const cfg = await fetchTerminalConfig();
    setConfig(cfg);
    setTerminalId(cfg.terminalId);
    setTerminalName(cfg.terminalName);
    setInvoiceStart(cfg.invoiceStart);
    setInvoiceEnd(cfg.invoiceEnd);
    setCurrentInvoiceSeq(cfg.currentInvoiceSeq);
    setCloudReportingEnabled(cfg.cloudReportingEnabled);
    setHeartbeatMinutes(cfg.heartbeatIntervalMinutes || 5);
    setReconcileSeqInput(Math.max(cfg.currentInvoiceSeq, cfg.maxRecordedInvoiceInRange || cfg.currentInvoiceSeq));
  };

  useEffect(() => {
    loadConfig();
  }, []);

  const handleApplyPreset = (p: (typeof TERMINAL_PRESETS)[number]) => {
    setTerminalId(p.id);
    setTerminalName(`Counter ${p.label}`);
    setInvoiceStart(p.start);
    setInvoiceEnd(p.end);
    if (currentInvoiceSeq < p.start - 1 || currentInvoiceSeq > p.end) {
      setCurrentInvoiceSeq(p.start - 1);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setStatus(null);
    try {
      const res = await saveTerminalConfig({
        terminalId: terminalId.trim(),
        terminalName: terminalName.trim(),
        invoiceStart: Number(invoiceStart),
        invoiceEnd: Number(invoiceEnd),
        currentInvoiceSeq: Number(currentInvoiceSeq),
        cloudReportingEnabled,
        heartbeatIntervalMinutes: Number(heartbeatMinutes)
      });
      if (res.success && res.config) {
        setConfig(res.config);
        setStatus({ type: 'success', text: 'Terminal configuration saved to local SQLite.' });
      } else {
        setStatus({ type: 'error', text: res.message || 'Failed to save configuration.' });
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleReconcile = async () => {
    setIsSaving(true);
    setStatus(null);
    try {
      const res = await reconcileInvoiceSequence(Number(reconcileSeqInput));
      if (res.success && res.config) {
        setConfig(res.config);
        setCurrentInvoiceSeq(res.config.currentInvoiceSeq);
        setStatus({ type: 'success', text: 'Invoice sequence reconciled. New invoices are now enabled.' });
      } else {
        setStatus({ type: 'error', text: res.message || 'Reconciliation failed.' });
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleTestCloudSync = async () => {
    setIsSyncing(true);
    setStatus(null);
    try {
      const res = await abstractSalesEngine.syncChangedAbstracts(true);
      await loadConfig();
      setStatus({
        type: 'success',
        text: `Cloud reporting sync finished (${res.syncedCount} summary record(s) pushed).`
      });
    } catch (err: any) {
      setStatus({ type: 'error', text: err?.message || 'Cloud sync failed.' });
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Server className="w-5 h-5 text-[#14F1D9]" />
            <h2 className="text-lg font-bold text-white">Terminal Configuration &amp; Independent Invoice Series</h2>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Each counter terminal operates independently with its own local SQLite database, non-overlapping numerical invoice range, and cloud summary sync.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs bg-[#050816] border border-gray-700 px-3 py-2 rounded-xl">
          <Clock className="w-3.5 h-3.5 text-[#14F1D9]" />
          <span className="text-gray-400">Last Sync:</span>
          <span className="font-mono text-white">
            {config?.lastSuccessfulSyncAt
              ? new Date(config.lastSuccessfulSyncAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
              : 'Never'}
          </span>
        </div>
      </div>

      {/* Backup Restore Sequence Reconciliation Alert */}
      {config?.needsSeqReconciliation && (
        <div className="bg-amber-950/50 border border-amber-500/60 rounded-2xl p-5 space-y-3">
          <div className="flex items-center gap-2 text-amber-300 font-bold text-sm">
            <ShieldAlert className="w-5 h-5" />
            <span>Action Required: Reconcile Invoice Sequence After Backup Restore</span>
          </div>
          <p className="text-xs text-amber-200/90">
            This terminal was restored from a backup. Confirm the last issued invoice number before issuing new invoices to prevent duplicate invoice numbers.
            {config.maxRecordedInvoiceInRange ? ` Highest recorded in ledger: ${config.maxRecordedInvoiceInRange}.` : ''}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="number"
              value={reconcileSeqInput}
              onChange={e => setReconcileSeqInput(Number(e.target.value))}
              className="bg-[#050816] border border-amber-500/50 text-white rounded-xl px-3 py-2 text-sm font-mono w-48"
            />
            <button
              type="button"
              onClick={handleReconcile}
              disabled={isSaving}
              className="bg-amber-400 hover:bg-amber-300 text-black font-bold text-xs px-4 py-2 rounded-xl cursor-pointer"
            >
              Confirm &amp; Unlock Invoicing
            </button>
          </div>
        </div>
      )}

      {/* Range Warning / Exhaustion Alerts */}
      {config?.rangeExhausted && (
        <div className="bg-red-950/50 border border-red-500/60 rounded-2xl p-4 flex items-center gap-3 text-red-300 text-xs">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span>
            <strong>Invoice Range Exhausted!</strong> Allocate a new non-overlapping range below. This terminal will not enter another terminal&apos;s range.
          </span>
        </div>
      )}
      {config?.rangeWarning && !config?.rangeExhausted && (
        <div className="bg-amber-950/40 border border-amber-500/50 rounded-2xl p-4 flex items-center gap-3 text-amber-300 text-xs">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span>
            <strong>Low Invoice Range Warning:</strong> Only {config.remainingInvoices.toLocaleString('en-IN')} invoice numbers remaining in the allocated range.
          </span>
        </div>
      )}

      {status && (
        <div
          className={`p-4 rounded-xl border flex items-center gap-2 text-xs ${
            status.type === 'success'
              ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300'
              : 'bg-red-950/40 border-red-500/40 text-red-300'
          }`}
        >
          {status.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
          <span>{status.text}</span>
        </div>
      )}

      {/* Quick Presets */}
      <div className="bg-[#0B1120] border border-gray-800 rounded-2xl p-4">
        <div className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3">
          Quick Non-Overlapping Terminal Presets
        </div>
        <div className="flex flex-wrap gap-2">
          {TERMINAL_PRESETS.map(p => (
            <button
              key={p.id}
              type="button"
              onClick={() => handleApplyPreset(p)}
              className={`px-3 py-1.5 rounded-xl text-xs font-mono border transition cursor-pointer ${
                terminalId === p.id
                  ? 'bg-[#14F1D9]/20 border-[#14F1D9] text-[#14F1D9]'
                  : 'bg-[#050816] border-gray-700 text-gray-300 hover:border-gray-500'
              }`}
            >
              {p.label}: {p.start.toLocaleString('en-IN')} – {p.end.toLocaleString('en-IN')}
            </button>
          ))}
        </div>
      </div>

      {/* Main Settings Form */}
      <form onSubmit={handleSave} className="bg-[#0B1120] border border-gray-800 rounded-2xl p-6 space-y-5">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div>
            <label className="block text-xs font-semibold text-gray-400 mb-1.5">Terminal ID (Permanent Unique ID)</label>
            <input
              type="text"
              value={terminalId}
              onChange={e => setTerminalId(e.target.value)}
              required
              className="w-full bg-[#050816] border border-gray-700 rounded-xl px-3.5 py-2.5 text-sm font-mono text-white"
              placeholder="e.g., TERM-1"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-400 mb-1.5">Terminal Display Name</label>
            <input
              type="text"
              value={terminalName}
              onChange={e => setTerminalName(e.target.value)}
              required
              className="w-full bg-[#050816] border border-gray-700 rounded-xl px-3.5 py-2.5 text-sm text-white"
              placeholder="e.g., Main Gate Counter 1"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-400 mb-1.5">Invoice Starting Number</label>
            <input
              type="number"
              value={invoiceStart}
              onChange={e => setInvoiceStart(Number(e.target.value))}
              required
              className="w-full bg-[#050816] border border-gray-700 rounded-xl px-3.5 py-2.5 text-sm font-mono text-white"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-400 mb-1.5">Invoice Ending Number</label>
            <input
              type="number"
              value={invoiceEnd}
              onChange={e => setInvoiceEnd(Number(e.target.value))}
              required
              className="w-full bg-[#050816] border border-gray-700 rounded-xl px-3.5 py-2.5 text-sm font-mono text-white"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-400 mb-1.5">Current Invoice Sequence (Last Issued)</label>
            <div className="relative">
              <Hash className="w-4 h-4 text-gray-500 absolute left-3 top-3" />
              <input
                type="number"
                value={currentInvoiceSeq}
                onChange={e => setCurrentInvoiceSeq(Number(e.target.value))}
                required
                className="w-full bg-[#050816] border border-gray-700 rounded-xl pl-9 pr-3.5 py-2.5 text-sm font-mono text-white"
              />
            </div>
            <p className="text-[11px] text-gray-500 mt-1">
              Next invoice to be issued: <span className="font-mono text-[#14F1D9]">{currentInvoiceSeq + 1}</span>
            </p>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-400 mb-1.5">Heartbeat Interval (Minutes)</label>
            <input
              type="number"
              min={1}
              max={60}
              value={heartbeatMinutes}
              onChange={e => setHeartbeatMinutes(Number(e.target.value))}
              className="w-full bg-[#050816] border border-gray-700 rounded-xl px-3.5 py-2.5 text-sm font-mono text-white"
            />
          </div>
        </div>

        {/* Cloud Reporting Toggle */}
        <div className="bg-[#050816] border border-gray-800 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {cloudReportingEnabled ? (
              <Cloud className="w-5 h-5 text-[#14F1D9]" />
            ) : (
              <CloudOff className="w-5 h-5 text-gray-500" />
            )}
            <div>
              <div className="text-sm font-bold text-white">Cloud Sales Abstract Reporting</div>
              <div className="text-xs text-gray-400">
                Uploads only summarized sales totals to Supabase every 30s. Local counter ticketing always works offline.
              </div>
            </div>
          </div>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={cloudReportingEnabled}
              onChange={e => setCloudReportingEnabled(e.target.checked)}
              className="w-4 h-4 accent-[#14F1D9]"
            />
            <span className="text-xs font-bold text-white">{cloudReportingEnabled ? 'Enabled' : 'Disabled'}</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          <button
            type="submit"
            disabled={isSaving}
            className="bg-[#14F1D9] hover:bg-white text-black font-bold text-xs px-5 py-2.5 rounded-xl flex items-center gap-2 cursor-pointer disabled:opacity-60"
          >
            <Save className="w-4 h-4" />
            <span>{isSaving ? 'Saving...' : 'Save Terminal Configuration'}</span>
          </button>

          <button
            type="button"
            onClick={handleTestCloudSync}
            disabled={isSyncing || !cloudReportingEnabled}
            className="bg-gray-800 hover:bg-gray-700 text-white border border-gray-700 font-bold text-xs px-4 py-2.5 rounded-xl flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
            <span>{isSyncing ? 'Syncing...' : 'Sync Summaries Now'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
