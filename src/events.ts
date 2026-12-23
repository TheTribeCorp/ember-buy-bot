import type {
  AffectedNode,
  BurnEvent,
  BuyEvent,
  LedgerNode,
  LiquidityEvent,
  SellEvent,
  TokenConfig,
  TokenEvent,
  TradeSource,
  XrplTransaction,
} from './types.js';

type TokenRef = Pick<TokenConfig, 'issuer' | 'currency'>;
type NodeKind = 'created' | 'modified' | 'deleted';

const EPSILON = 1e-12;

export function rippleDateToMs(date: unknown): number | null {
  const seconds = Number(date);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return (seconds + 946_684_800) * 1000;
}

function issuedMatches(amount: unknown, token: TokenRef): amount is { currency: string; issuer: string; value: string } {
  return (
    !!amount &&
    typeof amount === 'object' &&
    String((amount as any).currency ?? '').toUpperCase() === token.currency.toUpperCase() &&
    String((amount as any).issuer ?? '') === token.issuer
  );
}

function nodeKind(node: AffectedNode): NodeKind | null {
  if (node.CreatedNode) return 'created';
  if (node.ModifiedNode) return 'modified';
  if (node.DeletedNode) return 'deleted';
  return null;
}

function nodeData(node: AffectedNode, kind: NodeKind): LedgerNode {
  return (kind === 'created' ? node.CreatedNode : kind === 'modified' ? node.ModifiedNode : node.DeletedNode)!;
}

function pairMatches(
  asset: { currency?: string; issuer?: string } | undefined,
  asset2: { currency?: string; issuer?: string } | undefined,
  token: TokenRef,
): boolean {
  if (!asset || !asset2) return false;
  const a = { currency: String(asset.currency ?? '').toUpperCase(), issuer: asset.issuer ?? '' };
  const b = { currency: String(asset2.currency ?? '').toUpperCase(), issuer: asset2.issuer ?? '' };
  const isXrp = (item: { currency: string }) => item.currency === 'XRP';
  const isToken = (item: { currency: string; issuer: string }) =>
    item.currency === token.currency.toUpperCase() && item.issuer === token.issuer;
  return (isXrp(a) && isToken(b)) || (isXrp(b) && isToken(a));
}

function amountsFormPool(amount: unknown, amount2: unknown, token: TokenRef): boolean {
  const isXrp = (value: unknown) => typeof value === 'string';
  return (isXrp(amount) && issuedMatches(amount2, token)) || (isXrp(amount2) && issuedMatches(amount, token));
}

interface BalanceAnalysis {
  xrpDeltas: Map<string, bigint>;
  tokenDeltas: Map<string, number>;
  heldBefore: Map<string, number>;
  ammTouched: boolean;
  offerTouched: boolean;
}

function addNumber(map: Map<string, number>, key: string, delta: number): void {
  if (Math.abs(delta) <= EPSILON) return;
  map.set(key, (map.get(key) ?? 0) + delta);
}

function addBigInt(map: Map<string, bigint>, key: string, delta: bigint): void {
  if (delta === 0n) return;
  map.set(key, (map.get(key) ?? 0n) + delta);
}

