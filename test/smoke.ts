/**
 * End-to-end smoke test. Starts the built bot against a mock Telegram API,
 * a mock XRPL JSON-RPC server, and a mock XRPL WebSocket stream.
 *
 * Run: npm run build && npm run smoke
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { WebSocketServer, type WebSocket } from 'ws';
import { tickerToCurrency } from '../src/format.js';

const ROOT = process.cwd();
const DB_PATH = path.join(ROOT, 'data', 'smoke-test.sqlite');
const BOT_TOKEN = '123456:TEST_TOKEN';
// Valid XRPL address format: base58 characters only (no 0, O, I, or lowercase l).
const ISSUER = 'rA1suer111111111111111111111111';
const AMM = 'rAmm111111111111111111111111111';
const BUYER = 'rBuyer11111111111111111111111111';
const SELLER = 'rSe11er111111111111111111111111';
const BURNER = 'rBurner1111111111111111111111111';
const HOLDER1 = 'rHo1der111111111111111111111111';
const HOLDER3 = 'rHo1der333333333333333333333333';
const HOLDER4 = 'rHo1der444444444444444444444444';
const ADMIN_ID = 42;
const CHAT_ID = -1001;
const ISSUER2 = 'rA1suer222222222222222222222222';
const ADMIN2_ID = 43;
const CHAT2_ID = -1002;
const BUYER2 = 'rBuyer2222222222222222222222222';
const BUYER3 = 'rBuyer3333333333333333333333333';
const CURRENCY = tickerToCurrency('SRPL');
const CURRENCY2 = tickerToCurrency('TWO');
const SMALL_HASH = 'E'.repeat(64);
const TWO_HASH = 'F'.repeat(64);
const RLUSD_ISSUER = 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De';
const RLUSD_CURRENCY = '524C555344000000000000000000000000000000';
const BUY_HASH = 'A'.repeat(64);
const LIQ_HASH = 'B'.repeat(64);
const BURN_HASH = 'C'.repeat(64);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rippleNow(): number {
  return Math.floor(Date.now() / 1000) - 946_684_800;
}

function tokenValue(value: string, currency = CURRENCY, issuer = ISSUER) {
  return { currency, issuer, value };
}

function tokenRippleState(options: {
  low: string;
  high: string;
  prev: string;
  next: string;
  currency?: string;
  issuer?: string;
}) {
  const currency = options.currency ?? CURRENCY;
  const issuer = options.issuer ?? ISSUER;
  return {
    ModifiedNode: {
      LedgerEntryType: 'RippleState',
      LedgerIndex: '1',
      PreviousFields: { Balance: tokenValue(options.prev, currency, issuer) },
      FinalFields: {
        Balance: tokenValue(options.next, currency, issuer),
        LowLimit: { currency, issuer: options.low, value: '1000000000000' },
        HighLimit: { currency, issuer: options.high, value: '0' },
      },
    },
  };
}

/** OfferCreate that spends XRP and receives a token. */
function makeBuyTx(options: {
  hash: string;
  ledger: number;
  buyer: string;
  xrpDrops: string;
  tokenAmount: string;
  issuer: string;
  currency: string;
}) {
  const next = String(10_000_000 - Number(options.xrpDrops) - 12);
  return {
    type: 'transaction',
    transaction: {
      TransactionType: 'OfferCreate',
      Account: options.buyer,
      Fee: '12',
      TakerGets: options.xrpDrops,
      date: rippleNow(),
    },
    hash: options.hash,
    ledger_index: options.ledger,
    validated: true,
    metaData: {
      TransactionResult: 'tesSUCCESS',
      AffectedNodes: [
        accountRoot(options.buyer, '10000000', next),
        tokenRippleState({
          low: options.issuer,
          high: options.buyer,
          prev: '0',
          next: `-${options.tokenAmount}`,
          currency: options.currency,
          issuer: options.issuer,
        }),
      ],
    },
  };
}

function accountRoot(account: string, prev: string, next: string) {
  return {
    ModifiedNode: {
      LedgerEntryType: 'AccountRoot',
      LedgerIndex: '2',
      PreviousFields: { Balance: prev },
      FinalFields: { Account: account, Balance: next },
    },
  };
}

const buyTx = {
  type: 'transaction',
  transaction: {
    TransactionType: 'OfferCreate',
    Account: BUYER,
    Fee: '12',
    TakerGets: '2500000',
    date: rippleNow(),
  },
  hash: BUY_HASH,
  ledger_index: 1001,
  validated: true,
  // Deliberately use metaData to match older cluster nodes.
  metaData: {
    TransactionResult: 'tesSUCCESS',
    AffectedNodes: [
      accountRoot(BUYER, '10000000', '7499988'),
      tokenRippleState({ low: ISSUER, high: BUYER, prev: '0', next: '-100' }),
      {
        ModifiedNode: {
          LedgerEntryType: 'AMM',
          LedgerIndex: '3',
          PreviousFields: { Amount: '1000000000' },
          FinalFields: {
            Asset: { currency: 'XRP' },
            Asset2: { currency: CURRENCY, issuer: ISSUER },
            Amount: '1002500000',
            Amount2: tokenValue('999900'),
          },
        },
      },
    ],
  },
};

