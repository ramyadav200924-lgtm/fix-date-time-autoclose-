import { computeAllIndicators, type Candle } from '../analysis/indicators.js';
import {
  calculateKalmanFilter,
  calculateShannonEntropy,
  computeCandleCvdAndAbsorption,
  computeVolumeProfile,
} from '../analysis/quantEngine.js';
import type { BotDatabase } from '../database/db.js';
import type { DeltaExchangeClient } from '../exchange/deltaClient.js';
import type { OrderManager } from '../orders/orderManager.js';
import type {
  DeltaProduct,
  FutureSetup,
  RiskMonitorConfig,
  RiskMonitorExitRuleMode,
  RiskMonitorHistoryRecord,
  RiskMonitorRuleCheck,
  RiskMonitorSnapshot,
  TradeRecord,
} from '../../src/types/index.js';

export interface RiskMonitorEvalContext {
  syncHealthy: boolean;
  lastExchangeSyncAt: string | null;
  freshnessWindowSeconds: number;
  livePrices?: Map<string, number>;
  products?: DeltaProduct[];
  candlesByTradeId?: Map<string, Candle[]>;
  client: DeltaExchangeClient;
  openExchangeOrders?: any[];
  onTradeClosed?: (closedTrade: TradeRecord, exactRule: string) => void;
}

const NETTING_NOTE =
  'Delta Exchange margined API aggregates multiple filled orders on the same coin into one net position per product_id. Individual filled orders cannot be closed separately; closing uses reduce-only against the net position.';

const UNCERTAIN_NOTE =
  'Rule-based live observation only. Future profit or loss is uncertain and cannot be guaranteed.';

function roundPnl(raw: number): number {
  if (!Number.isFinite(raw) || raw === 0) return 0;
  return Math.abs(raw) < 1 ? Math.round(raw * 10000) / 10000 : Math.round(raw * 100) / 100;
}

function getExitRuleLabel(mode: RiskMonitorExitRuleMode): string {
  switch (mode) {
    case 'STRUCTURE_INVALIDATION':
      return 'Option 2: Structure / Level Invalidation Close (closed candle)';
    case 'MULTI_INDICATOR_EXIT':
      return 'Option 3: Multi-Indicator Trend Exit (3+ rules flipped)';
    case 'HIGH_NOISE_ENTROPY':
      return 'Option 4: High-Noise Regime Exit (Shannon Entropy > 0.92)';
    case 'ALERT_ONLY':
    default:
      return 'Option 1: Alert / Monitor Only (no auto close)';
  }
}

function normalizeTimeframeToResolution(tf?: string): string {
  const clean = String(tf || '15m').toLowerCase();
  if (clean === '1d') return '1D';
  if (clean === '4h') return '240';
  if (clean === '1h') return '60';
  if (clean === '30m') return '30';
  return '15';
}

export class LiveTradeRiskMonitor {
  private db: BotDatabase;
  private orderManager: OrderManager;
  private inFlightMonitorCloses = new Set<string>();
  private lastSnapshots = new Map<string, RiskMonitorSnapshot>();
  private candleCache = new Map<string, { candles: Candle[]; fetchedAt: number }>();
  private readonly CANDLE_CACHE_TTL_MS = 45 * 1000;

  constructor(db: BotDatabase, orderManager: OrderManager) {
    this.db = db;
    this.orderManager = orderManager;
  }

  public getConfig(): RiskMonitorConfig {
    return this.db.getRiskMonitorConfig();
  }

  public updateConfig(partial: Partial<RiskMonitorConfig>): RiskMonitorConfig {
    return this.db.updateRiskMonitorConfig(partial);
  }

  public excludePosition(tradeId: string): RiskMonitorConfig {
    const clean = String(tradeId || '').trim();
    const cfg = this.db.getRiskMonitorConfig();
    if (!clean) return cfg;
    const nextIds = Array.from(new Set([...cfg.excludedTradeIds, clean]));
    return this.db.updateRiskMonitorConfig({ excludedTradeIds: nextIds });
  }

  public includePosition(tradeId: string): RiskMonitorConfig {
    const clean = String(tradeId || '').trim();
    const cfg = this.db.getRiskMonitorConfig();
    if (!clean) return cfg;
    return this.db.updateRiskMonitorConfig({
      excludedTradeIds: cfg.excludedTradeIds.filter((id) => id !== clean),
    });
  }

  public getSnapshots(): RiskMonitorSnapshot[] {
    return Array.from(this.lastSnapshots.values());
  }

  public getHistory(): RiskMonitorHistoryRecord[] {
    return this.db.getRiskMonitorHistory();
  }