function analyzeBalances(tx: XrplTransaction, token: TokenRef): BalanceAnalysis {
  const xrpDeltas = new Map<string, bigint>();
  const tokenDeltas = new Map<string, number>();
  const heldBefore = new Map<string, number>();
  let ammTouched = false;
  let offerTouched = false;

  for (const affected of tx.meta?.AffectedNodes ?? []) {
    const kind = nodeKind(affected);
    if (!kind) continue;
    const node = nodeData(affected, kind);
    const entryType = String(node.LedgerEntryType ?? '');
    const previous = node.PreviousFields ?? {};
    const final = kind === 'created' ? node.NewFields ?? {} : node.FinalFields ?? node.NewFields ?? {};

    if (entryType === 'Offer') offerTouched = true;

    if (entryType === 'AccountRoot') {
      const account = String(final.Account ?? previous.Account ?? '');
      if (!account) continue;
      let prev = 0n;
      let next = 0n;
      if (kind === 'created') {
        next = BigInt(node.NewFields?.Balance ?? 0);
      } else if (kind === 'deleted') {
        prev = BigInt(previous.Balance ?? node.FinalFields?.Balance ?? 0);
      } else {
        next = BigInt(final.Balance ?? previous.Balance ?? 0);
        prev = BigInt(previous.Balance ?? final.Balance ?? 0);
      }
      addBigInt(xrpDeltas, account, next - prev);
      continue;
    }

    if (entryType === 'AMM') {
      const asset = final.Asset ?? previous.Asset ?? tx.Asset;
      const asset2 = final.Asset2 ?? previous.Asset2 ?? tx.Asset2;
      if (pairMatches(asset, asset2, token)) ammTouched = true;
      continue;
    }

    if (entryType === 'RippleState') {
      const balanceCurrency = String(
        final.Balance?.currency ?? previous.Balance?.currency ?? node.NewFields?.Balance?.currency ?? '',
      ).toUpperCase();
      if (balanceCurrency !== token.currency.toUpperCase()) continue;

      const low = String(
        final.LowLimit?.issuer ?? previous.LowLimit?.issuer ?? node.NewFields?.LowLimit?.issuer ?? '',
      );
      const high = String(
        final.HighLimit?.issuer ?? previous.HighLimit?.issuer ?? node.NewFields?.HighLimit?.issuer ?? '',
      );
      if (!low || !high) continue;

      let prevValue = 0;
      let nextValue = 0;
      if (kind === 'created') {
        nextValue = Number(node.NewFields?.Balance?.value ?? 0);
      } else if (kind === 'deleted') {
        prevValue = Number(previous.Balance?.value ?? node.FinalFields?.Balance?.value ?? 0);
      } else {
        nextValue = Number(final.Balance?.value ?? previous.Balance?.value ?? 0);
        prevValue = Number(previous.Balance?.value ?? final.Balance?.value ?? 0);
      }
      const lowDelta = nextValue - prevValue;

      // RippleState.Balance is from the low account's perspective.
      if (low === token.issuer) {
        addNumber(tokenDeltas, high, -lowDelta);
        heldBefore.set(high, -prevValue);
      } else if (high === token.issuer) {
        addNumber(tokenDeltas, low, lowDelta);
        heldBefore.set(low, prevValue);
      }
    }
  }

  return { xrpDeltas, tokenDeltas, heldBefore, ammTouched, offerTouched };
}

/** True when the account held no tokens before this transaction and holds some after it. */
function isNewHolder(analysis: BalanceAnalysis, account: string): boolean {
  const before = analysis.heldBefore.get(account) ?? 0;
  const after = before + (analysis.tokenDeltas.get(account) ?? 0);
  return before <= EPSILON && after > EPSILON;
}

function tradeSource(analysis: BalanceAnalysis): TradeSource {
  const parts: string[] = [];
  if (analysis.ammTouched) parts.push('amm');
  if (analysis.offerTouched) parts.push('dex');
  if (parts.length === 0) return 'dex';
  return parts.join('+') as TradeSource;
}

function baseEvent(tx: XrplTransaction) {
  const hash = String(tx.hash ?? '');
  if (!hash) return null;
  return {
    txHash: hash,
    ledgerIndex: Number(tx.ledger_index ?? 0) || 0,
    timestampMs: rippleDateToMs(tx.date) ?? Date.now(),
    account: String(tx.Account ?? ''),
  };
}

function xrpFromField(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const drops = Number(value);
  return Number.isFinite(drops) ? drops / 1_000_000 : null;
}

function tokenFromField(value: unknown, token: TokenRef): number | null {
  if (!issuedMatches(value, token)) return null;
  const amount = Number(value.value);
  return Number.isFinite(amount) ? amount : null;
}

