import type { AmmInfo, TokenConfig, XrplTransaction } from './types.js';

export class XrplRpcError extends Error {
  code: string;

  constructor(message: string, code = '') {
    super(message);
    this.name = 'XrplRpcError';
    this.code = code;
  }
}

type FetchLike = typeof fetch;

// Ripple USD (RLUSD) on XRPL Mainnet. Used only to put a USD value on XRP amounts.
const RLUSD_ISSUER = 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De';
const RLUSD_CURRENCY = '524C555344000000000000000000000000000000';

type OfferField = 'TakerGets' | 'TakerPays';

/** XRP (drops string) and issued currency (object) amounts from one offer. */
function offerAmounts(offer: any, xrpField: OfferField, issuedField: OfferField): { xrp: number; issued: number } | null {
  const xrpRaw = offer?.[xrpField];
  const issuedRaw = offer?.[issuedField];
  if (typeof xrpRaw !== 'string' || typeof issuedRaw !== 'object' || issuedRaw === null) return null;
  const xrp = Number(xrpRaw) / 1_000_000;
  const issued = Number(issuedRaw.value);
  if (!Number.isFinite(xrp) || xrp <= 0 || !Number.isFinite(issued) || issued <= 0) return null;
  return { xrp, issued };
}

/** Best price from one side of a book: lowest ask or highest bid. */
function bestPrice(offers: any[], priceOf: (offer: any) => number | null, side: 'ask' | 'bid'): number | null {
  let best: number | null = null;
  for (const offer of offers) {
    const price = priceOf(offer);
    if (price === null) continue;
    if (best === null || (side === 'ask' ? price < best : price > best)) best = price;
  }
  return best;
}