  public clearHistory(): void {
    this.db.clearRiskMonitorHistory();
  }

  private resolveOrderSource(trade: TradeRecord, setup?: FutureSetup): RiskMonitorSnapshot['orderSource'] {
    const isExchange =
      trade.executionType === 'EXCHANGE_LIVE' ||
      Boolean(trade.isExchange) ||
      String(trade.orderId || '').startsWith('DELTA_POS_');
    if (!isExchange) return 'BOT_VIRTUAL';

    const looksManual =
      (!setup && String(trade.setupId || '').startsWith('SETUP_EXCH_')) ||
      trade.strategy === 'Delta Exchange Live Order' ||
      (!setup && !trade.quantProof && !trade.normalSetupSnapshot);

    return looksManual ? 'MANUAL_EXCHANGE' : 'BOT_EXCHANGE';
  }

  private detectTpSlVerification(
    trade: TradeRecord,
    orderSource: RiskMonitorSnapshot['orderSource'],
    openExchangeOrders?: any[]
  ): { verified: boolean; note: string; tpPrice: number | null; slPrice: number | null } {
    const tp = trade.tp && trade.tp > 0 ? trade.tp : null;
    const sl = trade.sl && trade.sl > 0 ? trade.sl : null;

    if (orderSource === 'BOT_VIRTUAL') {
      return {
        verified: Boolean(tp || sl),
        note: 'Bot virtual SL/TP levels (simulated locally).',
        tpPrice: tp,
        slPrice: sl,
      };
    }

    if (Array.isArray(openExchangeOrders) && trade.productId) {
      const prodOrders = openExchangeOrders.filter((o: any) => Number(o.product_id) === Number(trade.productId));
      const hasBracket = prodOrders.some(
        (o: any) =>
          parseFloat(String(o.bracket_take_profit_price || '0')) > 0 ||
          parseFloat(String(o.bracket_stop_loss_price || '0')) > 0 ||
          o.stop_order_type === 'take_profit_order' ||
          o.stop_order_type === 'stop_loss_order'
      );
      if (hasBracket) {
        return {
          verified: true,
          note: 'Exchange-confirmed open bracket/stop order detected.',
          tpPrice: tp,
          slPrice: sl,
        };
      }
    }

    if (orderSource === 'MANUAL_EXCHANGE') {
      const entry = trade.actualFillPrice || trade.entryPrice;
      const isLong = trade.side === 'BUY';
      const defaultTp = isLong ? entry * 1.05 : entry * 0.95;
      const defaultSl = isLong ? entry * 0.98 : entry * 1.02;
      const looksPlaceholder =
        entry > 0 &&
        tp !== null &&
        sl !== null &&
        Math.abs(tp - defaultTp) / entry < 0.0005 &&
        Math.abs(sl - defaultSl) / entry < 0.0005;

      if (looksPlaceholder) {
        return {
          verified: false,
          note: 'No exchange bracket/stop order verified; auto-import shows default ±5%/±2% placeholders only.',
          tpPrice: null,
          slPrice: null,
        };
      }
    }

    return {
      verified: false,
      note: 'Exchange bracket/stop order not independently confirmed on latest snapshot.',
      tpPrice: tp,
      slPrice: sl,
    };
  }

  private async fetchCandlesCached(
    client: DeltaExchangeClient,
    coin: string,
    timeframe: string
  ): Promise<Candle[]> {
    const key = `${coin}_${timeframe}`;
    const cached = this.candleCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < this.CANDLE_CACHE_TTL_MS) {
      return cached.candles;
    }

    try {
      const resolution = normalizeTimeframeToResolution(timeframe);
      const resSeconds =
        resolution === '1D' ? 86400 : Math.max(60, Number(resolution) * 60);
      const toSeconds = Math.floor(Date.now() / 1000);
      const fromSeconds = toSeconds - resSeconds * 80;
      const res = await client.getCandles(coin, resolution, fromSeconds, toSeconds);
      if ('candles' in res && Array.isArray(res.candles)) {
        this.candleCache.set(key, { candles: res.candles, fetchedAt: Date.now() });
        return res.candles;
      }
    } catch {
      // Non-fatal: UI shows indicator rules unavailable instead of guessing
    }

