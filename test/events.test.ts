import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTransaction, rippleDateToMs } from '../src/events.js';
import { normalizeStreamTx } from '../src/monitor.js';
import { Store } from '../src/store.js';
import type { XrplTransaction } from '../src/types.js';

const ISSUER = 'rIssuer1111111111111111111111111';
const BUYER = 'rBuyer11111111111111111111111111';
const SELLER = 'rSeller1111111111111111111111111';
const PROVIDER = 'rProvider11111111111111111111111';
const AMM = 'rAmm1111111111111111111111111111';
const TOKEN = { issuer: ISSUER, currency: '5352504C00000000000000000000000000000000' };
const OTHER = { issuer: ISSUER, currency: '4F54485200000000000000000000000000000000' };
const HASH = 'A'.repeat(64);
const DATE = 800_000_000; // Ripple epoch seconds

function tokenValue(value: string, token = TOKEN) {
  return { currency: token.currency, issuer: token.issuer, value };
}

function rippleState(options: {
  low: string;
  high: string;
  prev?: string;
  next?: string;
  token?: { currency: string; issuer: string };
}) {
  const token = options.token ?? TOKEN;
  const finalFields: Record<string, any> = {
    Balance: tokenValue(options.next ?? '0', token),
    LowLimit: { currency: token.currency, issuer: options.low, value: '1000000000' },
    HighLimit: { currency: token.currency, issuer: options.high, value: '0' },
  };
  if (options.prev === undefined) {
    return {
      CreatedNode: {
        LedgerEntryType: 'RippleState',
        LedgerIndex: '1',
        NewFields: {
          Balance: tokenValue(options.next ?? '0', token),
          LowLimit: finalFields.LowLimit,
          HighLimit: finalFields.HighLimit,
        },
      },
    };
  }
  return {
    ModifiedNode: {
      LedgerEntryType: 'RippleState',
      LedgerIndex: '1',
      PreviousFields: { Balance: tokenValue(options.prev, token) },
      FinalFields: finalFields,
    },
  };
}

function accountRoot(account: string, prevDrops: string, nextDrops: string) {
  return {
    ModifiedNode: {
      LedgerEntryType: 'AccountRoot',
      LedgerIndex: '2',
      PreviousFields: { Balance: prevDrops },
      FinalFields: { Account: account, Balance: nextDrops },
    },
  };
}

function ammNode(options: {
  prevAmount?: string;
  nextAmount: string;
  prevToken?: string;
  nextToken: string;
  created?: boolean;
}) {
  const finalFields = {
    Asset: { currency: 'XRP' },
    Asset2: { currency: TOKEN.currency, issuer: TOKEN.issuer },
    Amount: options.nextAmount,
    Amount2: tokenValue(options.nextToken),
  };
  if (options.created) {
    return {
      CreatedNode: { LedgerEntryType: 'AMM', LedgerIndex: '3', NewFields: finalFields },
    };
  }
  const previousFields: Record<string, any> = {};
  if (options.prevAmount !== undefined) previousFields.Amount = options.prevAmount;
  if (options.prevToken !== undefined) previousFields.Amount2 = tokenValue(options.prevToken);
  return {
    ModifiedNode: {
      LedgerEntryType: 'AMM',
      LedgerIndex: '3',
      PreviousFields: previousFields,
      FinalFields: finalFields,
    },
  };
}

function baseTx(overrides: Partial<XrplTransaction>): XrplTransaction {
  return {
    hash: HASH,
    ledger_index: 100,
    date: DATE,
    fee: undefined,
    Fee: '12',
    meta: { TransactionResult: 'tesSUCCESS', AffectedNodes: [] },
    ...overrides,
  } as XrplTransaction;
}