/** Pool reserve changes for an AMMCreate or AMMDeposit on the XRP/token pool. */
function parseLiquidity(
  tx: XrplTransaction,
  token: TokenRef,
): { xrpAdded: number; tokenAdded: number; eventType: 'create' | 'add' } | null {
  const type = tx.TransactionType;
  if (type !== 'AMMCreate' && type !== 'AMMDeposit') return null;
  const eventType = type === 'AMMCreate' ? 'create' : 'add';
  if (!tx.hash) return null;

  // AMMCreate has no Asset/Asset2 fields at the top level, but its Amount and Amount2 identify the pair.
  let poolMatched =
    pairMatches(tx.Asset, tx.Asset2, token) ||
    (type === 'AMMCreate' && amountsFormPool(tx.Amount, tx.Amount2, token));
  let node: LedgerNode | null = null;
  let kind: NodeKind | null = null;

  for (const affected of tx.meta?.AffectedNodes ?? []) {
    const foundKind = nodeKind(affected);
    if (!foundKind) continue;
    const data = nodeData(affected, foundKind);
    if (data.LedgerEntryType !== 'AMM') continue;
    const final = foundKind === 'created' ? data.NewFields ?? {} : data.FinalFields ?? data.NewFields ?? {};
    const previous = data.PreviousFields ?? {};
    if (pairMatches(final.Asset ?? previous.Asset ?? tx.Asset, final.Asset2 ?? previous.Asset2 ?? tx.Asset2, token)) {
      node = data;
      kind = foundKind;
      poolMatched = true;
      break;
    }
  }

  if (!poolMatched) return null;

  let xrpAdded = 0;
  let tokenAdded = 0;

  if (node && kind) {
    const previous = node.PreviousFields ?? {};
    const final = kind === 'created' ? node.NewFields ?? {} : node.FinalFields ?? node.NewFields ?? {};
    for (const field of ['Amount', 'Amount2'] as const) {
      const nextRaw = final[field];
      const prevRaw = previous[field] ?? final[field];
      const nextXrp = xrpFromField(nextRaw);
      if (nextXrp !== null) {
        const prevXrp = kind === 'created' ? 0 : xrpFromField(prevRaw) ?? nextXrp;
        xrpAdded += nextXrp - prevXrp;
        continue;
      }
      const nextToken = tokenFromField(nextRaw, token);
      if (nextToken !== null) {
        const prevToken = kind === 'created' ? 0 : tokenFromField(prevRaw, token) ?? nextToken;
        tokenAdded += nextToken - prevToken;
      }
    }
  } else {
    // Fallback when metadata has no AMM entry. AMMCreate always has both sides.
    const amounts = [tx.Amount, tx.Amount2];
    for (const raw of amounts) {
      const xrp = xrpFromField(raw);
      if (xrp !== null) xrpAdded += xrp;
      const tokens = tokenFromField(raw, token);
      if (tokens !== null) tokenAdded += tokens;
    }
  }

  xrpAdded = Math.max(0, xrpAdded);
  tokenAdded = Math.max(0, tokenAdded);
  if (xrpAdded <= EPSILON && tokenAdded <= EPSILON) return null;

  return { xrpAdded, tokenAdded, eventType };
}

/**
 * Turn one validated XRPL transaction into zero or more Ember Buy Bot events.
 *
 * - DEX and AMM buys/sells come from OfferCreate balance changes and XRP-funded
 *   path payments.
 * - Liquidity adds come from AMMCreate and AMMDeposit pool reserve changes.
 * - Burns are token payments to the issuer (XRPL destroys tokens sent back to
 *   the issuer) or to an address listed in BURN_ADDRESSES.
 */