const liquidityTx = {
  type: 'transaction',
  tx_json: {
    TransactionType: 'AMMDeposit',
    Account: SELLER,
    Fee: '12',
    Asset: { currency: 'XRP' },
    Asset2: { currency: CURRENCY, issuer: ISSUER },
    date: rippleNow(),
  },
  hash: LIQ_HASH,
  ledger_index: 1002,
  validated: true,
  meta: {
    TransactionResult: 'tesSUCCESS',
    AffectedNodes: [
      {
        ModifiedNode: {
          LedgerEntryType: 'AMM',
          LedgerIndex: '3',
          PreviousFields: {
            Amount: '1002500000',
            Amount2: tokenValue('999900'),
          },
          FinalFields: {
            Asset: { currency: 'XRP' },
            Asset2: { currency: CURRENCY, issuer: ISSUER },
            Amount: '1502500000',
            Amount2: tokenValue('1049900'),
          },
        },
      },
    ],
  },
};

const burnTx = {
  type: 'transaction',
  transaction: {
    TransactionType: 'Payment',
    Account: BURNER,
    Destination: ISSUER,
    Amount: tokenValue('50'),
    Fee: '12',
    date: rippleNow(),
  },
  hash: BURN_HASH,
  ledger_index: 1003,
  validated: true,
  meta: {
    TransactionResult: 'tesSUCCESS',
    AffectedNodes: [
      accountRoot(BURNER, '10000000', '9999988'),
      tokenRippleState({ low: BURNER, high: ISSUER, prev: '100', next: '50' }),
    ],
  },
};

const smallBuyTx = makeBuyTx({
  hash: SMALL_HASH,
  ledger: 1005,
  buyer: BUYER2,
  xrpDrops: '500000',
  tokenAmount: '500',
  issuer: ISSUER,
  currency: CURRENCY,
});

const twoBuyTx = makeBuyTx({
  hash: TWO_HASH,
  ledger: 1006,
  buyer: BUYER3,
  xrpDrops: '1500000',
  tokenAmount: '2000',
  issuer: ISSUER2,
  currency: CURRENCY2,
});

const unrelatedTx = {
  type: 'transaction',
  transaction: {
    TransactionType: 'Payment',
    Account: SELLER,
    Destination: BURNER,
    Amount: '1000000',
    Fee: '12',
    date: rippleNow(),
  },
  hash: 'D'.repeat(64),
  ledger_index: 1004,
  validated: true,
  meta: { TransactionResult: 'tesSUCCESS', AffectedNodes: [] },
};

interface SentCall {
  method: string;
  payload: Record<string, any>;
}

const sent: SentCall[] = [];
const edits: SentCall[] = [];
const answers: Array<Record<string, any>> = [];
const profile: { description?: string; short?: string; photo?: boolean } = {};
let queuedUpdates: Array<Record<string, any>> = [];
let updateWaiter: (() => void) | null = null;
let nextUpdateId = 1;
let nextMessageId = 100;

function wakeUpdates(): void {
  const waiter = updateWaiter;
  updateWaiter = null;
  waiter?.();
}

function queueUpdate(update: Record<string, any>): void {
  queuedUpdates.push({ update_id: nextUpdateId++, ...update });
  wakeUpdates();
}

function groupMessage(
  fromId: number,
  fields: Record<string, any>,
  chatId: number = CHAT_ID,
  title = 'Ember Test Group',
): Record<string, any> {
  return {
    message: {
      message_id: nextMessageId++,
      chat: { id: chatId, type: 'supergroup', title },
      from: { id: fromId, is_bot: false, first_name: fromId === ADMIN_ID || fromId === ADMIN2_ID ? 'Admin' : 'Member' },
      ...fields,
    },
  };
}

function callbackUpdate(fromId: number, data: string, chatId: number = CHAT_ID): Record<string, any> {
  return {
    callback_query: {
      id: `cb-${nextUpdateId}`,
      from: { id: fromId, is_bot: false, first_name: 'User' },
      message: { message_id: 70, chat: { id: chatId, type: 'supergroup', title: 'Ember Test Group' } },
      data,
    },
  };
}