function midPrice(ask: number | null, bid: number | null): number | null {
  return ask !== null && bid !== null ? (ask + bid) / 2 : ask ?? bid;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(message: string): number {
  const ms = /retry in ~?(\d+)\s*ms/i.exec(message);
  if (ms) return Math.min(15_000, Math.max(500, Number(ms[1])));
  const sec = /retry (?:after|in) ~?(\d+)\s*s/i.exec(message);
  if (sec) return Math.min(15_000, Math.max(500, Number(sec[1]) * 1000));
  return 2000;
}

export class XrplRpc {
  private readonly urls: string[];
  private current = 0;

  constructor(
    rpcUrls: string | string[],
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    const list = Array.isArray(rpcUrls) ? rpcUrls : [rpcUrls];
    this.urls = list.length > 0 ? list : ['https://xrplcluster.com'];
  }

  async call<T = any>(method: string, params: unknown[] = []): Promise<T> {
    const body = JSON.stringify({ method, params });
    // One extra round lets every server in the list fail twice before giving up.
    const maxAttempts = Math.max(4, this.urls.length * 2);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(this.urls[this.current]!, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        // Switch to the next server at once. A blocked port or a slow host
        // must not stop the bot.
        if (this.urls.length > 1) this.current = (this.current + 1) % this.urls.length;
        if (attempt < maxAttempts) {
          await sleep(700 * attempt);
          continue;
        }
        throw new XrplRpcError(`XRPL RPC is unreachable: ${(error as Error).message}`, 'unreachable');
      }

      const json = (await response.json().catch(() => null)) as any;
      if (response.ok && !json?.error && !json?.result?.error) {
        if (!json?.result) throw new XrplRpcError('XRPL RPC returned an invalid response.');
        return json.result as T;
      }

      const code = String(json?.result?.error ?? json?.error ?? `http_${response.status}`);
      const message = String(
        json?.result?.error_message ?? json?.error_message ?? json?.result?.error ?? json?.error ?? `HTTP ${response.status}`,
      );
      const retryable =
        code === 'tooBusy' ||
        code === 'slowDown' ||
        /rate limit|quota|too busy|try again/i.test(message) ||
        response.status === 429 ||
        response.status >= 500;
      if (retryable && attempt < maxAttempts) {
        const wait = code === 'tooBusy' || /rate limit|quota/i.test(message) ? retryDelayMs(message) : 700 * attempt;
        await sleep(wait);
        continue;
      }
      throw new XrplRpcError(message, code);
    }
    throw new XrplRpcError('XRPL RPC failed after retries.', 'retries_exhausted');
  }

  async currentValidatedLedger(): Promise<number> {
    const result = await this.call('server_info');
    const seq = Number(result?.info?.validated_ledger?.seq);
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new XrplRpcError('XRPL RPC did not return a validated ledger index.');
    }
    return seq;
  }

  async fetchLedgerTransactions(ledgerIndex: number): Promise<XrplTransaction[]> {
    const result = await this.call('ledger', [
      { ledger_index: ledgerIndex, transactions: true, expand: true },
    ]);
    const ledger = result?.ledger;
    if (!ledger) return [];
    const txs: XrplTransaction[] = [];
    for (const raw of ledger.transactions ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      // API v2 wraps the transaction in tx_json. Older servers use metaData.
      const base = raw.tx_json ?? raw.transaction ?? raw;
      if (!base || typeof base !== 'object' || !base.TransactionType) continue;
      const meta = raw.meta ?? raw.metaData ?? base.meta ?? base.metaData;
      if (!meta) continue;
      txs.push({
        ...base,
        hash: raw.hash ?? base.hash,
        meta,
        ledger_index: ledgerIndex,
        validated: true,
      });
    }
    return txs;
  }

  async ammInfo(token: Pick<TokenConfig, 'issuer' | 'currency'>): Promise<AmmInfo | null> {
    let result: any;
    try {
      result = await this.call('amm_info', [
        {
          asset: { currency: 'XRP' },
          asset2: { currency: token.currency, issuer: token.issuer },
          ledger_index: 'validated',
        },
      ]);
    } catch (error) {
      if (error instanceof XrplRpcError && /actNotFound|ammNotFound|notFound/i.test(error.code)) {
        return null;
      }
      throw error;
    }
    const amm = result?.amm;
    if (!amm) return null;
    const xrpDrops = Number(amm.amount);
    const tokenReserve = Number(amm.amount2?.value);
    if (!Number.isFinite(xrpDrops) || xrpDrops <= 0 || !Number.isFinite(tokenReserve) || tokenReserve <= 0) {
      return null;
    }
    return {
      account: String(amm.account ?? amm.lp_token?.issuer ?? ''),
      xrpDrops,
      xrp: xrpDrops / 1_000_000,
      tokenReserve,
      tradingFee: Number(amm.trading_fee ?? 0),
    };
  }

  /** Outstanding positive obligations of an issuer, keyed by upper-case currency code. */
  async gatewayObligations(issuer: string): Promise<Record<string, number>> {
    const result = await this.call('gateway_balances', [
      { account: issuer, ledger_index: 'validated' },
    ]);
    const out: Record<string, number> = {};
    for (const [currency, raw] of Object.entries(result?.obligations ?? {})) {
      const value = Number(raw) || 0;
      if (value > 0) out[currency.toUpperCase()] = value;
    }
    return out;
  }

  /** Sum of this issuer's outstanding obligations for one currency. */
  async gatewaySupply(token: Pick<TokenConfig, 'issuer' | 'currency'>): Promise<number> {
    const obligations = await this.gatewayObligations(token.issuer);
    return obligations[token.currency.toUpperCase()] ?? 0;
  }

  /**
   * Accounts whose transactions can contain a buy, sell, liquidity add, or
   * burn for this token: the issuer, the AMM pool, and every trust line holder.
   */
  async watchAccounts(token: Pick<TokenConfig, 'issuer' | 'currency'>): Promise<string[]> {
    const [amm, lines] = await Promise.all([
      this.ammInfo(token),
      this.accountLinesForCurrency(token.issuer, token),
    ]);
    const accounts = new Set<string>([token.issuer]);
    if (amm?.account) accounts.add(amm.account);
    for (const line of lines) if (line.account) accounts.add(line.account);
    return [...accounts];
  }

  async accountLinesForCurrency(
    account: string,
    token: Pick<TokenConfig, 'issuer' | 'currency'>,
  ): Promise<Array<{ account: string; balance: number; limit: number }>> {
    const lines: Array<{ account: string; balance: number; limit: number }> = [];
    let marker: unknown = undefined;
    for (let page = 0; page < 200; page += 1) {
      const request: Record<string, unknown> = {
        account,
        ledger_index: 'validated',
        limit: 400,
      };
      if (marker !== undefined) request.marker = marker;
      const result = await this.call('account_lines', [request]);
      for (const line of result?.lines ?? []) {
        if (String(line.currency ?? '').toUpperCase() !== token.currency.toUpperCase()) continue;
        // On the issuer's account_lines, line.account is the holder (the peer).
        lines.push({
          account: String(line.account ?? ''),
          balance: Number(line.balance) || 0,
          limit: Number(line.limit) || 0,
        });
      }
      marker = result?.marker;
      if (marker === undefined || marker === null) break;
    }
    return lines;
  }

  /** Mid price in XRP per token from the DEX order book, or null if the book is empty. */
  async dexMidPrice(token: Pick<TokenConfig, 'issuer' | 'currency'>): Promise<number | null> {
    const issue = { currency: token.currency, issuer: token.issuer };
    const [bidBook, askBook] = await Promise.all([
      // Taker gives XRP and receives the token: offers bidding for the token.
      this.call('book_offers', [
        { taker_gets: { currency: 'XRP' }, taker_pays: issue, ledger_index: 'validated', limit: 5 },
      ]),
      // Taker gives the token and receives XRP: offers asking XRP for the token.
      this.call('book_offers', [
        { taker_gets: issue, taker_pays: { currency: 'XRP' }, ledger_index: 'validated', limit: 5 },
      ]),
    ]);

    // Book prices are XRP per token.
    const xrpPerToken = (xrpField: OfferField, tokenField: OfferField) => (offer: any) => {
      const amounts = offerAmounts(offer, xrpField, tokenField);
      return amounts ? amounts.xrp / amounts.issued : null;
    };
    const bid = bestPrice(bidBook?.offers ?? [], xrpPerToken('TakerGets', 'TakerPays'), 'bid');
    const ask = bestPrice(askBook?.offers ?? [], xrpPerToken('TakerPays', 'TakerGets'), 'ask');
    return midPrice(ask, bid);
  }

  /** USD value of 1 XRP, using the mid price of the XRPL RLUSD order book. */
  async xrpUsd(): Promise<number | null> {
    const rlusd = { currency: RLUSD_CURRENCY, issuer: RLUSD_ISSUER };
    const [askResult, bidResult] = await Promise.allSettled([
      // Taker gives XRP and receives RLUSD: offers asking USD for XRP.
      this.call('book_offers', [
        { taker_gets: { currency: 'XRP' }, taker_pays: rlusd, ledger_index: 'validated', limit: 5 },
      ]),
      // Taker gives RLUSD and receives XRP: offers bidding USD for XRP.
      this.call('book_offers', [
        { taker_gets: rlusd, taker_pays: { currency: 'XRP' }, ledger_index: 'validated', limit: 5 },
      ]),
    ]);

    // Book prices are USD (RLUSD) per XRP.
    const usdPerXrp = (xrpField: OfferField, rlusdField: OfferField) => (offer: any) => {
      const amounts = offerAmounts(offer, xrpField, rlusdField);
      return amounts ? amounts.issued / amounts.xrp : null;
    };
    const ask = bestPrice(
      askResult.status === 'fulfilled' ? askResult.value?.offers ?? [] : [],
      usdPerXrp('TakerGets', 'TakerPays'),
      'ask',
    );
    const bid = bestPrice(
      bidResult.status === 'fulfilled' ? bidResult.value?.offers ?? [] : [],
      usdPerXrp('TakerPays', 'TakerGets'),
      'bid',
    );
    return midPrice(ask, bid);
  }
}
