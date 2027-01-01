import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ShieldAlert,
  Power,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
  Trash2,
  Filter,
  Info,
  Clock,
} from 'lucide-react';
import type {
  RiskMonitorExitRuleMode,
  RiskMonitorStatePayload,
  RiskMonitorSnapshot,
  RiskMonitorHistoryRecord,
} from '../types/index.js';

const RULE_OPTIONS: Array<{
  value: RiskMonitorExitRuleMode;
  label: string;
  desc: string;
  isAutoClose: boolean;
}> = [
  {
    value: 'ALERT_ONLY',
    label: 'Option 1: Alert / Monitor Only (Recommended Safe Default)',
    desc: 'Sirf valid/invalid rules aur alert dikhata hai — koi automatic close order nahi bhejta.',
    isAutoClose: false,
  },
  {
    value: 'STRUCTURE_INVALIDATION',
    label: 'Option 2: Structure / Level Invalidation Close',
    desc: 'Closed candle par opposite CHOCH ya invalidation level break hone par reduce-only close bhejta hai.',
    isAutoClose: true,
  },
  {
    value: 'MULTI_INDICATOR_EXIT',
    label: 'Option 3: Multi-Indicator Trend Exit (3+ rules flipped)',
    desc: 'Jab 6 mein se 3+ existing rules (Supertrend, EMA20/50, MACD, Structure, Kalman, CVD) flip ho jayein.',
    isAutoClose: true,
  },
  {
    value: 'HIGH_NOISE_ENTROPY',
    label: 'Option 4: High-Noise Regime Exit (Shannon Entropy > 0.92)',
    desc: 'Closed candle par Shannon Entropy 0.92 se upar hone par reduce-only close bhejta hai.',
    isAutoClose: true,
  },
];