function telegramResult(method: string, payload: Record<string, any>): unknown {
  if (method === 'getMe') return { id: 999, is_bot: true, first_name: 'Ember Buy Bot', username: 'ember_buy_test_bot' };
  if (method === 'getUpdates') return [];
  if (method === 'getChatMember') {
    const chatId = String(payload.chat_id);
    const userId = String(payload.user_id);
    // Each group has its own admin. Admin 42 is not an admin in group 2.
    const isGroupAdmin =
      (chatId === String(CHAT_ID) && userId === String(ADMIN_ID)) ||
      (chatId === String(CHAT2_ID) && userId === String(ADMIN2_ID));
    return { status: isGroupAdmin ? 'administrator' : 'member' };
  }
  if (method === 'answerCallbackQuery') {
    answers.push(payload);
    return true;
  }
  if (method === 'setMyCommands') return true;
  if (method === 'setMyDescription') {
    profile.description = String(payload.description ?? '');
    return true;
  }
  if (method === 'setMyShortDescription') {
    profile.short = String(payload.short_description ?? '');
    return true;
  }
  if (method === 'setMyProfilePhoto') {
    profile.photo = true;
    return true;
  }
  if (method === 'editMessageText') {
    edits.push({ method, payload });
    return { message_id: payload.message_id, chat: { id: payload.chat_id }, text: payload.text };
  }
  if (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendAnimation' || method === 'sendDocument') {
    sent.push({ method, payload });
    if (method === 'sendMessage') return { message_id: nextMessageId++, chat: { id: payload.chat_id }, text: payload.text };
    return { message_id: nextMessageId++, chat: { id: payload.chat_id } };
  }
  return true;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', async () => {
    let body: Record<string, any> = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      let result: unknown;
      switch (body.method) {
        case 'server_info':
          result = { info: { validated_ledger: { seq: 1000 } } };
          break;
        case 'ledger':
          result = { ledger: { ledger_index: body.params?.[0]?.ledger_index ?? 1000, transactions: [] } };
          break;
        case 'amm_info':
          result = {
            amm: {
              account: AMM,
              amount: '1000000000',
              amount2: tokenValue('1000000'),
              trading_fee: 300,
              lp_token: { currency: '039C5FA5B7E5D2A66A5A5E4F3E1F5B7B7C000001', issuer: AMM, value: '1000000' },
            },
          };
          break;
        case 'gateway_balances': {
          const account = body.params?.[0]?.account;
          if (account === ISSUER) result = { account, obligations: { [CURRENCY]: '1000000' } };
          else if (account === ISSUER2) result = { account, obligations: { [CURRENCY2]: '500000' } };
          else result = { account, obligations: {} };
          break;
        }
        case 'account_lines':
          result = {
            account: ISSUER,
            lines: [
              { account: HOLDER1, balance: '-600000', currency: CURRENCY, limit: '1000000000', limit_peer: '0' },
              { account: AMM, balance: '-300000', currency: CURRENCY, limit: '0', limit_peer: '1000000000' },
              { account: HOLDER3, balance: '-99999', currency: CURRENCY, limit: '1000000000', limit_peer: '0' },
              { account: HOLDER4, balance: '0', currency: CURRENCY, limit: '1000000000', limit_peer: '0' },
            ],
          };
          break;
        case 'book_offers': {
          const request = body.params?.[0] ?? {};
          const isRlusd = (asset: any) => asset?.currency === RLUSD_CURRENCY;
          if (isRlusd(request.taker_pays)) {
            result = {
              offers: [
                {
                  TakerGets: '1000000',
                  TakerPays: { currency: RLUSD_CURRENCY, issuer: RLUSD_ISSUER, value: '2' },
                },
              ],
            };
          } else if (isRlusd(request.taker_gets)) {
            result = {
              offers: [
                {
                  TakerGets: { currency: RLUSD_CURRENCY, issuer: RLUSD_ISSUER, value: '2' },
                  TakerPays: '1000000',
                },
              ],
            };
          } else {
            result = { offers: [] };
          }
          break;
        }
        default:
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: { error: 'unknownCommand', error_message: `Mock has no ${body.method}` } }));
          return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result }));
      return;
    }

    const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(url.pathname);
    if (match) {
      const method = match[1];
      if (method === 'getUpdates') {
        const offset = Number(body.offset ?? 0);
        const take = () => {
          const out = queuedUpdates.filter((u) => u.update_id >= offset);
          queuedUpdates = queuedUpdates.filter((u) => u.update_id < offset);
          return out;
        };
        let updates = take();
        if (!updates.length) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 250);
            updateWaiter = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          updates = take();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: updates }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: telegramResult(method, body) }));
      return;
    }

    res.writeHead(404).end('not found');
  });
});

let bot: ChildProcess | null = null;
let wss: WebSocketServer | null = null;
let botLog = '';
let botExited = false;
let subscribed = false;
const subscribeRequests: Array<Record<string, any>> = [];

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    if (botExited) throw new Error(`Bot exited while waiting for: ${label}\n${botLog.slice(-3000)}`);
    await sleep(40);
  }
  throw new Error(`Timed out waiting for: ${label}\nRecent bot log:\n${botLog.slice(-3000)}`);
}

async function sendCommandAndWait(
  fields: Record<string, any>,
  check: (call: SentCall) => boolean,
  label: string,
  timeoutMs = 10_000,
  chatId: number = CHAT_ID,
  fromId: number = ADMIN_ID,
): Promise<SentCall> {
  const before = sent.length;
  queueUpdate(groupMessage(fromId, fields, chatId));
  await waitFor(() => sent.slice(before).some(check), label, timeoutMs);
  return sent.slice(before).find(check)!;
}

