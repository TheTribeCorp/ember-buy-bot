import type { Config, TokenMetrics, TokenRow } from './types.js';
import type { Store } from './store.js';
import type { XrplRpc } from './xrpl.js';

export interface MetricsDeps {
  rpc: XrplRpc;
  store: Store;
  config: Config;
  log?: (message: string) => void;
}

const XRP_USD_TTL_MS = 60_000;

export function fallbackMetrics(
  store: Store,
  token: TokenRow,
  priceHint: number | null = null,
): TokenMetrics {
  const last = priceHint ?? store.lastTradePrice(token.id);
  const priceXrp = last !== null && Number.isFinite(last) && last > 0 ? last : null;
  const supply = token.supply ?? 0;
  return {
    priceXrp,
    xrpUsd: null,
    priceSource: priceXrp !== null ? 'last_trade' : 'none',
    supply,
    marketCapXrp: priceXrp !== null && supply > 0 ? priceXrp * supply : null,
    volume24hXrp: store.volume24hXrp(token.id),
    holders: null,
    trustLines: null,
    liquidityXrp: null,
    liquidityToken: null,
    ammAccount: null,
    burnedTracked: store.burnedTotalTracked(token.id),
    topHolders: [],
    updatedAt: new Date().toISOString(),
  };
}

interface CacheEntry {
  metrics: TokenMetrics;
  at: number;
}

export class MetricsService {
  private cache = new Map<number, CacheEntry>();
  private inflight = new Map<number, Promise<TokenMetrics>>();
  private xrpUsdCache: number | null = null;
  private xrpUsdAt = 0;

  constructor(private readonly deps: MetricsDeps) {}

  async get(
    token: TokenRow,
    options: { maxAgeMs?: number; force?: boolean; allowStale?: boolean } = {},
  ): Promise<TokenMetrics> {
    const maxAge = options.force ? 0 : options.maxAgeMs ?? this.deps.config.metricsTtlMs;
    const cached = this.cache.get(token.id);
    if (!options.force && cached && Date.now() - cached.at <= maxAge) return cached.metrics;
    let pending = this.inflight.get(token.id);
    if (!pending) {
      pending = this.refresh(token).finally(() => {
        this.inflight.delete(token.id);
      });
      this.inflight.set(token.id, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (options.allowStale && cached) return cached.metrics;
      throw error;
    }
  }

  private async refresh(token: TokenRow): Promise<TokenMetrics> {
    const { rpc, store, config } = this.deps;
    const usdDue = Date.now() - this.xrpUsdAt >= XRP_USD_TTL_MS;
    const [ammResult, supplyResult, linesResult, usdResult] = await Promise.allSettled([
      rpc.ammInfo(token),
      rpc.gatewaySupply(token),
      rpc.accountLinesForCurrency(token.issuer, token),
      usdDue ? rpc.xrpUsd() : Promise.resolve(this.xrpUsdCache),
    ]);

    if (ammResult.status === 'rejected' && supplyResult.status === 'rejected' && linesResult.status === 'rejected') {
      throw ammResult.reason;
    }
    if (ammResult.status === 'rejected') this.deps.log?.(`metrics: amm_info failed: ${String(ammResult.reason)}`);
    if (supplyResult.status === 'rejected') this.deps.log?.(`metrics: gateway_balances failed: ${String(supplyResult.reason)}`);
    if (linesResult.status === 'rejected') this.deps.log?.(`metrics: account_lines failed: ${String(linesResult.reason)}`);
    if (usdDue) this.xrpUsdAt = Date.now();
    if (usdResult.status === 'fulfilled') {
      if (usdResult.value !== null) this.xrpUsdCache = usdResult.value;
    } else {
      this.deps.log?.(`metrics: XRP/USD price failed: ${String(usdResult.reason)}`);
    }
    const xrpUsd = this.xrpUsdCache;

    const amm = ammResult.status === 'fulfilled' ? ammResult.value : null;
    const supply = supplyResult.status === 'fulfilled' ? supplyResult.value : token.supply ?? 0;
    const lines = linesResult.status === 'fulfilled' ? linesResult.value : null;

    let priceXrp: number | null = null;
    let priceSource: TokenMetrics['priceSource'] = 'none';
    if (amm && amm.tokenReserve > 0) {
      priceXrp = amm.xrp / amm.tokenReserve;
      priceSource = 'amm';
    } else {
      try {
        const dexPrice = await rpc.dexMidPrice(token);
        if (dexPrice !== null && dexPrice > 0) {
          priceXrp = dexPrice;
          priceSource = 'dex';
        }
      } catch (error) {
        this.deps.log?.(`metrics: DEX price failed: ${String(error)}`);
      }
    }
    if (priceXrp === null) {
      const last = store.lastTradePrice(token.id);
      if (last !== null) {
        priceXrp = last;
        priceSource = 'last_trade';
      }
    }

    const excluded = new Set<string>([
      token.issuer,
      ...config.burnAddresses,
      ...(amm?.account ? [amm.account] : []),
    ]);

    let holders: number | null = null;
    let trustLines: number | null = null;
    let topHolders: TokenMetrics['topHolders'] = [];
    if (lines) {
      const active = lines
        .filter((line) => !excluded.has(line.account))
        .map((line) => ({ account: line.account, balance: Math.abs(line.balance) }))
        .filter((line) => Number.isFinite(line.balance));
      trustLines = active.length;
      const positive = active.filter((line) => line.balance > 1e-12);
      holders = positive.length;
      topHolders = positive
        .sort((a, b) => b.balance - a.balance)
        .slice(0, 10)
        .map((line) => ({
          account: line.account,
          balance: line.balance,
          percent: supply > 0 ? (line.balance / supply) * 100 : 0,
        }));
    }

    const metrics: TokenMetrics = {
      priceXrp,
      xrpUsd,
      priceSource,
      supply,
      marketCapXrp: priceXrp !== null && supply > 0 ? priceXrp * supply : null,
      volume24hXrp: store.volume24hXrp(token.id),
      holders,
      trustLines,
      liquidityXrp: amm ? amm.xrp : null,
      liquidityToken: amm ? amm.tokenReserve : null,
      ammAccount: amm?.account ?? null,
      burnedTracked: store.burnedTotalTracked(token.id),
      topHolders,
      updatedAt: new Date().toISOString(),
    };
    this.cache.set(token.id, { metrics, at: Date.now() });
    return metrics;
  }
}