function formatDateTime(iso?: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

function formatPrice(val?: number | null): string {
  if (val === null || val === undefined || !Number.isFinite(val) || val <= 0) return '—';
  return val < 1 ? `$${val.toFixed(5)}` : `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

function formatPnlAmount(val?: number | null): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'Pending verification';
  const abs = Math.abs(val);
  const formatted = abs > 0 && abs < 1 ? abs.toFixed(4) : abs.toFixed(2);
  return `${val > 0 ? '+' : val < 0 ? '-' : ''}$${formatted}`;
}

function sourceLabel(src: RiskMonitorSnapshot['orderSource'] | RiskMonitorHistoryRecord['orderSource']): string {
  if (src === 'MANUAL_EXCHANGE') return 'Manual Delta Exchange';
  if (src === 'BOT_EXCHANGE') return 'Bot (Exchange Live)';
  return 'Bot (Virtual)';
}

export const LiveTradeRiskMonitorView: React.FC = () => {
  const [state, setState] = useState<RiskMonitorStatePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [expandedTradeIds, setExpandedTradeIds] = useState<Record<string, boolean>>({});

  // Separate History filters
  const [resultFilter, setResultFilter] = useState<'ALL' | 'PROFIT' | 'LOSS' | 'BREAK_EVEN'>('ALL');
  const [coinFilter, setCoinFilter] = useState<string>('');
  const [dateFilter, setDateFilter] = useState<string>('');

  const loadState = useCallback(async (forceRefresh = false) => {
    try {
      setLoading(true);
      const res = await fetch(`/api/risk-monitor${forceRefresh ? '?refresh=true' : ''}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setState({
        config: data.config,
        lastExchangeSyncAt: data.lastExchangeSyncAt,
        syncHealthy: Boolean(data.syncHealthy),
        freshnessWindowSeconds: data.freshnessWindowSeconds || 60,
        snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
        history: Array.isArray(data.history) ? data.history : [],
      });
      setErrorMsg('');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load Live Trade Risk Monitor');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadState(false);
    const timer = setInterval(() => loadState(false), 6000);
    return () => clearInterval(timer);
  }, [loadState]);

  const updateConfig = async (partial: { enabled?: boolean; exitRuleMode?: RiskMonitorExitRuleMode }) => {
    setActionBusy(true);
    try {
      const res = await fetch('/api/risk-monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save config');
      setState({
        config: data.config,
        lastExchangeSyncAt: data.lastExchangeSyncAt,
        syncHealthy: Boolean(data.syncHealthy),
        freshnessWindowSeconds: data.freshnessWindowSeconds || 60,
        snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
        history: Array.isArray(data.history) ? data.history : [],
      });
      setErrorMsg('');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Config update failed');
    } finally {
      setActionBusy(false);
    }
  };

  const toggleExclude = async (tradeId: string, currentlyExcluded: boolean) => {
    setActionBusy(true);
    try {
      const endpoint = currentlyExcluded ? '/api/risk-monitor/include' : '/api/risk-monitor/exclude';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tradeId }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Update failed');
      setState({
        config: data.config,
        lastExchangeSyncAt: data.lastExchangeSyncAt,
        syncHealthy: Boolean(data.syncHealthy),
        freshnessWindowSeconds: data.freshnessWindowSeconds || 60,
        snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
        history: Array.isArray(data.history) ? data.history : [],
      });
      setErrorMsg('');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update monitoring status');
    } finally {
      setActionBusy(false);
    }
  };

  const clearHistory = async () => {
    setActionBusy(true);
    try {
      const res = await fetch('/api/risk-monitor/history/clear', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setState((prev) => (prev ? { ...prev, history: [] } : prev));
      }
    } finally {
      setActionBusy(false);
    }
  };

  const filteredHistory = useMemo(() => {
    const items = state?.history || [];
    const coinQuery = coinFilter.trim().toUpperCase();
    return items.filter((h) => {
      if (resultFilter !== 'ALL' && h.result !== resultFilter) return false;
      if (coinQuery && !h.coin.toUpperCase().includes(coinQuery)) return false;
      if (dateFilter) {
        const entryDay = (h.entryAt || '').slice(0, 10);
        const exitDay = (h.exitAt || '').slice(0, 10);
        if (entryDay !== dateFilter && exitDay !== dateFilter) return false;
      }
      return true;
    });
  }, [state?.history, resultFilter, coinFilter, dateFilter]);

  const isEnabled = Boolean(state?.config?.enabled);
  const currentRule = state?.config?.exitRuleMode || 'ALERT_ONLY';
  const currentRuleMeta = RULE_OPTIONS.find((r) => r.value === currentRule) || RULE_OPTIONS[0];
  const snapshots = state?.snapshots || [];

  return (
    <div className="space-y-4">
      {/* Header & ON/OFF Control */}
      <div className="bg-[#0e131d] border border-zinc-800 rounded-lg p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-5 h-5 text-amber-400" />
              <h2 className="text-base font-bold text-zinc-100">Live Trade Risk Monitor</h2>
              <span
                className={`px-2 py-0.5 rounded text-[11px] font-bold border ${
                  isEnabled
                    ? 'bg-emerald-950/70 text-emerald-400 border-emerald-700'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-700'
                }`}
              >
                {isEnabled ? 'ON' : 'OFF'}
              </span>
              {state && (
                <span
                  className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${
                    state.syncHealthy
                      ? 'bg-cyan-950/60 text-cyan-300 border-cyan-800'
                      : 'bg-rose-950/70 text-rose-300 border-rose-800'
                  }`}
                >
                  {state.syncHealthy ? 'Exchange Sync Fresh' : 'Sync unavailable'}
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-400 mt-1">
              Separate monitoring engine. OFF hone par existing bot bilkul pehle ki tarah kaam karta hai. Existing strategy, Side Change, SL/TP aur Auto Close rules unchanged hain.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => loadState(true)}
              disabled={loading || actionBusy}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              onClick={() => updateConfig({ enabled: !isEnabled })}
              disabled={actionBusy}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-bold border transition-colors ${
                isEnabled
                  ? 'bg-rose-950/80 hover:bg-rose-900 text-rose-300 border-rose-700'
                  : 'bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border-emerald-700'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              {isEnabled ? 'Turn OFF' : 'Turn ON'}
            </button>
          </div>
        </div>

        {/* Exit Rule Selector & Sync Info */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 pt-2 border-t border-zinc-800/80">
          <div className="lg:col-span-2 space-y-1.5">
            <label className="text-[11px] font-semibold text-zinc-400 uppercase tracking-wider">
              Exit Rule Mode (Default: Option 1 Alert Only)
            </label>
            <select
              value={currentRule}
              disabled={actionBusy}
              onChange={(e) => updateConfig({ exitRuleMode: e.target.value as RiskMonitorExitRuleMode })}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-md px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-emerald-500"
            >
              {RULE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-zinc-400 flex items-start gap-1.5">
              {currentRuleMeta.isAutoClose ? (
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              ) : (
                <Info className="w-3.5 h-3.5 text-cyan-400 shrink-0 mt-0.5" />
              )}
              <span>{currentRuleMeta.desc}</span>
            </p>
          </div>

          <div className="bg-zinc-950/70 border border-zinc-800 rounded-md p-3 text-xs space-y-1.5">
            <div className="flex items-center gap-1.5 text-zinc-400">
              <Clock className="w-3.5 h-3.5" />
              <span className="font-semibold">Last Exchange Sync</span>
            </div>
            <div className="text-zinc-200 font-mono text-[11px]">
              {formatDateTime(state?.lastExchangeSyncAt)}
            </div>
            <div className="text-[11px] text-zinc-500">
              Freshness window: <span className="text-zinc-300">{state?.freshnessWindowSeconds || 60}s</span> (unchanged existing setting). Sync fail hone par status <span className="text-rose-300">Sync unavailable</span> dikhega aur close pause rahega.
            </div>
          </div>
        </div>

        {/* Delta Exchange Netting Limitation Notice */}
        <div className="bg-amber-950/20 border border-amber-900/50 rounded-md px-3 py-2 text-[11px] text-amber-200/90 flex items-start gap-2">
          <Info className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <span>
            <strong>Delta Exchange API note:</strong> Multiple filled orders on the same coin merge into one net position per <code className="text-amber-300">product_id</code>. Closing uses <code className="text-amber-300">reduce_only</code> against the net position; individual filled orders cannot be closed separately by order ID.
          </span>
        </div>

        {errorMsg && (
          <div className="bg-rose-950/50 border border-rose-800 rounded-md px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}
      </div>

      {/* Live Monitoring Positions List */}
      <div className="bg-[#0e131d] border border-zinc-800 rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-zinc-100">
            Monitored Open Positions ({isEnabled ? snapshots.length : 0})
          </h3>
          <span className="text-[11px] text-zinc-500">
            Remove karne se trade close nahi hoga — SL/TP/Auto Close normal chalta rahega.
          </span>
        </div>

        {!isEnabled ? (
          <div className="border border-dashed border-zinc-800 rounded-md p-6 text-center text-xs text-zinc-400">
            Live Trade Risk Monitor abhi <strong>OFF</strong> hai. Existing bot bilkul normal chal raha hai. Monitoring start karne ke liye upar <strong>Turn ON</strong> dabayein.
          </div>
        ) : snapshots.length === 0 ? (
          <div className="border border-dashed border-zinc-800 rounded-md p-6 text-center text-xs text-zinc-400">
            Abhi koi open position nahi hai.
          </div>
        ) : (
          <div className="space-y-3">
            {snapshots.map((snap) => {
              const isExpanded = Boolean(expandedTradeIds[snap.tradeId]);
              const isProfit = snap.unrealizedPnl !== null && snap.unrealizedPnl > 0;
              const isLoss = snap.unrealizedPnl !== null && snap.unrealizedPnl < 0;

              return (
                <div
                  key={snap.tradeId}
                  className={`border rounded-lg p-3.5 space-y-3 ${
                    snap.monitoringStatus === 'SYNC_UNAVAILABLE'
                      ? 'bg-rose-950/15 border-rose-800/70'
                      : snap.monitoringStatus === 'EXCLUDED'
                      ? 'bg-zinc-950/60 border-zinc-800 opacity-75'
                      : snap.setupValidity === 'INVALID'
                      ? 'bg-rose-950/10 border-rose-800/50'
                      : 'bg-zinc-950/60 border-zinc-800'
                  }`}
                >
                  {/* Top Summary Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-zinc-100">{snap.coin}</span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-zinc-800 text-zinc-300 border border-zinc-700">
                        {sourceLabel(snap.orderSource)}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                          snap.actualSide === 'BUY'
                            ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                            : 'bg-rose-950 text-rose-300 border-rose-800'
                        }`}
                      >
                        Actual: {snap.actualSide}
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-900 text-zinc-300 border border-zinc-700">
                        Original: {snap.originalSetupSide}
                      </span>
                      {snap.sideChangeApplied && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-950 text-purple-300 border border-purple-800">
                          Side Change ON
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                          snap.setupValidity === 'VALID'
                            ? 'bg-emerald-950/60 text-emerald-400 border-emerald-800'
                            : snap.setupValidity === 'INVALID'
                            ? 'bg-rose-950/70 text-rose-400 border-rose-800'
                            : 'bg-amber-950/60 text-amber-300 border-amber-800'
                        }`}
                      >
                        Setup: {snap.setupValidity}
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-zinc-900 text-cyan-300 border border-zinc-700">
                        {snap.monitoringStatus === 'SYNC_UNAVAILABLE'
                          ? 'Sync unavailable'
                          : snap.monitoringStatus}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => toggleExclude(snap.tradeId, snap.isExcluded)}
                        disabled={actionBusy}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700"
                        title="Monitoring se hatane se trade close nahi hoga"
                      >
                        {snap.isExcluded ? <Eye className="w-3.5 h-3.5 text-emerald-400" /> : <EyeOff className="w-3.5 h-3.5 text-amber-400" />}
                        {snap.isExcluded ? 'Re-add to Monitor' : 'Remove from Monitor'}
                      </button>
                      <button
                        onClick={() =>
                          setExpandedTradeIds((prev) => ({ ...prev, [snap.tradeId]: !isExpanded }))
                        }
                        className="flex items-center gap-1 px-2 py-1 rounded text-[11px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-700"
                      >
                        {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        Rules ({snap.validRulesCount}✓ / {snap.invalidRulesCount}✗)
                      </button>
                    </div>
                  </div>

                  {/* Metrics Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2 text-xs">
                    <div className="bg-zinc-900/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-500">Entry / Trigger</div>
                      <div className="font-mono text-zinc-200">{formatPrice(snap.entryPrice)}</div>
                      <div className="text-[10px] text-zinc-500">
                        Trig: {snap.triggerPrice ? formatPrice(snap.triggerPrice) : 'Unavailable'}
                      </div>
                    </div>
                    <div className="bg-zinc-900/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-500">Current Price</div>
                      <div className="font-mono text-zinc-100">{formatPrice(snap.currentPrice)}</div>
                      <div className="text-[10px] text-zinc-400">
                        Dist: {snap.distanceFromTriggerPercent !== null ? `${snap.distanceFromTriggerPercent >= 0 ? '+' : ''}${snap.distanceFromTriggerPercent}%` : '—'}
                      </div>
                    </div>
                    <div className="bg-zinc-900/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-500">Quantity</div>
                      <div className="font-mono text-zinc-200">{snap.quantity}</div>
                      <div className="text-[10px] text-zinc-500">TF: {snap.timeframe}</div>
                    </div>
                    <div className="bg-zinc-900/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-500">Unrealized PnL</div>
                      {snap.monitoringStatus === 'SYNC_UNAVAILABLE' ? (
                        <div className="text-rose-300 font-semibold text-[11px]">Sync unavailable</div>
                      ) : !snap.pnlVerified ? (
                        <div className="text-amber-300 font-semibold text-[11px]">Pending verification</div>
                      ) : (
                        <>
                          <div className={`font-mono font-bold ${isProfit ? 'text-emerald-400' : isLoss ? 'text-rose-400' : 'text-zinc-300'}`}>
                            {formatPnlAmount(snap.unrealizedPnl)}
                          </div>
                          <div className={`text-[10px] font-mono ${isProfit ? 'text-emerald-400' : isLoss ? 'text-rose-400' : 'text-zinc-400'}`}>
                            {snap.pnlPercent !== null ? `${snap.pnlPercent >= 0 ? '+' : ''}${snap.pnlPercent}%` : 'Pending verification'}
                          </div>
                        </>
                      )}
                    </div>
                    <div className="bg-zinc-900/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-500">SL / TP</div>
                      <div className="font-mono text-[11px] text-zinc-200">
                        SL: {formatPrice(snap.slPrice)} | TP: {formatPrice(snap.tpPrice)}
                      </div>
                      <div className={`text-[10px] ${snap.tpSlVerifiedOnExchange ? 'text-emerald-400' : 'text-amber-400'}`}>
                        {snap.tpSlVerifiedOnExchange ? 'Verified' : 'Unverified / none'}
                      </div>
                    </div>
                    <div className="bg-zinc-900/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-500">Invalidation</div>
                      <div className="font-mono text-[11px] text-zinc-200">
                        {formatPrice(snap.invalidationLevel)}
                      </div>
                      <div className="text-[10px] text-zinc-500 truncate" title={snap.exitRuleTriggerLevel}>
                        {snap.exitRuleLabel.split(':')[0]}
                      </div>
                    </div>
                  </div>

                  {/* Observations */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
                    <div className="bg-zinc-900/40 border border-zinc-800/80 rounded p-2 text-zinc-300">
                      <strong className="text-zinc-400">Pullback / Trend: </strong>
                      {isLoss ? snap.pullbackStatus : snap.trendStatus}
                      <div className="text-[10px] text-zinc-500 mt-0.5">{snap.uncertainEstimateNote}</div>
                    </div>
                    <div className="bg-zinc-900/40 border border-zinc-800/80 rounded p-2 text-zinc-300">
                      <strong className="text-zinc-400">PnL % Basis: </strong>
                      {snap.pnlPercentBasis}
                      <div className="text-[10px] text-zinc-500 mt-0.5">{snap.slTpNote}</div>
                    </div>
                  </div>

                  {snap.closeReason && (
                    <div className="text-[11px] text-amber-300 bg-amber-950/25 border border-amber-900/40 rounded px-2.5 py-1.5">
                      <strong>Status Note:</strong> {snap.closeReason}
                    </div>
                  )}

                  {/* Expanded Rule Breakdown */}
                  {isExpanded && (
                    <div className="pt-2 border-t border-zinc-800/80 space-y-2">
                      <div className="text-[11px] text-zinc-400">
                        <strong>Current Live Analysis</strong>
                        {!snap.originalSetupAvailable && ' (NOT original setup — Original setup unavailable)'}:
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                        {snap.ruleChecks.map((rule) => (
                          <div
                            key={rule.name}
                            className="bg-zinc-900/70 border border-zinc-800 rounded p-2 text-[11px] space-y-0.5"
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-semibold text-zinc-200">{rule.name}</span>
                              {rule.status === 'VALID' ? (
                                <span className="flex items-center gap-0.5 text-emerald-400 font-bold text-[10px]">
                                  <CheckCircle2 className="w-3 h-3" /> VALID
                                </span>
                              ) : rule.status === 'INVALID' ? (
                                <span className="flex items-center gap-0.5 text-rose-400 font-bold text-[10px]">
                                  <XCircle className="w-3 h-3" /> INVALID
                                </span>
                              ) : (
                                <span className="text-zinc-400 font-bold text-[10px]">NEUTRAL</span>
                              )}
                            </div>
                            <div className="font-mono text-[10px] text-zinc-300">{rule.value}</div>
                            <div className="text-[10px] text-zinc-500">{rule.detail}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Separate Trade History Section */}
      <div className="bg-[#0e131d] border border-zinc-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-zinc-100">
              Live Trade Risk Monitor History ({filteredHistory.length})
            </h3>
            <p className="text-[11px] text-zinc-500">
              Sirf wahi trades save hote hain jo <strong>Live Trade Risk Monitor</strong> ne actually close kiye hon. External/SL/TP/Auto Close trades yahan credit nahi hote.
            </p>
          </div>
          {(state?.history?.length || 0) > 0 && (
            <button
              onClick={clearHistory}
              disabled={actionBusy}
              className="flex items-center gap-1 px-2.5 py-1 rounded text-xs bg-zinc-900 hover:bg-rose-950/60 text-zinc-300 hover:text-rose-300 border border-zinc-700"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear History
            </button>
          )}
        </div>

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2 bg-zinc-950/60 border border-zinc-800 rounded-md p-2.5">
          <div className="flex items-center gap-1 text-xs text-zinc-400 mr-1">
            <Filter className="w-3.5 h-3.5" />
            <span>Filter:</span>
          </div>
          {(['ALL', 'PROFIT', 'LOSS', 'BREAK_EVEN'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => setResultFilter(mode)}
              className={`px-2.5 py-1 rounded text-[11px] font-semibold border ${
                resultFilter === mode
                  ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                  : 'bg-zinc-900 text-zinc-400 border-zinc-700 hover:text-zinc-200'
              }`}
            >
              {mode === 'BREAK_EVEN' ? 'Break-even' : mode === 'ALL' ? 'All' : mode === 'PROFIT' ? 'Profit' : 'Loss'}
            </button>
          ))}
          <input
            type="text"
            value={coinFilter}
            onChange={(e) => setCoinFilter(e.target.value)}
            placeholder="Filter coin (e.g. BTC)"
            className="bg-zinc-900 border border-zinc-700 rounded px-2.5 py-1 text-xs text-zinc-200 placeholder-zinc-500 w-36"
          />
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className="bg-zinc-900 border border-zinc-700 rounded px-2.5 py-1 text-xs text-zinc-200"
          />
          {(coinFilter || dateFilter || resultFilter !== 'ALL') && (
            <button
              onClick={() => {
                setResultFilter('ALL');
                setCoinFilter('');
                setDateFilter('');
              }}
              className="text-[11px] text-cyan-400 hover:underline px-1"
            >
              Reset
            </button>
          )}
        </div>

        {/* History Table */}
        <div className="overflow-x-auto border border-zinc-800 rounded-md">
          <table className="w-full text-left text-xs min-w-[980px]">
            <thead className="bg-zinc-900/90 text-zinc-400 text-[11px] uppercase">
              <tr>
                <th className="px-3 py-2">Coin / ID</th>
                <th className="px-3 py-2">Source</th>
                <th className="px-3 py-2">Orig / Actual</th>
                <th className="px-3 py-2">Entry / Exit Time</th>
                <th className="px-3 py-2">Entry / Exit Price</th>
                <th className="px-3 py-2">Qty / Fees</th>
                <th className="px-3 py-2">Net Realized PnL</th>
                <th className="px-3 py-2">Close Reason & Rule</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/80 bg-zinc-950/40">
              {filteredHistory.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-zinc-500">
                    No matching Risk Monitor closed trades yet.
                  </td>
                </tr>
              ) : (
                filteredHistory.map((h) => (
                  <tr key={h.id} className="hover:bg-zinc-900/50">
                    <td className="px-3 py-2">
                      <div className="font-bold text-zinc-100">{h.coin}</div>
                      <div className="text-[10px] text-zinc-500 font-mono">{h.orderId || h.tradeId}</div>
                    </td>
                    <td className="px-3 py-2 text-[11px] text-zinc-300">{sourceLabel(h.orderSource)}</td>
                    <td className="px-3 py-2 text-[11px]">
                      <div className="text-zinc-400">{h.originalSetupSide}</div>
                      <div className={h.actualSide === 'BUY' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                        {h.actualSide} {h.sideChangeApplied ? '(SC ON)' : ''}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-[10px] font-mono text-zinc-300">
                      <div>IN: {formatDateTime(h.entryAt)}</div>
                      <div>OUT: {formatDateTime(h.exitAt)}</div>
                    </td>
                    <td className="px-3 py-2 text-[11px] font-mono text-zinc-200">
                      <div>{formatPrice(h.entryPrice)}</div>
                      <div className="text-zinc-400">{formatPrice(h.exitPrice)}</div>
                    </td>
                    <td className="px-3 py-2 text-[11px] font-mono text-zinc-300">
                      <div>Qty: {h.quantity}</div>
                      <div className="text-zinc-500">Fee: ${h.fees.toFixed(4)}</div>
                    </td>
                    <td className="px-3 py-2">
                      {!h.pnlVerified || h.result === 'PENDING_VERIFICATION' ? (
                        <span className="text-amber-300 text-[11px] font-semibold">Pending verification</span>
                      ) : (
                        <>
                          <div
                            className={`font-mono font-bold ${
                              h.result === 'PROFIT'
                                ? 'text-emerald-400'
                                : h.result === 'LOSS'
                                ? 'text-rose-400'
                                : 'text-zinc-300'
                            }`}
                          >
                            {formatPnlAmount(h.realizedNetPnl)}
                          </div>
                          <div className="text-[10px] font-mono text-zinc-400">
                            {h.pnlPercent !== null ? `${h.pnlPercent >= 0 ? '+' : ''}${h.pnlPercent}%` : 'Pending verification'}
                          </div>
                          <div className="text-[9px] text-zinc-500">{h.pnlPercentBasis}</div>
                        </>
                      )}
                    </td>
                    <td className="px-3 py-2 text-[11px]">
                      <div className="font-semibold text-amber-300">{h.closeReason}</div>
                      <div className="text-[10px] text-zinc-400 max-w-xs">{h.exactRuleTriggered}</div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