    return cached?.candles || [];
  }

  private evaluateIndicatorRules(
    trade: TradeRecord,
    setup: FutureSetup | undefined,
    candles: Candle[],
    currentPrice: number
  ): {
    ruleChecks: RiskMonitorRuleCheck[];
    validCount: number;
    invalidCount: number;
    structureFlipped: boolean;
    closedCandleBeyondInvalidation: boolean;
    entropyHighNoise: boolean;
    invalidationLevel: number | null;
    pullbackStatus: string;
    trendStatus: string;
    setupValidity: RiskMonitorSnapshot['setupValidity'];
    exitTriggerReason: string | null;
    exitTriggerLevel: string;
    multiIndicatorFlippedCount: number;
  } {
    const isLong = trade.side === 'BUY';
    const ruleChecks: RiskMonitorRuleCheck[] = [];
    const invalidationLevel =
      setup?.sl && setup.sl > 0
        ? setup.sl
        : trade.sl && trade.sl > 0 && !String(trade.setupId || '').startsWith('SETUP_EXCH_')
        ? trade.sl
        : null;

    if (!candles || candles.length < 25) {
      return {
        ruleChecks: [
          {
            name: 'Candle Data',
            category: 'STRUCTURE',
            status: 'NEUTRAL',
            value: `${candles?.length || 0} bars`,
            detail: 'Insufficient closed candles (need >= 25) for live indicator verification.',
          },
        ],
        validCount: 0,
        invalidCount: 0,
        structureFlipped: false,
        closedCandleBeyondInvalidation: false,
        entropyHighNoise: false,
        invalidationLevel,
        pullbackStatus: 'Insufficient candle data to evaluate pullback signals (no exit prediction made).',
        trendStatus: 'Insufficient candle data to evaluate trend rules.',
        setupValidity: setup ? 'WARNING' : 'UNAVAILABLE',
        exitTriggerReason: null,
        exitTriggerLevel: invalidationLevel ? `Closed candle beyond $${invalidationLevel}` : 'Requires >= 25 candles',
        multiIndicatorFlippedCount: 0,
      };
    }

    // Drop the last potentially forming candle if there are enough bars, or evaluate latest closed bar
    const closedCandles = candles.length > 26 ? candles.slice(0, -1) : candles;
    const lastClosed = closedCandles[closedCandles.length - 1];
    const closes = closedCandles.map((c) => c.close);

    const ind = computeAllIndicators(closedCandles);
    const kalman = calculateKalmanFilter(closes);
    const entropy = calculateShannonEntropy(closes);
    const cvd = computeCandleCvdAndAbsorption(closedCandles);
    const vp = computeVolumeProfile(closedCandles);

    let multiFlipped = 0;

    // 1. Supertrend
    const supertrendAligned = isLong ? ind.supertrend.direction === 'BULLISH' : ind.supertrend.direction === 'BEARISH';
    if (!supertrendAligned) multiFlipped++;
    ruleChecks.push({
      name: 'Supertrend',
      category: 'TREND',
      status: supertrendAligned ? 'VALID' : 'INVALID',
      value: `${ind.supertrend.direction} ($${roundPnl(ind.supertrend.value)})`,
      detail: supertrendAligned ? 'Aligns with actual exchange side.' : 'Flipped opposite to actual position side.',
    });

    // 2. EMA20 vs EMA50
    const emaAligned = isLong ? ind.ema20 >= ind.ema50 : ind.ema20 <= ind.ema50;
    if (!emaAligned) multiFlipped++;
    ruleChecks.push({
      name: 'EMA 20 / 50 Trend',
      category: 'TREND',
      status: emaAligned ? 'VALID' : 'INVALID',
      value: `EMA20 $${roundPnl(ind.ema20)} vs EMA50 $${roundPnl(ind.ema50)}`,
      detail: emaAligned ? 'Moving average slope supports trade side.' : 'EMA20/50 crossed against trade side.',
    });

    // 3. MACD Histogram
    const macdAligned = isLong ? ind.macd.histogram >= 0 : ind.macd.histogram <= 0;
    if (!macdAligned) multiFlipped++;
    ruleChecks.push({
      name: 'MACD Histogram',
      category: 'MOMENTUM',
      status: macdAligned ? 'VALID' : 'INVALID',
      value: `${ind.macd.histogram >= 0 ? '+' : ''}${ind.macd.histogram.toFixed(4)}`,
      detail: macdAligned ? 'Momentum histogram favors trade direction.' : 'Momentum histogram flipped against trade.',
    });

    // 4. Market Structure (BOS / CHOCH)
    const oppStructureEvent = isLong
      ? ind.structure.lastEvent === 'CHOCH_BEAR' || ind.structure.lastEvent === 'BOS_BEAR'
      : ind.structure.lastEvent === 'CHOCH_BULL' || ind.structure.lastEvent === 'BOS_BULL';
    const structureFlipped = isLong
      ? ind.structure.lastEvent === 'CHOCH_BEAR'
      : ind.structure.lastEvent === 'CHOCH_BULL';
    if (oppStructureEvent) multiFlipped++;
    ruleChecks.push({
      name: 'Market Structure',
      category: 'STRUCTURE',
      status: oppStructureEvent ? 'INVALID' : 'VALID',
      value: `${ind.structure.trendType} / ${ind.structure.lastEvent}`,
      detail: oppStructureEvent
        ? `Opposite structure event (${ind.structure.lastEvent}) on closed candle.`
        : `Structure intact (Support $${roundPnl(ind.structure.support)}, Resistance $${roundPnl(ind.structure.resistance)}).`,
    });

    // 5. Kalman Slope
    const kalmanAligned = isLong ? kalman.slopePct >= -0.01 : kalman.slopePct <= 0.01;
    if (!kalmanAligned) multiFlipped++;
    ruleChecks.push({
      name: 'Kalman Slope',
      category: 'QUANT',
      status: kalmanAligned ? 'VALID' : 'INVALID',
      value: `${kalman.slopePct >= 0 ? '+' : ''}${kalman.slopePct.toFixed(3)}%`,
      detail: kalmanAligned ? 'Noise-filtered Kalman slope supports side.' : 'Kalman slope turned opposite to side.',
    });

    // 6. CVD Slope
    const cvdAligned = isLong ? cvd.cvdSlope >= 0 : cvd.cvdSlope <= 0;
    if (!cvdAligned) multiFlipped++;
    ruleChecks.push({
      name: 'Candle CVD Flow',
      category: 'VOLUME',
      status: cvdAligned ? 'VALID' : 'INVALID',
      value: `Slope ${cvd.cvdSlope.toFixed(2)} | B/S ${cvd.buySellRatio.toFixed(2)}`,
      detail: cvdAligned ? 'Volume delta supports current direction.' : 'Order-flow delta weakening against position.',
    });

    // 7. RSI (Pullback / Exhaustion context)
    const rsiHealthy = isLong ? ind.rsi >= 40 && ind.rsi <= 78 : ind.rsi <= 60 && ind.rsi >= 22;
    ruleChecks.push({
      name: 'RSI (14)',
      category: 'MOMENTUM',
      status: rsiHealthy ? 'VALID' : 'NEUTRAL',
      value: ind.rsi.toFixed(1),
      detail: isLong
        ? ind.rsi < 40
          ? 'Oversold zone — possible pullback watch (not guaranteed).'
          : ind.rsi > 78
          ? 'Overbought zone — momentum exhaustion risk.'
          : 'Neutral-bullish RSI zone.'
        : ind.rsi > 60
        ? 'Overbought zone — possible downside pullback watch (not guaranteed).'
        : ind.rsi < 22
        ? 'Oversold zone — bounce exhaustion risk.'
        : 'Neutral-bearish RSI zone.',
    });

    // 8. Shannon Entropy (Existing strategy note > 0.92 = high noise)
    const entropyHighNoise = entropy > 0.92;
    ruleChecks.push({
      name: 'Shannon Entropy',
      category: 'QUANT',
      status: entropyHighNoise ? 'INVALID' : 'VALID',
      value: entropy.toFixed(3),
      detail: entropyHighNoise
        ? 'High-noise regime (> 0.92) — directional edge degraded.'
        : 'Acceptable signal-to-noise regime (<= 0.92).',
    });

    // 9. Price vs Invalidation Level (closed candle)
    const closedCandleBeyondInvalidation =
      invalidationLevel !== null &&
      (isLong ? lastClosed.close < invalidationLevel : lastClosed.close > invalidationLevel);
    if (invalidationLevel !== null) {
      ruleChecks.push({
        name: 'Invalidation Level',
        category: 'INVALIDATION',
        status: closedCandleBeyondInvalidation ? 'INVALID' : 'VALID',
        value: `Close $${roundPnl(lastClosed.close)} vs $${roundPnl(invalidationLevel)}`,
        detail: closedCandleBeyondInvalidation
          ? 'Closed candle broke beyond invalidation level.'
          : 'Closed candle remains inside valid side of invalidation level.',
      });
    }

    const validCount = ruleChecks.filter((r) => r.status === 'VALID').length;
    const invalidCount = ruleChecks.filter((r) => r.status === 'INVALID').length;

    const nearSupportOrPoc =
      (isLong && (Math.abs(currentPrice - vp.pocPrice) / Math.max(1e-9, currentPrice) < 0.015 || ind.rsi < 42)) ||
      (!isLong && (Math.abs(currentPrice - vp.pocPrice) / Math.max(1e-9, currentPrice) < 0.015 || ind.rsi > 58));

    const pullbackStatus = closedCandleBeyondInvalidation || structureFlipped
      ? `No healthy pullback confirmed — opposite structure/invalidation breached (uncertain).`
      : nearSupportOrPoc && (isLong ? ind.macd.histogram >= -0.001 : ind.macd.histogram <= 0.001)
      ? `Possible pullback watch near POC $${roundPnl(vp.pocPrice)} / RSI ${ind.rsi.toFixed(1)} (uncertain; not guaranteed).`
      : `Weak pullback signal currently; watch invalidation ${invalidationLevel ? `$${roundPnl(invalidationLevel)}` : 'structure level'}.`;

    const trendStatus =
      multiFlipped >= 3
        ? `Trend exit warning: ${multiFlipped}/6 core rules flipped opposite on closed candle.`
        : invalidCount === 0
        ? `Trend rules currently valid (${validCount} supporting checks).`
        : `Trend partially intact with ${invalidCount} weakening signal(s); monitor closely.`;

    const setupValidity: RiskMonitorSnapshot['setupValidity'] =
      closedCandleBeyondInvalidation || structureFlipped || multiFlipped >= 4
        ? 'INVALID'
        : invalidCount >= 2 || multiFlipped >= 2 || entropyHighNoise
        ? 'WARNING'
        : 'VALID';

    let exitTriggerReason: string | null = null;
    if (closedCandleBeyondInvalidation) {
      exitTriggerReason = `Closed candle ($${roundPnl(lastClosed.close)}) crossed invalidation level ($${roundPnl(invalidationLevel!)})`;
    } else if (structureFlipped) {
      exitTriggerReason = `Opposite CHOCH (${ind.structure.lastEvent}) confirmed on closed candle`;
    } else if (multiFlipped >= 3) {
      exitTriggerReason = `${multiFlipped}/6 trend/momentum/flow rules flipped against ${trade.side} side`;
    } else if (entropyHighNoise) {
      exitTriggerReason = `Shannon Entropy ${entropy.toFixed(3)} exceeded 0.92 high-noise threshold`;
    }

    const exitTriggerLevel = invalidationLevel
      ? `Closed candle beyond $${roundPnl(invalidationLevel)} / opposite CHOCH / 3+ rule flips`
      : `Opposite CHOCH / 3+ rule flips / Entropy > 0.92`;

    return {
      ruleChecks,
      validCount,
      invalidCount,
      structureFlipped,
      closedCandleBeyondInvalidation,
      entropyHighNoise,
      invalidationLevel,
      pullbackStatus,
      trendStatus,
      setupValidity,
      exitTriggerReason,
      exitTriggerLevel,
      multiIndicatorFlippedCount: multiFlipped,
    };
  }

  private checkApprovedExitRule(
    mode: RiskMonitorExitRuleMode,
    evalRes: ReturnType<LiveTradeRiskMonitor['evaluateIndicatorRules']>
  ): string | null {
    if (mode === 'ALERT_ONLY') return null;
    if (mode === 'STRUCTURE_INVALIDATION') {
      if (evalRes.closedCandleBeyondInvalidation) {
        return `Option 2 (Structure Invalidation): closed candle crossed invalidation level $${roundPnl(evalRes.invalidationLevel || 0)}`;
      }
      if (evalRes.structureFlipped) {
        return 'Option 2 (Structure Invalidation): opposite CHOCH confirmed on closed candle';
      }
      return null;
    }
    if (mode === 'MULTI_INDICATOR_EXIT') {
      if (evalRes.multiIndicatorFlippedCount >= 3) {
        return `Option 3 (Multi-Indicator Exit): ${evalRes.multiIndicatorFlippedCount}/6 existing rules flipped against position`;
      }
      return null;
    }
    if (mode === 'HIGH_NOISE_ENTROPY') {
      if (evalRes.entropyHighNoise) {
        return 'Option 4 (High-Noise Entropy): Shannon Entropy exceeded 0.92 on closed candle';
      }
      return null;
    }
    return null;
  }

  public async evaluateAndMaybeClose(ctx: RiskMonitorEvalContext): Promise<RiskMonitorSnapshot[]> {
    const cfg = this.db.getRiskMonitorConfig();
    if (!cfg.enabled) {
      // Strict zero-impact guarantee when feature is OFF
      return [];
    }

    const openTrades = this.db.getTrades().filter((t) => t.status === 'OPEN');
    const setups = this.db.getSetups();
    const activeIds = new Set<string>();
    const snapshots: RiskMonitorSnapshot[] = [];
    const nowIso = new Date().toISOString();

    for (const trade of openTrades) {
      activeIds.add(trade.tradeId);
      const isExcluded =
        cfg.excludedTradeIds.includes(trade.tradeId) || cfg.excludedCoins.includes(trade.coin);

      const linkedSetup =
        trade.setupId && !String(trade.setupId).startsWith('SETUP_EXCH_')
          ? setups.find((s) => s.id === trade.setupId)
          : undefined;
      const orderSource = this.resolveOrderSource(trade, linkedSetup);
      const isExchangeTrade = orderSource !== 'BOT_VIRTUAL';

      const originalSetupAvailable = orderSource !== 'MANUAL_EXCHANGE' && Boolean(
        linkedSetup || trade.originalSetupSide || trade.quantProof || trade.normalSetupSnapshot
      );

      let originalSetupSide: RiskMonitorSnapshot['originalSetupSide'] = 'Original setup unavailable';
      if (originalSetupAvailable) {
        const rawOrig =
          trade.originalSetupSide ||
          linkedSetup?.direction ||
          (trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'SELL' : 'BUY') : trade.side);
        originalSetupSide = String(rawOrig).toUpperCase().includes('BUY') ? 'BUY' : 'SELL';
      }

      const livePrice =
        ctx.livePrices?.get(trade.coin) ||
        (trade.currentPrice && trade.currentPrice > 0 ? trade.currentPrice : trade.actualFillPrice || trade.entryPrice);
      const entryPrice = trade.actualFillPrice || trade.entryPrice;
      const triggerPrice = originalSetupAvailable
        ? linkedSetup?.triggerPrice || linkedSetup?.entryPrice || trade.entryPrice || null
        : null;
      const distanceFromTrigger =
        triggerPrice && triggerPrice > 0 ? roundPnl(livePrice - triggerPrice) : null;
      const distanceFromTriggerPercent =
        triggerPrice && triggerPrice > 0
          ? Math.round(((livePrice - triggerPrice) / triggerPrice) * 10000) / 100
          : null;

      const tpSl = this.detectTpSlVerification(trade, orderSource, ctx.openExchangeOrders);

      // Sync safety: NEVER treat stale PnL as fresh for exchange positions
      const exchangeSyncUnavailable = isExchangeTrade && !ctx.syncHealthy;

      const marginUsed =
        trade.margin && trade.margin > 0
          ? trade.margin
          : trade.capitalUsed && trade.capitalUsed > 0
          ? trade.capitalUsed
          : 0;

      const rawUnrealizedPnl = trade.unrealizedPnl;
      const hasVerifiedLivePnl =
        !exchangeSyncUnavailable &&
        typeof rawUnrealizedPnl === 'number' &&
        Number.isFinite(rawUnrealizedPnl) &&
        livePrice > 0;

      const unrealizedPnl = hasVerifiedLivePnl ? roundPnl(rawUnrealizedPnl as number) : null;
      const pnlPercent = hasVerifiedLivePnl && typeof trade.pnlPercent === 'number' && Number.isFinite(trade.pnlPercent)
        ? Math.round(trade.pnlPercent * 100) / 100
        : null;
      const pnlPercentBasis = exchangeSyncUnavailable
        ? 'Sync unavailable — stale PnL not treated as fresh'
        : marginUsed > 0
        ? 'Unrealized PnL ÷ margin used × 100'
        : `Price move % × leverage (${trade.leverage || 10}x)`;

      const candles =
        ctx.candlesByTradeId?.get(trade.tradeId) ||
        (await this.fetchCandlesCached(ctx.client, trade.coin, trade.timeframe || '15m'));

      const evalRes = this.evaluateIndicatorRules(trade, linkedSetup, candles, livePrice);

      const triggeredRule = isExcluded || exchangeSyncUnavailable
        ? null
        : this.checkApprovedExitRule(cfg.exitRuleMode, evalRes);

      let monitoringStatus: RiskMonitorSnapshot['monitoringStatus'] = 'MONITORING';
      let closeReason = '';

      if (isExcluded) {
        monitoringStatus = 'EXCLUDED';
        closeReason = 'Removed from monitoring (trade remains OPEN; existing SL/TP/Auto Close unaffected).';
      } else if (exchangeSyncUnavailable) {
        monitoringStatus = 'SYNC_UNAVAILABLE';
        closeReason = 'Sync unavailable — auto close paused until fresh exchange sync returns.';
      } else if (this.inFlightMonitorCloses.has(trade.tradeId)) {
        monitoringStatus = 'CLOSE_PENDING';
        closeReason = 'Reduce-only close order in progress — verifying exchange fill.';
      } else if (triggeredRule) {
        monitoringStatus = 'CLOSE_PENDING';
        closeReason = `Trigger matched: ${triggeredRule}`;
        await this.executeRiskMonitorClose(trade, livePrice, triggeredRule, orderSource, originalSetupSide, ctx);
        const refreshedTrade = this.db.getTrades().find((t) => t.tradeId === trade.tradeId);
        if (refreshedTrade && refreshedTrade.status !== 'OPEN') {
          activeIds.delete(trade.tradeId);
          this.lastSnapshots.delete(trade.tradeId);
          continue;
        }
      } else if (cfg.exitRuleMode === 'ALERT_ONLY' && evalRes.exitTriggerReason) {
        monitoringStatus = 'ALERT_TRIGGERED';
        closeReason = `Alert only (no close sent): ${evalRes.exitTriggerReason}`;
      }

      const snap: RiskMonitorSnapshot = {
        tradeId: trade.tradeId,
        orderId: trade.orderId,
        setupId: trade.setupId,
        productId: trade.productId,
        coin: trade.coin,
        orderSource,
        originalSetupAvailable,
        originalSetupSide,
        actualSide: trade.side,
        sideChangeApplied: Boolean(trade.isSideChangedOrder),
        strategyLabel: originalSetupAvailable
          ? linkedSetup?.quantProof?.selectedStrategy || trade.strategy || 'Bot Strategy'
          : 'Original setup unavailable',
        timeframe: trade.timeframe || '15m',
        entryPrice,
        triggerPrice,
        currentPrice: livePrice,
        distanceFromTrigger,
        distanceFromTriggerPercent,
        quantity: trade.quantity,
        unrealizedPnl,
        pnlPercent,
        pnlPercentBasis,
        pnlVerified: hasVerifiedLivePnl,
        tpPrice: tpSl.tpPrice,
        slPrice: tpSl.slPrice,
        tpSlVerifiedOnExchange: tpSl.verified,
        slTpNote: tpSl.note,
        setupValidity: evalRes.setupValidity,
        invalidationLevel: evalRes.invalidationLevel,
        invalidationCondition: linkedSetup?.invalidationCondition || evalRes.exitTriggerLevel,
        pullbackStatus:
          unrealizedPnl !== null && unrealizedPnl < 0
            ? evalRes.pullbackStatus
            : 'Position not currently in loss — pullback monitor on standby.',
        trendStatus:
          unrealizedPnl !== null && unrealizedPnl > 0
            ? evalRes.trendStatus
            : 'Awaiting profitable trend progression; live rules checked continuously.',
        ruleChecks: evalRes.ruleChecks,
        validRulesCount: evalRes.validCount,
        invalidRulesCount: evalRes.invalidCount,
        exitRuleLabel: getExitRuleLabel(cfg.exitRuleMode),
        exitRuleTriggerLevel: evalRes.exitTriggerLevel,
        monitoringStatus,
        closeReason,
        isExcluded,
        lastExchangeSyncAt: ctx.lastExchangeSyncAt,
        lastEvaluatedAt: nowIso,
        nettingNote: NETTING_NOTE,
        uncertainEstimateNote: UNCERTAIN_NOTE,
      };

      this.lastSnapshots.set(trade.tradeId, snap);
      snapshots.push(snap);
    }

    // Prune closed trades from live snapshot cache
    for (const id of Array.from(this.lastSnapshots.keys())) {
      if (!activeIds.has(id)) {
        this.lastSnapshots.delete(id);
      }
    }

    return snapshots;
  }

  private async executeRiskMonitorClose(
    trade: TradeRecord,
    livePrice: number,
    exactRule: string,
    orderSource: RiskMonitorSnapshot['orderSource'],
    originalSetupSide: RiskMonitorSnapshot['originalSetupSide'],
    ctx: RiskMonitorEvalContext
  ): Promise<void> {
    if (this.inFlightMonitorCloses.has(trade.tradeId)) return;
    this.inFlightMonitorCloses.add(trade.tradeId);

    try {
      // Re-verify trade is still OPEN right before closing (avoids race with Auto Close / SL / TP)
      const latestTrade = this.db.getTrades().find((t) => t.tradeId === trade.tradeId);
      if (!latestTrade || latestTrade.status !== 'OPEN') return;

      // For exchange trades, verify the position is genuinely open on Delta Exchange before closing
      // so we NEVER credit Live Trade Risk Monitor for an externally closed position.
      if (orderSource !== 'BOT_VIRTUAL' && ctx.client.hasCredentials() && typeof ctx.client.getPositions === 'function') {
        try {
          const posRes = await ctx.client.getPositions();
          if (posRes && 'positions' in posRes && Array.isArray(posRes.positions)) {
            const cleanCoin = (latestTrade.coin || '').replace(/[-_/]/g, '').toUpperCase();
            const livePos = posRes.positions.find((p: any) => {
              const sz = Number(p.size || 0);
              if (sz === 0) return false;
              if (latestTrade.productId && Number(p.product_id) === Number(latestTrade.productId)) return true;
              const pSym = String(p.product_symbol || '').replace(/[-_/]/g, '').toUpperCase();
              return Boolean(pSym && (pSym === cleanCoin || pSym.startsWith(cleanCoin) || cleanCoin.startsWith(pSym)));
            });
            if (!livePos) {
              return;
            }
          }
        } catch {
          // If fresh position verification fails, do NOT place an unverified close order
          return;
        }
      }

      const closeRes = await this.orderManager.closeTradeMarket(
        latestTrade,
        livePrice,
        ctx.client,
        ctx.products || [],
        undefined,
        'Live Trade Risk Monitor'
      );

      if (!closeRes.success) return;

      const noteLower = String(closeRes.trade.executionNote || '').toLowerCase();
      const closedByExternal =
        noteLower.includes('already closed') ||
        noteLower.includes('reconciled') ||
        noteLower.includes('no live exchange position') ||
        !closeRes.closedQuantity ||
        closeRes.closedQuantity <= 0;

      // Never credit Live Trade Risk Monitor if Delta or another engine closed the position
      if (closedByExternal || String(closeRes.trade.closeReason || '') !== 'Live Trade Risk Monitor') {
        return;
      }

      const finalTrade = {
        ...closeRes.trade,
        executionNote: `${closeRes.trade.executionNote || ''} | Live Trade Risk Monitor: ${exactRule}`.trim(),
      };
      this.db.saveTrade(finalTrade);

      const exitPrice =
        finalTrade.exitPrice && finalTrade.exitPrice > 0 ? finalTrade.exitPrice : null;
      const fees = Number(finalTrade.fees || 0);
      const rawRealized = finalTrade.realizedPnl;
      const pnlVerified =
        exitPrice !== null && typeof rawRealized === 'number' && Number.isFinite(rawRealized);
      const realizedNetPnl = pnlVerified ? roundPnl(rawRealized - fees) : null;

      const entryRef = finalTrade.actualFillPrice || finalTrade.entryPrice;
      const marginUsed =
        latestTrade.margin && latestTrade.margin > 0
          ? latestTrade.margin
          : latestTrade.capitalUsed && latestTrade.capitalUsed > 0
          ? latestTrade.capitalUsed
          : 0;
      const pnlPercent =
        pnlVerified && realizedNetPnl !== null
          ? marginUsed > 0
            ? Math.round((realizedNetPnl / marginUsed) * 10000) / 100
            : entryRef > 0 && exitPrice
            ? Math.round(
                (((finalTrade.side === 'BUY' ? exitPrice - entryRef : entryRef - exitPrice) / entryRef) *
                  100 *
                  (finalTrade.leverage || 10)) *
                  100
              ) / 100
            : null
          : null;

      const pnlPercentBasis = !pnlVerified
        ? 'Pending verification — confirmed exchange fill/PnL unavailable'
        : marginUsed > 0
        ? 'Net realized PnL (after fees) ÷ margin used × 100'
        : `Price move % × leverage (${finalTrade.leverage || 10}x)`;

      let result: RiskMonitorHistoryRecord['result'] = 'PENDING_VERIFICATION';
      if (pnlVerified && realizedNetPnl !== null) {
        if (Math.abs(realizedNetPnl) < 0.0001) result = 'BREAK_EVEN';
        else result = realizedNetPnl > 0 ? 'PROFIT' : 'LOSS';
      }

      const historyEntry: RiskMonitorHistoryRecord = {
        id: `RMH_${finalTrade.tradeId}_${Date.now()}`,
        tradeId: finalTrade.tradeId,
        orderId: finalTrade.orderId,
        productId: finalTrade.productId,
        coin: finalTrade.coin,
        orderSource,
        originalSetupSide,
        actualSide: finalTrade.side,
        sideChangeApplied: Boolean(finalTrade.isSideChangedOrder),
        entryAt: finalTrade.createdAt,
        exitAt: finalTrade.closedAt || new Date().toISOString(),
        entryPrice: entryRef,
        exitPrice,
        quantity: closeRes.closedQuantity || finalTrade.quantity,
        fees: Math.round(fees * 10000) / 10000,
        realizedNetPnl,
        pnlPercent,
        pnlPercentBasis,
        pnlVerified,
        result,
        closeReason: 'Live Trade Risk Monitor',
        exactRuleTriggered: exactRule,
      };
      this.db.addRiskMonitorHistory(historyEntry);

      ctx.onTradeClosed?.(finalTrade, exactRule);
    } finally {
      this.inFlightMonitorCloses.delete(trade.tradeId);
    }
  }
}