test('OfferCreate buy on the AMM: issuer on the low side of the trust line', () => {
  const tx = baseTx({
    TransactionType: 'OfferCreate',
    Account: BUYER,
    TakerGets: '2500000',
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(BUYER, '10000000', '7499988'),
        rippleState({ low: ISSUER, high: BUYER, prev: '-100', next: '-200' }),
        ammNode({ prevAmount: '1000000000', nextAmount: '1002500000', prevToken: '500000', nextToken: '499900' }),
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'buy');
  if (event.kind !== 'buy') return;
  assert.equal(event.account, BUYER);
  assert.equal(event.tokenAmount, 100);
  assert.ok(Math.abs(event.xrpAmount - 2.5) < 1e-12);
  assert.ok(Math.abs(event.priceXrp - 0.025) < 1e-12);
  assert.equal(event.source, 'amm');
  assert.equal(event.newHolder, false);
});

test('OfferCreate sell on the DEX: issuer on the high side, fee is added back', () => {
  const tx = baseTx({
    TransactionType: 'OfferCreate',
    Account: SELLER,
    TakerPays: '2500000',
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(SELLER, '10000000', '12499988'),
        rippleState({ low: SELLER, high: ISSUER, prev: '250', next: '150' }),
        {
          DeletedNode: {
            LedgerEntryType: 'Offer',
            LedgerIndex: '4',
            FinalFields: { Account: BUYER },
          },
        },
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'sell');
  if (event.kind !== 'sell') return;
  assert.equal(event.account, SELLER);
  assert.equal(event.tokenAmount, 100);
  assert.ok(Math.abs(event.xrpAmount - 2.5) < 1e-12);
  assert.equal(event.source, 'dex');
});

test('XRP-funded path payment delivers tokens to the destination: buy', () => {
  const tx = baseTx({
    TransactionType: 'Payment',
    Account: SELLER,
    Destination: BUYER,
    Amount: '5000012',
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(SELLER, '10000000', '4999988'),
        rippleState({ low: ISSUER, high: BUYER, prev: '-50', next: '-250' }),
        { ModifiedNode: { LedgerEntryType: 'Offer', LedgerIndex: '5', FinalFields: {} } },
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'buy');
  if (event.kind !== 'buy') return;
  assert.equal(event.account, BUYER);
  assert.equal(event.tokenAmount, 200);
  assert.ok(Math.abs(event.xrpAmount - 5) < 1e-12);
  assert.equal(event.source, 'dex');
  assert.equal(event.newHolder, false);
});

test('OfferCreate that creates a trust line marks the buyer as a new holder', () => {
  const tx = baseTx({
    TransactionType: 'OfferCreate',
    Account: BUYER,
    TakerGets: '2500000',
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(BUYER, '10000000', '7499988'),
        rippleState({ low: ISSUER, high: BUYER, next: '-200' }),
        ammNode({ prevAmount: '1000000000', nextAmount: '1002500000', prevToken: '500000', nextToken: '499900' }),
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'buy');
  if (event.kind !== 'buy') return;
  assert.equal(event.account, BUYER);
  assert.equal(event.tokenAmount, 200);
  assert.equal(event.newHolder, true);
});

test('Payment of tokens back to the issuer is a burn, not a buy', () => {
  const tx = baseTx({
    TransactionType: 'Payment',
    Account: SELLER,
    Destination: ISSUER,
    Amount: tokenValue('50'),
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(SELLER, '10000000', '9999988'),
        rippleState({ low: SELLER, high: ISSUER, prev: '100', next: '50' }),
        {
          ModifiedNode: {
            LedgerEntryType: 'AccountRoot',
            FinalFields: { Account: ISSUER, Balance: '50000000' },
            PreviousFields: { Balance: '50000000' },
          },
        },
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'burn');
  if (event.kind !== 'burn') return;
  assert.equal(event.account, SELLER);
  assert.equal(event.tokenAmount, 50);
});

test('Payment to a configured burn address uses the received token amount', () => {
  const dead = 'rDead111111111111111111111111111';
  const tx = baseTx({
    TransactionType: 'Payment',
    Account: SELLER,
    Destination: dead,
    Amount: tokenValue('25'),
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        rippleState({ low: ISSUER, high: dead, next: '-25' }),
        rippleState({ low: SELLER, high: ISSUER, prev: '100', next: '75' }),
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN, [dead]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'burn');
  if (events[0]!.kind === 'burn') assert.equal(events[0]!.tokenAmount, 25);
});

test('Issuer mint payment is not a buy', () => {
  const tx = baseTx({
    TransactionType: 'Payment',
    Account: ISSUER,
    Destination: BUYER,
    Amount: tokenValue('1000'),
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(ISSUER, '10000000', '9999988'),
        rippleState({ low: BUYER, high: ISSUER, prev: '0', next: '1000' }),
      ],
    },
  });
  assert.deepEqual(parseTransaction(tx, TOKEN), []);
});

test('AMMCreate reports initial XRP and token liquidity', () => {
  const tx = baseTx({
    TransactionType: 'AMMCreate',
    Account: PROVIDER,
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [ammNode({ created: true, nextAmount: '10000000', nextToken: '1000000' })],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'liquidity');
  if (event.kind !== 'liquidity') return;
  assert.equal(event.eventType, 'create');
  assert.equal(event.xrpAdded, 10);
  assert.equal(event.tokenAdded, 1_000_000);
});

test('AMMCreate falls back to top-level amounts when metadata has no AMM node', () => {
  const tx = baseTx({
    TransactionType: 'AMMCreate',
    Account: PROVIDER,
    Amount: '25000000',
    Amount2: tokenValue('5000000'),
    meta: { TransactionResult: 'tesSUCCESS', AffectedNodes: [] },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'liquidity');
  if (event.kind !== 'liquidity') return;
  assert.equal(event.eventType, 'create');
  assert.equal(event.xrpAdded, 25);
  assert.equal(event.tokenAdded, 5_000_000);
});

test('AMMDeposit reports actual pool reserve changes, including two-sided deposits', () => {
  const tx = baseTx({
    TransactionType: 'AMMDeposit',
    Account: PROVIDER,
    Asset: { currency: 'XRP' },
    Asset2: { currency: TOKEN.currency, issuer: TOKEN.issuer },
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        ammNode({ prevAmount: '1000000000', nextAmount: '1500000000', prevToken: '500000', nextToken: '550000' }),
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'liquidity');
  if (event.kind !== 'liquidity') return;
  assert.equal(event.eventType, 'add');
  assert.equal(event.xrpAdded, 500);
  assert.equal(event.tokenAdded, 50_000);
});

test('AMMDeposit of only the token reports zero XRP added', () => {
  const tx = baseTx({
    TransactionType: 'AMMDeposit',
    Account: PROVIDER,
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        ammNode({ nextAmount: '1500000000', prevToken: '550000', nextToken: '600000' }),
      ],
    },
  });

  const events = parseTransaction(tx, TOKEN);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.kind, 'liquidity');
  if (event.kind !== 'liquidity') return;
  assert.equal(event.xrpAdded, 0);
  assert.equal(event.tokenAdded, 50_000);
});

test('AMMWithdraw, failed transactions, and other markets are ignored', () => {
  const withdraw = baseTx({
    TransactionType: 'AMMWithdraw',
    Account: PROVIDER,
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        ammNode({ prevAmount: '1500000000', nextAmount: '1000000000', prevToken: '550000', nextToken: '500000' }),
      ],
    },
  });
  assert.deepEqual(parseTransaction(withdraw, TOKEN), []);

  const failed = baseTx({
    TransactionType: 'OfferCreate',
    Account: BUYER,
    meta: { TransactionResult: 'tecUNFUNDED_OFFER', AffectedNodes: [] },
  });
  assert.deepEqual(parseTransaction(failed, TOKEN), []);

  const otherToken = baseTx({
    TransactionType: 'OfferCreate',
    Account: BUYER,
    meta: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(BUYER, '10000000', '7499988'),
        rippleState({ low: ISSUER, high: BUYER, prev: '-100', next: '-200', token: OTHER }),
      ],
    },
  });
  assert.deepEqual(parseTransaction(otherToken, TOKEN), []);
});