async function sendCallbackAndWait(
  fromId: number,
  chatId: number,
  data: string,
  check: (call: SentCall) => boolean,
  label: string,
): Promise<SentCall> {
  const before = sent.length;
  queueUpdate(callbackUpdate(fromId, data, chatId));
  await waitFor(() => sent.slice(before).some(check), label);
  return sent.slice(before).find(check)!;
}

async function main(): Promise<void> {
  for (const suffix of ['', '-shm', '-wal']) fs.rmSync(DB_PATH + suffix, { force: true });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss!.once('listening', resolve));
  const wsPort = (wss.address() as AddressInfo).port;

  let streamSocket: WebSocket | null = null;
  wss.on('connection', (socket) => {
    streamSocket = socket;
    socket.on('message', (data) => {
      try {
        const message = JSON.parse(String(data));
        if (message.command === 'subscribe') {
          subscribed = true;
          subscribeRequests.push(message);
        }
      } catch {
        /* ignore */
      }
    });
  });

  bot = spawn(process.execPath, ['dist/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_API_BASE: `http://127.0.0.1:${port}`,
      TOKEN_ISSUER: ISSUER,
      TOKEN_TICKER: 'SRPL',
      TOKEN_NAME: 'SRPL Test',
      TOKEN_URL: 'https://launchpad.test/token',
      XRPL_RPC_URL: `http://127.0.0.1:${port}/rpc`,
      XRPL_WSS_URL: `ws://127.0.0.1:${wsPort}`,
      XRPL_EXPLORER_URL: 'https://explorer.test',
      DB_PATH,
      ADMIN_USER_IDS: '',
      METRICS_TTL_MS: '1',
      MAX_BACKFILL_LEDGERS: '2',
      TELEGRAM_CHAT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bot.stdout?.on('data', (chunk) => (botLog += String(chunk)));
  bot.stderr?.on('data', (chunk) => (botLog += String(chunk)));
  bot.on('exit', () => (botExited = true));

  await waitFor(() => subscribed, 'XRPL WebSocket subscription');
  await waitFor(
    () => subscribeRequests.some((message) => Array.isArray(message.accounts) && message.accounts.includes(ISSUER)),
    'token account subscription',
  );
  {
    assert.ok(!subscribeRequests.some((message) => Array.isArray(message.streams) && message.streams.includes('transactions')), 'bot must not use the full transactions stream');
    const streamRequest = subscribeRequests.find((message) => Array.isArray(message.streams));
    assert.deepEqual(streamRequest?.streams, ['ledger'], 'bot should only use the ledger stream');
    const accountRequest = subscribeRequests.find((message) => Array.isArray(message.accounts));
    for (const account of [ISSUER, AMM, HOLDER1, HOLDER3, HOLDER4]) {
      assert.ok(accountRequest!.accounts.includes(account), `watch list should include ${account}`);
    }
    console.log('PASS bot uses the ledger stream and watches only token accounts');
  }
  await waitFor(() => botLog.includes('Telegram bot @ember_buy_test_bot is running'), 'bot startup');
  assert.ok(profile.description && profile.description.length <= 512, 'description should fit 512 characters');
  assert.ok(profile.description.includes('/addtoken') && profile.description.includes('https://t.me/emberlaunchbot'), 'description should explain usage and link the launchpad bot');
  assert.ok(profile.short && profile.short.length <= 120 && profile.short.includes('@Emberlaunchbot'), 'short description should fit 120 characters and name the launchpad bot');
  assert.ok(profile.photo, 'profile photo should be uploaded');
  console.log('PASS bot started and subscribed to the XRPL stream');
  console.log('PASS bot description, short description, and logo set');

  // 1. Group admin sends /start: the chat is registered and receives a welcome.
  await sendCommandAndWait({ text: '/start' }, (c) => c.method === 'sendMessage' && String(c.payload.text).includes('Alerts are on'), 'group /start welcome');
  console.log('PASS /start enabled alerts for the group');

  // 2. Non-admin cannot change settings.
  {
    const before = sent.length;
    queueUpdate(groupMessage(777, { text: '/enable' }));
    await waitFor(() => sent.slice(before).some((c) => c.method === 'sendMessage' && String(c.payload.text).includes('Only a group admin')), 'non-admin rejection');
    console.log('PASS non-admin setting change rejected');
  }

  // 3. Set the buy photo by sending a photo after /setbuyimage.
  {
    const before = sent.length;
    queueUpdate(groupMessage(ADMIN_ID, { text: '/setbuyimage' }));
    await waitFor(() => sent.slice(before).some((c) => String(c.payload.text).includes('Send a photo or GIF')), 'buy image prompt');
    const mediaBefore = sent.length;
    queueUpdate(groupMessage(ADMIN_ID, { photo: [{ file_id: 'small' }, { file_id: 'buy-file' }] }));
    await waitFor(
      () => sent.slice(mediaBefore).some((c) => c.method === 'sendPhoto' && c.payload.photo === 'buy-file' && String(c.payload.caption).includes('BUY')),
      'buy image preview',
    );
    console.log('PASS custom buy photo uploaded and previewed');
  }

  // 4. Set the buy emoji.
  await sendCommandAndWait({ text: '/setemoji buy 🚀' }, (c) => c.method === 'sendMessage' && String(c.payload.text).includes('Buy emoji set'), 'buy emoji confirmation');
  console.log('PASS custom buy emoji saved');

  // 5. Set the liquidity GIF (animation).
  {
    const before = sent.length;
    queueUpdate(groupMessage(ADMIN_ID, { text: '/setliqimage' }));
    await waitFor(() => sent.slice(before).some((c) => String(c.payload.text).includes('Send a photo or GIF')), 'liquidity image prompt');
    const mediaBefore = sent.length;
    queueUpdate(groupMessage(ADMIN_ID, { animation: { file_id: 'liq-gif', file_unique_id: 'u2' } }));
    await waitFor(
      () => sent.slice(mediaBefore).some((c) => c.method === 'sendAnimation' && c.payload.animation === 'liq-gif' && String(c.payload.caption).includes('LIQUIDITY ADDED')),
      'liquidity GIF preview',
    );
    console.log('PASS custom liquidity GIF uploaded and previewed');
  }

  // 6. Set the burn GIF sent as a document with image/gif MIME type.
  {
    const before = sent.length;
    queueUpdate(groupMessage(ADMIN_ID, { text: '/setburnimage' }));
    await waitFor(() => sent.slice(before).some((c) => String(c.payload.text).includes('Send a photo or GIF')), 'burn image prompt');
    const mediaBefore = sent.length;
    queueUpdate(
      groupMessage(ADMIN_ID, {
        document: { file_id: 'burn-gif', file_unique_id: 'u3', mime_type: 'image/gif', file_name: 'burn.gif' },
      }),
    );
    await waitFor(
      () => sent.slice(mediaBefore).some((c) => c.method === 'sendDocument' && c.payload.document === 'burn-gif' && String(c.payload.caption).includes('BURN')),
      'burn GIF preview',
    );
    console.log('PASS custom burn GIF (sent as file) uploaded and previewed');
  }

  // 6b. A second group with its own admin starts and tracks a second token.
  {
    await sendCommandAndWait(
      { text: '/start' },
      (c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text).includes('Alerts are on in this chat for <b>$SRPL</b>'),
      'second group /start',
      10_000,
      CHAT2_ID,
      ADMIN2_ID,
    );
    const added = await sendCommandAndWait(
      { text: `/addtoken ${ISSUER2}` },
      (c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text).includes('Now tracking <b>$TWO</b>'),
      '/addtoken in second group',
      10_000,
      CHAT2_ID,
      ADMIN2_ID,
    );
    assert.ok(String(added.payload.text).includes(ISSUER2), 'addtoken reply should show the issuer');

    // The first group's admin is not an admin in the second group.
    const answerBefore = answers.length;
    queueUpdate(callbackUpdate(ADMIN_ID, 'bs:minbuy', CHAT2_ID));
    await waitFor(() => answers.length > answerBefore && answers[answers.length - 1]!.show_alert === true, 'non-admin settings callback rejected');
    assert.ok(String(answers[answers.length - 1]!.text).includes('Only a group admin'), 'non-admin callback should be rejected');

    const settings = await sendCommandAndWait(
      { text: '/buysettings' },
      (c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text).includes('Buy settings'),
      'second group settings',
      10_000,
      CHAT2_ID,
      ADMIN2_ID,
    );
    const text = String(settings.payload.text);
    assert.ok(text.includes('$SRPL') && text.includes('$TWO'), 'second group should list both tokens');
    assert.ok(text.includes('Min buy for alerts: <b>0 XRP</b>'), 'second group should use the default min buy');
    const buttons = JSON.stringify(settings.payload.reply_markup);
    for (const data of ['bs:addtoken', 'bs:minbuy', 'bs:tg', 'bs:x', 'bs:chart', 'bs:emoji', 'bs:media', 'bs:preview']) {
      assert.ok(buttons.includes(data), `settings menu should have ${data}`);
    }
    console.log('PASS second group /start and /addtoken work with its own admin and settings menu');
  }

  // 6c. The first group sets its own links and minimum buy size through /buysettings.
  {
    await sendCallbackAndWait(ADMIN_ID, CHAT_ID, 'bs:x', (c) => String(c.payload.text).includes('Send the X (Twitter) link'), 'X link prompt');
    await sendCommandAndWait({ text: '@srpl_token' }, (c) => String(c.payload.text).includes('X link set for this chat: https://x.com/srpl_token'), 'X link saved');

    await sendCallbackAndWait(ADMIN_ID, CHAT_ID, 'bs:tg', (c) => String(c.payload.text).includes('Send the Telegram link'), 'Telegram link prompt');
    await sendCommandAndWait({ text: 'https://t.me/srpltest' }, (c) => String(c.payload.text).includes('Telegram link set for this chat'), 'Telegram link saved');

    await sendCallbackAndWait(ADMIN_ID, CHAT_ID, 'bs:minbuy', (c) => String(c.payload.text).includes('smallest buy size in XRP'), 'min buy prompt');
    await sendCommandAndWait({ text: '1' }, (c) => String(c.payload.text).includes('Buy alerts in this chat now start at <b>1 XRP</b>'), 'min buy saved');

    // A bad link keeps the prompt open and explains the error.
    await sendCallbackAndWait(ADMIN_ID, CHAT_ID, 'bs:chart', (c) => String(c.payload.text).includes('Send the Chart / token page link'), 'chart link prompt');
    await sendCommandAndWait({ text: 'not a link' }, (c) => String(c.payload.text).includes('Send a link that starts with https://'), 'bad link rejected');
    await sendCommandAndWait({ text: 'off' }, (c) => String(c.payload.text).includes('Chart link removed for this chat'), 'chart link cleared');

    const settings = await sendCommandAndWait(
      { text: '/buysettings' },
      (c) => String(c.payload.chat_id) === String(CHAT_ID) && String(c.payload.text).includes('Buy settings'),
      'first group settings after changes',
    );
    const text = String(settings.payload.text);
    assert.ok(text.includes('Min buy for alerts: <b>1 XRP</b>'), 'first group should show min buy 1 XRP');
    assert.ok(text.includes('https://x.com/srpl_token'), 'first group should show the X link');
    assert.ok(text.includes('https://t.me/srpltest'), 'first group should show the Telegram link');
    assert.ok(text.includes('Chart / token page: https://launchpad.test/token'), 'cleared chart link should fall back to TOKEN_URL for the environment token');
    assert.ok(text.includes('uploaded photo'), 'first group should show its uploaded buy photo');
    console.log('PASS /buysettings saves X link, Telegram link, and min buy for one group');
  }

  // 6d. The second group cannot add a token for an address with no tokens, and bad input is rejected.
  {
    const bad = await sendCommandAndWait(
      { text: '/addtoken not-an-address' },
      (c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text).includes('not a valid XRPL issuer address'),
      'bad issuer rejected',
      10_000,
      CHAT2_ID,
      ADMIN2_ID,
    );
    assert.ok(String(bad.payload.text).includes('start with "r"'), 'bad issuer message should explain the format');
    const none = await sendCommandAndWait(
      { text: '/addtoken rNoTokens11111111111111111111111' },
      (c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text).includes('no tokens on XRPL Mainnet'),
      'issuer with no tokens rejected',
      10_000,
      CHAT2_ID,
      ADMIN2_ID,
    );
    assert.ok(String(none.payload.text).includes('no tokens'), 'empty issuer message');
  }

  // 7. Stats and holders before trades.
  {
    const stats = await sendCommandAndWait(
      { text: '/stats' },
      (c) => c.method === 'sendMessage' && String(c.payload.text).includes('<b>Ember Buy Bot · $SRPL</b>'),
      '/stats response',
    );
    const text = String(stats.payload.text);
    assert.ok(text.includes('<b>0.001 XRP</b>'), 'price should be 0.001 XRP');
    assert.ok(text.includes('<b>1,000 XRP</b>'), 'market cap should be 1,000 XRP');
    assert.ok(text.includes('Holders: <b>2</b>'), 'two holders excluding the AMM account');
    assert.ok(text.includes('Trust lines: <b>3</b>'), 'three trust lines excluding the AMM account');
    assert.ok(text.includes('Supply: <b>1M SRPL</b>'), 'supply from gateway_balances');

    const holders = await sendCommandAndWait(
      { text: '/holders' },
      (c) => c.method === 'sendMessage' && String(c.payload.text).includes('Top holders · $SRPL'),
      '/holders response',
    );
    const holdersText = String(holders.payload.text);
    assert.ok(holdersText.includes('https://explorer.test/accounts/' + HOLDER1), 'top holder should be linked');
    assert.ok(holdersText.includes('60.00%'), 'top holder should show 60%');
    assert.ok(holdersText.includes(HOLDER4) === false, 'zero-balance trust line should not be a top holder');
    console.log('PASS /stats and /holders show price, market cap, supply, holders, and trust lines');
  }

  // 8. Live buy through the stream: custom buy photo, emoji, volume, and dedupe.
  assert.ok(streamSocket, 'stream socket should be connected');
  {
    const before = sent.length;
    streamSocket!.send(JSON.stringify(buyTx));
    await waitFor(
      () => sent.slice(before).some((c) => c.method === 'sendPhoto' && c.payload.photo === 'buy-file' && String(c.payload.caption).includes('New BUY SRPL')),
      'buy alert',
    );
    const alert = sent.slice(before).find((c) => c.method === 'sendPhoto' && c.payload.photo === 'buy-file')!;
    const caption = String(alert.payload.caption);
    assert.ok(caption.startsWith('🆕 <b>New BUY SRPL</b>'), 'new buy header should appear');
    assert.ok(caption.includes('🚀'), 'custom buy emoji should appear');
    assert.ok(caption.includes('🔻 <b>2.5 XRP</b> | <b>$5</b>'), 'XRP spent and USD value should appear');
    assert.ok(caption.includes('🔺 <b>100 SRPL</b>'), 'buy amount should appear');
    assert.ok(caption.includes('🚨 New Holder'), 'buyer with a new trust line should be marked as a new holder');
    assert.ok(caption.includes('https://explorer.test/transactions/' + BUY_HASH), 'TX link should be in the caption');
    assert.ok(caption.includes('https://explorer.test/accounts/' + BUYER), 'wallet link should be in the caption');
    assert.ok(caption.includes('https://x.com/srpl_token'), 'X link should be in the caption');
    assert.ok(caption.includes('https://t.me/srpltest'), 'Telegram link should be in the caption');
    assert.ok(caption.includes('🏦 Market Cap: <b>$2,000</b>'), 'market cap should show the USD value');
    assert.ok(caption.includes('👥 Hold: <b>2</b> | Trust: <b>3</b>'), 'hold and trust counts should appear');
    assert.equal(String(alert.payload.chat_id), String(CHAT_ID), 'alert should go to the registered group');
    const buttons = JSON.stringify(alert.payload.reply_markup);
    assert.ok(buttons.includes('https://explorer.test/accounts/' + BUYER), 'buyer button should be present');
    assert.ok(buttons.includes('https://explorer.test/transactions/' + BUY_HASH), 'tx button should be present');
    assert.ok(buttons.includes('https://launchpad.test/token'), 'chart and token page buttons should be present');
    assert.ok(buttons.includes('@emberlaunchbot') && buttons.includes('https://t.me/emberlaunchbot'), 'wide launchpad bot button should be present');
    assert.ok(buttons.includes('https://x.com/srpl_token'), 'X button should be present');
    assert.ok(buttons.includes('https://t.me/srpltest'), 'Telegram button should be present');
    assert.ok(buttons.includes('callback_data') && buttons.includes('stats'), 'stats button should be present');

    // The second group gets the same buy with its own settings: no photo, default emoji, no X or Telegram links.
    const other = sent.slice(before).find((c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(CHAT2_ID));
    assert.ok(other, 'second group should also get the buy alert');
    const otherText = String(other!.payload.text);
    assert.ok(otherText.startsWith('🆕 <b>New BUY SRPL</b>'), 'second group alert header');
    assert.ok(otherText.includes('🔥'), 'second group should use the default buy emoji');
    assert.ok(!otherText.includes('https://x.com/srpl_token'), 'second group should not get the first group\'s X link');
    const otherButtons = JSON.stringify(other!.payload.reply_markup);
    assert.ok(!otherButtons.includes('x.com/srpl_token'), 'second group should have no X button');
    assert.ok(!otherButtons.includes('https://t.me/srpltest'), 'second group should have no Telegram button');
    assert.ok(otherButtons.includes('https://launchpad.test/token'), 'second group chart button should use the default TOKEN_URL for the environment token');
    console.log('PASS buy alert used the custom photo, custom emoji, links, and the compact USD layout');
    console.log('PASS each group received the buy alert with its own settings');
  }
  {
    // Duplicate delivery (as happens when RPC gap fill overlaps the live stream) must not post again.
    const before = sent.length;
    streamSocket!.send(JSON.stringify(buyTx));
    await sleep(500);
    assert.equal(sent.slice(before).filter((c) => String(c.payload.caption ?? c.payload.text ?? '').includes('New BUY')).length, 0);
    console.log('PASS duplicate buy transaction was ignored');
  }

  // 8b. Per-group minimum buy size: a 0.5 XRP buy reaches group 2, but not group 1 (min 1 XRP).
  {
    const before = sent.length;
    streamSocket!.send(JSON.stringify(smallBuyTx));
    await waitFor(
      () => sent.slice(before).some((c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text ?? '').includes('0.5 XRP')),
      'small buy alert in second group',
    );
    await sleep(400);
    assert.equal(
      sent.slice(before).filter((c) => String(c.payload.chat_id) === String(CHAT_ID)).length,
      0,
      'small buy must not reach the group with a 1 XRP minimum',
    );
    console.log('PASS min buy size is applied per group');
  }

  // 8c. Token 2: only group 2 tracks it, so only group 2 gets the alert.
  {
    const before = sent.length;
    streamSocket!.send(JSON.stringify(twoBuyTx));
    await waitFor(
      () => sent.slice(before).some((c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text ?? '').includes('New BUY TWO')),
      'token 2 buy alert in second group',
    );
    const alert = sent.slice(before).find((c) => String(c.payload.text ?? '').includes('New BUY TWO'))!;
    const text = String(alert.payload.text);
    assert.ok(text.includes('🔻 <b>1.5 XRP</b>'), 'token 2 buy XRP amount');
    assert.ok(text.includes('🔺 <b>2,000 TWO</b>'), 'token 2 buy token amount');
    assert.ok(text.includes('https://explorer.test/token/' + encodeURIComponent(`${CURRENCY2}.${ISSUER2}`)), 'token 2 explorer link');
    await sleep(400);
    assert.equal(sent.slice(before).filter((c) => String(c.payload.chat_id) === String(CHAT_ID)).length, 0, 'group 1 does not track token 2');
    console.log('PASS a token added in one group alerts only that group');
  }

  // 9. Liquidity add via v2 stream message.
  {
    const before = sent.length;
    streamSocket!.send(JSON.stringify(liquidityTx));
    await waitFor(
      () => sent.slice(before).some((c) => c.method === 'sendAnimation' && c.payload.animation === 'liq-gif' && String(c.payload.caption).includes('LIQUIDITY ADDED')),
      'liquidity alert',
    );
    const alert = sent.slice(before).find((c) => c.method === 'sendAnimation')!;
    const caption = String(alert.payload.caption);
    assert.ok(caption.includes('💧'), 'default liquidity emoji should appear');
    assert.ok(caption.includes('+500 XRP'), 'XRP added should appear');
    assert.ok(caption.includes('+50,000 SRPL'), 'tokens added should appear');
    assert.ok(caption.includes('Pool liquidity: <b>1,000 XRP</b>'), 'pool snapshot from RPC should appear');
    console.log('PASS liquidity add alert used the custom GIF and pool change');
  }

  // 10. Burn and unrelated transaction.
  {
    const before = sent.length;
    streamSocket!.send(JSON.stringify(burnTx));
    await waitFor(
      () => sent.slice(before).some((c) => c.method === 'sendDocument' && c.payload.document === 'burn-gif' && String(c.payload.caption).includes('<b>BURN SRPL</b>')),
      'burn alert',
    );
    const alert = sent.slice(before).find((c) => c.method === 'sendDocument')!;
    const caption = String(alert.payload.caption);
    assert.ok(caption.includes('50 SRPL'), 'burn amount should appear');
    assert.ok(caption.includes('Total burned (tracked): <b>50 SRPL</b>'), 'tracked burn total should appear');
    console.log('PASS burn alert used the custom GIF and tracked the burn');
  }
  {
    const before = sent.length;
    streamSocket!.send(JSON.stringify(unrelatedTx));
    await sleep(500);
    assert.equal(sent.length, before, 'unrelated payment must not send an alert');
    console.log('PASS unrelated transaction was ignored');
  }

  // 11. Stats now include the trade volume and tracked burn.
  {
    const stats = await sendCommandAndWait(
      { text: '/stats' },
      (c) => c.method === 'sendMessage' && String(c.payload.text).includes('<b>Ember Buy Bot · $SRPL</b>'),
      '/stats after events',
    );
    const text = String(stats.payload.text);
    assert.ok(text.includes('24h volume: <b>3 XRP</b>'), 'volume should be 2.5 + 0.5 XRP');
    assert.ok(text.includes('Burned (tracked): <b>50 SRPL</b>'), 'burned total should be 50 SRPL');

    // Group 2 asks for the second token by ticker; volume is kept per token.
    const two = await sendCommandAndWait(
      { text: '/stats TWO' },
      (c) => String(c.payload.chat_id) === String(CHAT2_ID) && String(c.payload.text).includes('Ember Buy Bot · $TWO'),
      '/stats TWO in second group',
      10_000,
      CHAT2_ID,
      ADMIN2_ID,
    );
    assert.ok(String(two.payload.text).includes('24h volume: <b>1.5 XRP</b>'), 'token 2 volume should be 1.5 XRP');
    console.log('PASS /stats reflects volume and burns after alerts, per token');
  }

  // 12. Inline Refresh button edits the stats message.
  {
    const editBefore = edits.length;
    queueUpdate({
      callback_query: {
        id: 'cb1',
        from: { id: ADMIN_ID, is_bot: false, first_name: 'Admin' },
        message: { message_id: 77, chat: { id: CHAT_ID, type: 'supergroup', title: 'Ember Test Group' } },
        data: 'stats:refresh',
      },
    });
    await waitFor(() => edits.length > editBefore && String(edits[edits.length - 1]!.payload.text).includes('Ember Buy Bot'), 'stats refresh edit');
    console.log('PASS inline Refresh button updated the stats message');
  }

  console.log('\nAll smoke checks passed.');
}

main()
  .catch((error) => {
    console.error('\nSMOKE TEST FAILED:', error);
    if (botLog) console.error('\nBot log tail:\n' + botLog.slice(-4000));
    process.exitCode = 1;
  })
  .finally(async () => {
    if (bot && !botExited) {
      bot.kill('SIGTERM');
      for (let i = 0; i < 30 && !botExited; i += 1) await sleep(100);
      if (!botExited) bot.kill('SIGKILL');
    }
    if (wss) {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss!.close(() => resolve()));
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const suffix of ['', '-shm', '-wal']) fs.rmSync(DB_PATH + suffix, { force: true });
  });