export function parseTransaction(
  tx: XrplTransaction,
  token: TokenRef,
  burnAddresses: Iterable<string> = [],
): TokenEvent[] {
  if (!tx || tx.meta?.TransactionResult !== 'tesSUCCESS') return [];
  const base = baseEvent(tx);
  if (!base) return [];
  const type = String(tx.TransactionType ?? '');

  if (type === 'AMMCreate' || type === 'AMMDeposit') {
    const liquidity = parseLiquidity(tx, token);
    if (!liquidity) return [];
    const event: LiquidityEvent = {
      kind: 'liquidity',
      ...base,
      xrpAdded: liquidity.xrpAdded,
      tokenAdded: liquidity.tokenAdded,
      eventType: liquidity.eventType,
    };
    return [event];
  }

  if (type !== 'Payment' && type !== 'OfferCreate') return [];

  const analysis = analyzeBalances(tx, token);
  const feeDrops = BigInt(tx.Fee ?? '0');

  if (type === 'Payment') {
    const destination = String(tx.Destination ?? '');
    const burnTargets = new Set<string>([token.issuer, ...burnAddresses]);
    if (destination && destination !== tx.Account && burnTargets.has(destination)) {
      let burned = 0;
      if (destination === token.issuer) {
        const delivered = issuedMatches(tx.meta?.delivered_amount, token) ? tx.meta!.delivered_amount : undefined;
        if (issuedMatches(tx.Amount, token)) {
          burned = Number(tx.Amount.value) || 0;
        } else if (issuedMatches(delivered, token)) {
          burned = Number(delivered.value) || 0;
        }
        const senderLoss = -(analysis.tokenDeltas.get(String(tx.Account ?? '')) ?? 0);
        if (burned > 0 && senderLoss > EPSILON) burned = Math.min(burned, senderLoss);
      } else {
        const received = analysis.tokenDeltas.get(destination) ?? 0;
        burned = Math.max(0, received);
      }
      if (burned > EPSILON) {
        const event: BurnEvent = { kind: 'burn', ...base, tokenAmount: burned };
        return [event];
      }
      return [];
    }

    // XRP-funded path payment that delivers the token to the destination.
    if (destination) {
      const received = analysis.tokenDeltas.get(destination) ?? 0;
      if (received > EPSILON) {
        const payer = String(tx.Account ?? '');
        const payerXrpDelta = analysis.xrpDeltas.get(payer) ?? 0n;
        const xrpSpentDrops = -payerXrpDelta - feeDrops;
        if (xrpSpentDrops > 0n) {
          const xrpAmount = Number(xrpSpentDrops) / 1_000_000;
          const event: BuyEvent = {
            kind: 'buy',
            ...base,
            account: destination,
            tokenAmount: received,
            xrpAmount,
            priceXrp: xrpAmount / received,
            source: tradeSource(analysis),
            newHolder: isNewHolder(analysis, destination),
          };
          return [event];
        }
      }
    }
    return [];
  }

  // OfferCreate: the taker buys when they receive the token and spend XRP.
  const account = String(tx.Account ?? '');
  if (!account) return [];
  const tokenDelta = analysis.tokenDeltas.get(account) ?? 0;
  const accountXrpDelta = analysis.xrpDeltas.get(account) ?? 0n;

  if (tokenDelta > EPSILON) {
    const spentDrops = -accountXrpDelta - feeDrops;
    if (spentDrops <= 0n) return [];
    const xrpAmount = Number(spentDrops) / 1_000_000;
    const event: BuyEvent = {
      kind: 'buy',
      ...base,
      tokenAmount: tokenDelta,
      xrpAmount,
      priceXrp: xrpAmount / tokenDelta,
      source: tradeSource(analysis),
      newHolder: isNewHolder(analysis, account),
    };
    return [event];
  }

  if (tokenDelta < -EPSILON) {
    const receivedDrops = accountXrpDelta + feeDrops;
    if (receivedDrops <= 0n) return [];
    const xrpAmount = Number(receivedDrops) / 1_000_000;
    const tokenAmount = -tokenDelta;
    const event: SellEvent = {
      kind: 'sell',
      ...base,
      tokenAmount,
      xrpAmount,
      priceXrp: xrpAmount / tokenAmount,
      source: tradeSource(analysis),
    };
    return [event];
  }

  return [];
}