test('Ripple epoch dates convert to Unix milliseconds', () => {
  assert.equal(rippleDateToMs(0), null);
  assert.equal(rippleDateToMs(DATE), (DATE + 946_684_800) * 1000);
});

test('Stream messages normalize from v1 and v2, including metaData', () => {
  const v1 = normalizeStreamTx({
    type: 'transaction',
    transaction: { TransactionType: 'OfferCreate', Account: BUYER },
    metaData: { TransactionResult: 'tesSUCCESS', AffectedNodes: [] },
    hash: HASH,
    ledger_index: 123,
    validated: true,
  });
  assert.ok(v1);
  assert.equal(v1.TransactionType, 'OfferCreate');
  assert.equal(v1.meta?.TransactionResult, 'tesSUCCESS');
  assert.equal(v1.ledger_index, 123);

  const v2 = normalizeStreamTx({
    type: 'transaction',
    tx_json: { TransactionType: 'Payment', Account: SELLER },
    meta: { TransactionResult: 'tesSUCCESS', AffectedNodes: [] },
    hash: 'B'.repeat(64),
    ledger_index: 124,
    validated: true,
  });
  assert.ok(v2);
  assert.equal(v2.TransactionType, 'Payment');
  assert.equal(v2.hash, 'B'.repeat(64));
  assert.equal(v2.ledger_index, 124);
});

