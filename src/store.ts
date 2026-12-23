import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatRow, TokenConfig, TokenRow } from './types.js';

export interface TradeInput {
  tokenId: number;
  txHash: string;
  ledgerIndex: number;
  timestampMs: number;
  account: string;
  side: 'buy' | 'sell';
  source: string;
  tokenAmount: number;
  xrpAmount: number;
  priceXrp: number;
}

const TRADES_TABLE = `
  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    ledger_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    account TEXT NOT NULL,
    side TEXT NOT NULL,
    source TEXT NOT NULL,
    token_amount TEXT NOT NULL,
    xrp_amount TEXT NOT NULL,
    price_xrp TEXT NOT NULL,
    UNIQUE(token_id, tx_hash, side, account)
  );
`;

const BURNS_TABLE = `
  CREATE TABLE IF NOT EXISTS burns (
    token_id INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    ledger_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    account TEXT NOT NULL,
    token_amount TEXT NOT NULL,
    PRIMARY KEY (token_id, tx_hash)
  );
`;

export class Store {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    // NORMAL avoids one disk flush per write. WAL still keeps the database safe.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chats (
        chat_id TEXT PRIMARY KEY,
        title TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issuer TEXT NOT NULL,
        currency TEXT NOT NULL,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        supply REAL,
        token_url TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(issuer, currency)
      );

      CREATE TABLE IF NOT EXISTS chat_tokens (
        chat_id TEXT NOT NULL,
        token_id INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, token_id)
      );

      CREATE TABLE IF NOT EXISTS processed_events (
        tx_hash TEXT NOT NULL,
        event_key TEXT NOT NULL,
        ledger_index INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (tx_hash, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_processed_created ON processed_events(created_at);
    `);
    this.ensureTradeAndBurnTables();
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_trades_ts ON trades(ts);');
  }

  /** Add token_id to old single-token trade and burn tables, keeping their rows. */
  private ensureTradeAndBurnTables(): void {
    const trades = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'trades'").get();
    if (trades && this.hasColumn('trades', 'token_id')) {
      this.db.exec(TRADES_TABLE);
    } else {
      if (trades) {
        this.db.exec('DROP INDEX IF EXISTS idx_trades_ts;');
        this.db.exec('ALTER TABLE trades RENAME TO trades_legacy;');
      }
      this.db.exec(TRADES_TABLE);
      if (trades) {
        this.db.exec(`
          INSERT INTO trades (token_id, tx_hash, ledger_index, ts, account, side, source, token_amount, xrp_amount, price_xrp)
          SELECT 0, tx_hash, ledger_index, ts, account, side, source, token_amount, xrp_amount, price_xrp FROM trades_legacy;
          DROP TABLE trades_legacy;
        `);
      }
    }

    const burns = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'burns'").get();
    if (burns && this.hasColumn('burns', 'token_id')) {
      this.db.exec(BURNS_TABLE);
    } else {
      if (burns) this.db.exec('ALTER TABLE burns RENAME TO burns_legacy;');
      this.db.exec(BURNS_TABLE);
      if (burns) {
        this.db.exec(`
          INSERT OR IGNORE INTO burns (token_id, tx_hash, ledger_index, ts, account, token_amount)
          SELECT 0, tx_hash, ledger_index, ts, account, token_amount FROM burns_legacy;
          DROP TABLE burns_legacy;
        `);
      }
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    return columns.some((item) => item.name === column);
  }

  close(): void {
    this.db.close();
  }

  /* ---------- Settings ---------- */

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, String(value), new Date().toISOString());
  }

  deleteSetting(key: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }

  getJson<T>(key: string): T | null {
    const raw = this.getSetting(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  /* ---------- Alert chats ---------- */

  enableChat(chatId: string, title: string | null): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO chats (chat_id, title, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, enabled = 1, updated_at = excluded.updated_at`,
      )
      .run(String(chatId), title, now, now);
  }

  disableChat(chatId: string): void {
    this.db
      .prepare('UPDATE chats SET enabled = 0, updated_at = ? WHERE chat_id = ?')
      .run(new Date().toISOString(), String(chatId));
  }

  listEnabledChats(): ChatRow[] {
    return this.db
      .prepare('SELECT * FROM chats WHERE enabled = 1 ORDER BY created_at ASC')
      .all() as unknown as ChatRow[];
  }

  listChats(): ChatRow[] {
    return this.db.prepare('SELECT * FROM chats ORDER BY created_at ASC').all() as unknown as ChatRow[];
  }

  /* ---------- Tokens and chat links ---------- */

  findToken(issuer: string, currency: string): TokenRow | null {
    const row = this.db
      .prepare('SELECT * FROM tokens WHERE issuer = ? AND UPPER(currency) = UPPER(?)')
      .get(issuer, currency) as unknown as TokenRow | undefined;
    return row ?? null;
  }

  getToken(tokenId: number): TokenRow | null {
    const row = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId) as unknown as
      | TokenRow
      | undefined;
    return row ?? null;
  }

  listTokens(): TokenRow[] {
    return this.db.prepare('SELECT * FROM tokens ORDER BY id ASC').all() as unknown as TokenRow[];
  }

  /** Insert a token, or update its label and page link when it already exists. */
  upsertToken(input: TokenConfig & { tokenUrl?: string | null }): TokenRow {
    const existing = this.findToken(input.issuer, input.currency);
    if (existing) {
      this.db
        .prepare('UPDATE tokens SET symbol = ?, name = ?, supply = COALESCE(?, supply), token_url = COALESCE(?, token_url) WHERE id = ?')
        .run(input.symbol, input.name, input.supply ?? null, input.tokenUrl ?? null, existing.id);
      return this.getToken(existing.id)!;
    }
    const result = this.db
      .prepare('INSERT INTO tokens (issuer, currency, symbol, name, supply, token_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        input.issuer,
        input.currency,
        input.symbol,
        input.name,
        input.supply ?? null,
        input.tokenUrl ?? null,
        new Date().toISOString(),
      );
    return this.getToken(Number(result.lastInsertRowid))!;
  }

  /** Link a token to a chat. Repeated calls turn the link back on. */
  addChatToken(chatId: string, tokenId: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO chat_tokens (chat_id, token_id, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(chat_id, token_id) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at`,
      )
      .run(String(chatId), tokenId, now, now);
  }

  /** Tokens linked to one chat, oldest link first. */
  listChatTokens(chatId: string): TokenRow[] {
    return this.db
      .prepare(
        `SELECT t.* FROM chat_tokens ct JOIN tokens t ON t.id = ct.token_id
         WHERE ct.chat_id = ? AND ct.enabled = 1 ORDER BY ct.created_at ASC, t.id ASC`,
      )
      .all(String(chatId)) as unknown as TokenRow[];
  }

  hasChatToken(chatId: string, tokenId: number): boolean {
    return !!this.db
      .prepare('SELECT 1 AS one FROM chat_tokens WHERE chat_id = ? AND token_id = ? AND enabled = 1')
      .get(String(chatId), tokenId);
  }

  /** Enabled chats that receive alerts for one token. */
  listTokenChats(tokenId: number): ChatRow[] {
    return this.db
      .prepare(
        `SELECT c.* FROM chat_tokens ct JOIN chats c ON c.chat_id = ct.chat_id
         WHERE ct.token_id = ? AND ct.enabled = 1 AND c.enabled = 1 ORDER BY c.created_at ASC`,
      )
      .all(tokenId) as unknown as ChatRow[];
  }

  /** Chats with no linked token yet (used to link the environment token once). */
  listChatsWithoutTokens(): ChatRow[] {
    return this.db
      .prepare('SELECT c.* FROM chats c WHERE NOT EXISTS (SELECT 1 FROM chat_tokens ct WHERE ct.chat_id = c.chat_id)')
      .all() as unknown as ChatRow[];
  }

  /**
   * Old single-token rows use token_id 0. Give them to the environment token,
   * so volume and burns carry over after the upgrade.
   */
  assignOrphanData(tokenId: number): void {
    try {
      this.db.prepare('UPDATE OR IGNORE trades SET token_id = ? WHERE token_id = 0').run(tokenId);
      this.db.prepare('UPDATE OR IGNORE burns SET token_id = ? WHERE token_id = 0').run(tokenId);
    } catch {
      /* keep old rows if they conflict */
    }
  }

  /* ---------- Event dedupe ---------- */

  /** Returns true the first time this event is seen, false for a duplicate. */
  claimEvent(txHash: string, eventKey: string, ledgerIndex: number): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_events (tx_hash, event_key, ledger_index, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(txHash, eventKey, ledgerIndex, new Date().toISOString());
    return Number(result.changes) === 1;
  }

  pruneProcessed(beforeIso: string): void {
    this.db.prepare('DELETE FROM processed_events WHERE created_at < ?').run(beforeIso);
  }

  /* ---------- Trades, volume, and burns ---------- */

  insertTrade(trade: TradeInput): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO trades
          (token_id, tx_hash, ledger_index, ts, account, side, source, token_amount, xrp_amount, price_xrp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trade.tokenId,
        trade.txHash,
        trade.ledgerIndex,
        trade.timestampMs,
        trade.account,
        trade.side,
        trade.source,
        String(trade.tokenAmount),
        String(trade.xrpAmount),
        String(trade.priceXrp),
      );
  }

  volume24hXrp(tokenId: number, nowMs: number = Date.now()): number {
    const rows = this.db
      .prepare('SELECT xrp_amount FROM trades WHERE token_id = ? AND ts >= ?')
      .all(tokenId, nowMs - 24 * 60 * 60 * 1000) as unknown as Array<{ xrp_amount: string }>;
    return rows.reduce((sum, row) => sum + (Number(row.xrp_amount) || 0), 0);
  }

  lastTradePrice(tokenId: number): number | null {
    const row = this.db
      .prepare('SELECT price_xrp FROM trades WHERE token_id = ? ORDER BY ts DESC, id DESC LIMIT 1')
      .get(tokenId) as { price_xrp: string } | undefined;
    const value = row ? Number(row.price_xrp) : NaN;
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  insertBurn(burn: {
    tokenId: number;
    txHash: string;
    ledgerIndex: number;
    timestampMs: number;
    account: string;
    tokenAmount: number;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO burns (token_id, tx_hash, ledger_index, ts, account, token_amount)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(burn.tokenId, burn.txHash, burn.ledgerIndex, burn.timestampMs, burn.account, String(burn.tokenAmount));
  }

  burnedTotalTracked(tokenId: number): number {
    const rows = this.db
      .prepare('SELECT token_amount FROM burns WHERE token_id = ?')
      .all(tokenId) as unknown as Array<{ token_amount: string }>;
    return rows.reduce((sum, row) => sum + (Number(row.token_amount) || 0), 0);
  }

  /* ---------- Stream position ---------- */

  getLastSeenLedger(): number | null {
    const raw = this.getSetting('last_seen_ledger');
    const value = raw ? Number(raw) : NaN;
    return Number.isInteger(value) && value > 0 ? value : null;
  }

  /** Move forward only, so queued backfill work cannot rewind live progress. */
  setLastSeenLedger(ledgerIndex: number): void {
    if (!Number.isInteger(ledgerIndex) || ledgerIndex <= 0) return;
    const current = this.getLastSeenLedger() ?? 0;
    if (ledgerIndex > current) this.setSetting('last_seen_ledger', String(ledgerIndex));
  }
}