test('Store dedupes events, sums 24h volume, and tracks burns and ledger progress', () => {
  const store = new Store(':memory:');
  try {
    assert.equal(store.claimEvent(HASH, 'buy:acct', 100), true);
    assert.equal(store.claimEvent(HASH, 'buy:acct', 100), false);
    const now = Date.now();
    const trade = {
      tokenId: 1,
      txHash: HASH,
      ledgerIndex: 100,
      timestampMs: now - 1000,
      account: 'acct',
      side: 'buy' as const,
      source: 'amm',
      tokenAmount: 100,
      xrpAmount: 2.5,
      priceXrp: 0.025,
    };
    store.insertTrade(trade);
    store.insertTrade(trade);
    store.insertTrade({ ...trade, txHash: 'B'.repeat(64), side: 'sell', xrpAmount: 1.5, timestampMs: now - 2000 });
    store.insertTrade({ ...trade, txHash: 'C'.repeat(64), xrpAmount: 100, timestampMs: now - 25 * 60 * 60 * 1000 });
    assert.equal(store.volume24hXrp(1, now), 4);
    assert.equal(store.volume24hXrp(2, now), 0, 'volume is kept per token');
    assert.equal(store.lastTradePrice(1), 0.025);
    assert.equal(store.lastTradePrice(2), null);

    store.insertBurn({ tokenId: 1, txHash: 'D'.repeat(64), ledgerIndex: 101, timestampMs: now, account: 'acct', tokenAmount: 25 });
    store.insertBurn({ tokenId: 1, txHash: 'D'.repeat(64), ledgerIndex: 101, timestampMs: now, account: 'acct', tokenAmount: 25 });
    assert.equal(store.burnedTotalTracked(1), 25);
    assert.equal(store.burnedTotalTracked(2), 0, 'burns are kept per token');

    const tokenA = store.upsertToken({ issuer: 'rIssuerA', currency: 'AAA', symbol: 'AAA', name: 'AAA' });
    const tokenB = store.upsertToken({ issuer: 'rIssuerB', currency: 'BBB', symbol: 'BBB', name: 'BBB' });
    assert.equal(store.upsertToken({ issuer: 'rIssuerA', currency: 'AAA', symbol: 'AAA', name: 'AAA' }).id, tokenA.id);
    store.enableChat('-100', 'Group');
    store.addChatToken('-100', tokenA.id);
    store.addChatToken('-100', tokenB.id);
    assert.equal(store.listChatTokens('-100').length, 2);
    assert.equal(store.listTokenChats(tokenA.id).length, 1);
    assert.equal(store.listTokenChats(tokenB.id).length, 1);
    store.enableChat('-200', 'Other group');
    assert.equal(store.listChatsWithoutTokens().length, 1);
    store.disableChat('-200');
    store.addChatToken('-200', tokenA.id);
    assert.equal(store.listTokenChats(tokenA.id).length, 1, 'disabled chats get no alerts');
    assert.equal(store.listChatTokens('-200').length, 1, 'the link is kept while the chat is off');

    store.setLastSeenLedger(200);
    store.setLastSeenLedger(150);
    assert.equal(store.getLastSeenLedger(), 200);

    store.enableChat('-100', 'Group');
    assert.equal(store.listEnabledChats().length, 1);
    store.disableChat('-100');
    assert.equal(store.listEnabledChats().length, 0);
  } finally {
    store.close();
  }
});
