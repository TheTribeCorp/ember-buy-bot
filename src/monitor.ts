import type { Config, XrplTransaction } from './types.js';
import type { Store } from './store.js';
import type { XrplRpc } from './xrpl.js';

export interface MonitorDeps {
  config: Config;
  rpc: XrplRpc;
  store: Store;
  handleTx: (tx: XrplTransaction) => Promise<void>;
  log: (message: string) => void;
}

const IDLE_RECONNECT_MS = 60_000;
const WATCHDOG_INTERVAL_MS = 15_000;
const BACKFILL_RETRIES = 5;
const BACKFILL_RETRY_DELAY_MS = 3_000;
// After a trade, look for new holders at most this often.
const TX_REFRESH_THROTTLE_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Normalize both v1 (`transaction`) and v2 (`tx_json`) stream messages. */
export function normalizeStreamTx(message: any): XrplTransaction | null {
  if (!message || typeof message !== 'object') return null;
  const tx = message.tx_json ?? message.transaction ?? (message.TransactionType ? message : null);
  if (!tx || typeof tx !== 'object') return null;
  const meta = message.meta ?? message.metaData ?? tx.meta ?? tx.metaData;
  if (!meta) return null;
  const hash = message.hash ?? tx.hash;
  const ledgerIndex = Number(message.ledger_index ?? tx.ledger_index);
  if (!hash || !Number.isInteger(ledgerIndex) || ledgerIndex <= 0) return null;
  if (message.validated === false || tx.validated === false) return null;
  return { ...tx, hash, meta, ledger_index: ledgerIndex, validated: true };
}

/**
 * Reads the validated ledger stream and the transactions that affect the
 * tracked token accounts (issuer, pool, holders). This uses far less data
 * than the full network `transactions` stream. On reconnect it fills the
 * gap from the RPC.
 */
export class XrplMonitor {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private backfilling = false;
  private backfillPending = false;
  private watched = new Set<string>();
  private syncingWatch = false;
  private syncWatchPending = false;
  private lastTxRefreshAt = 0;
  private nextRequestId = 1;
  private wsIndex = 0;

  constructor(private readonly deps: MonitorDeps) {}

  async start(): Promise<void> {
    const { rpc, store, log, config } = this.deps;
    const stored = store.getLastSeenLedger();
    if (stored === null) {
      // A failed first RPC call must not stop the bot. The gap fill retries.
      try {
        const current = await rpc.currentValidatedLedger();
        store.setLastSeenLedger(current);
        log(`[xrpl] Starting at validated ledger ${current}. Older trades are skipped.`);
      } catch (error) {
        log(`[xrpl] Could not read the current ledger yet: ${(error as Error).message}. The bot will retry.`);
      }
    } else {
      log(`[xrpl] Resuming from ledger ${stored}. Missed ledgers will be filled from RPC.`);
    }

    this.stopped = false;
    this.connect();
    this.watchdogTimer = setInterval(() => {
      const ws = this.ws;
      if (ws && ws.readyState === WebSocket.OPEN && Date.now() - this.lastMessageAt > IDLE_RECONNECT_MS) {
        log('[xrpl] No stream data for 60 seconds. Reconnecting.');
        try {
          ws.close();
        } catch {
          /* onclose reconnects */
        }
      }
    }, WATCHDOG_INTERVAL_MS);
    this.watchTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) void this.syncWatchAccounts();
    }, config.watchRefreshMs);
    log(`[xrpl] Watching ledgers and token accounts on ${config.xrplWssUrls.join(', ')}`);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.watchTimer = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }

  private enqueue(task: () => Promise<void> | void): void {
    this.queue = this.queue
      .then(task)
      .catch((error) => this.deps.log(`[xrpl] queue error: ${(error as Error).message}`));
  }

  private connect(): void {
    if (this.stopped) return;
    const { config, log } = this.deps;
    const urls = config.xrplWssUrls;
    const url = urls[this.wsIndex % urls.length]!;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      log(`[xrpl] Could not open WebSocket to ${url}: ${(error as Error).message}`);
      if (urls.length > 1) this.wsIndex = (this.wsIndex + 1) % urls.length;
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.lastMessageAt = Date.now();

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.lastMessageAt = Date.now();
      log(`[xrpl] Connected to the ledger stream on ${url}.`);
      // The gap fill runs beside the live stream, so a slow catch-up never delays new alerts.
      this.startBackfill();
      // On a new connection every watched account must be subscribed again.
      this.watched.clear();
      try {
        ws.send(JSON.stringify({ id: this.nextRequestId++, command: 'subscribe', streams: ['ledger'] }));
      } catch (error) {
        log(`[xrpl] Subscribe failed: ${(error as Error).message}`);
      }
      void this.syncWatchAccounts();
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      let message: any;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.type === 'transaction') {
        const tx = normalizeStreamTx(message);
        if (!tx) return;
        // Only ledgerClosed moves last_seen_ledger, so one ledger is one database write.
        this.enqueue(() => this.processTx(tx));
      } else if (message.type === 'ledgerClosed') {
        const ledgerIndex = Number(message.ledger_index);
        if (Number.isInteger(ledgerIndex) && ledgerIndex > 0) {
          this.enqueue(() => {
            this.deps.store.setLastSeenLedger(ledgerIndex);
          });
        }
      } else if (message.type === 'response' && message.status === 'error') {
        log(`[xrpl] Subscription error: ${String(message.error_message ?? message.error ?? 'unknown')}`);
      }
    });

    ws.addEventListener('error', () => {
      // The close event always follows and schedules the reconnect.
      if (this.ws === ws) this.deps.log('[xrpl] WebSocket error.');
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      // Try the next server when a connection drops.
      if (urls.length > 1) this.wsIndex = (this.wsIndex + 1) % urls.length;
      log('[xrpl] Stream closed. Reconnecting.');
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt += 1;
    this.deps.log(`[xrpl] Reconnect in ${Math.round(delay / 1000)}s.`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async processTx(tx: XrplTransaction): Promise<void> {
    if (!tx.hash || !tx.meta || tx.meta.TransactionResult !== 'tesSUCCESS') return;
    await this.deps.handleTx(tx);
    // A trade can add a new holder. Watch it soon so its next trades are seen.
    const now = Date.now();
    if (now - this.lastTxRefreshAt >= TX_REFRESH_THROTTLE_MS) {
      this.lastTxRefreshAt = now;
      void this.syncWatchAccounts();
    }
  }

  /**
   * Build the account watch list from every tracked token: the issuer, the AMM
   * pool, and all trust line accounts. Subscribe new accounts and drop old ones.
   */
  private async syncWatchAccounts(): Promise<void> {
    if (this.stopped) return;
    if (this.syncingWatch) {
      this.syncWatchPending = true;
      return;
    }
    this.syncingWatch = true;
    try {
      const { rpc, store, log } = this.deps;
      const wanted = new Set<string>();
      for (const token of store.listTokens()) {
        try {
          for (const account of await rpc.watchAccounts(token)) wanted.add(account);
        } catch (error) {
          // Keep the last good list; the next refresh tries again.
          log(`[xrpl] Could not read accounts to watch for ${token.symbol}: ${(error as Error).message}`);
          return;
        }
      }
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const added = [...wanted].filter((account) => !this.watched.has(account));
      const removed = [...this.watched].filter((account) => !wanted.has(account));
      if (added.length > 0) {
        ws.send(JSON.stringify({ id: this.nextRequestId++, command: 'subscribe', accounts: added }));
      }
      if (removed.length > 0) {
        ws.send(JSON.stringify({ id: this.nextRequestId++, command: 'unsubscribe', accounts: removed }));
      }
      if (added.length > 0 || removed.length > 0) {
        log(`[xrpl] Watching ${wanted.size} token account(s) (+${added.length}, -${removed.length}).`);
      }
      this.watched = wanted;
    } finally {
      this.syncingWatch = false;
      if (this.syncWatchPending && !this.stopped) {
        this.syncWatchPending = false;
        void this.syncWatchAccounts();
      }
    }
  }

  private startBackfill(): void {
    if (this.stopped) return;
    if (this.backfilling) {
      // Run one more gap fill after this one, for ledgers that arrived meanwhile.
      this.backfillPending = true;
      return;
    }
    this.backfilling = true;
    void this.backfill()
      .catch((error) => this.deps.log(`[xrpl] Gap fill error: ${(error as Error).message}`))
      .finally(() => {
        this.backfilling = false;
        if (this.backfillPending && !this.stopped) {
          this.backfillPending = false;
          this.startBackfill();
        }
      });
  }

  private async backfill(): Promise<void> {
    const { rpc, store, log, config } = this.deps;
    if (this.stopped) return;
    let latest: number;
    try {
      latest = await rpc.currentValidatedLedger();
    } catch (error) {
      log(`[xrpl] Gap fill skipped; could not read the current ledger: ${(error as Error).message}`);
      return;
    }
    const stored = store.getLastSeenLedger() ?? latest;
    let start = stored;
    if (latest - start + 1 > config.maxBackfillLedgers) {
      start = latest - config.maxBackfillLedgers + 1;
      log(
        `[xrpl] Downtime gap is larger than ${config.maxBackfillLedgers} ledgers. Skipping ledgers before ${start}.`,
      );
    }
    if (start > latest) return;

    log(`[xrpl] Filling ledgers ${start} to ${latest}.`);
    for (let ledgerIndex = start; ledgerIndex <= latest; ledgerIndex += 1) {
      if (this.stopped) return;
      let txs: XrplTransaction[] | null = null;
      for (let attempt = 1; attempt <= BACKFILL_RETRIES; attempt += 1) {
        try {
          txs = await rpc.fetchLedgerTransactions(ledgerIndex);
          break;
        } catch (error) {
          if (this.stopped) return;
          if (attempt === BACKFILL_RETRIES) {
            log(`[xrpl] Gap fill stopped at ledger ${ledgerIndex}: ${(error as Error).message}`);
            return;
          }
          log(
            `[xrpl] Gap fill retry at ledger ${ledgerIndex} (${attempt}/${BACKFILL_RETRIES}): ${(error as Error).message}`,
          );
          await sleep(BACKFILL_RETRY_DELAY_MS);
        }
      }
      if (!txs) return;
      for (const tx of txs) {
        if (this.stopped) return;
        await this.processTx(tx);
      }
      store.setLastSeenLedger(ledgerIndex);
    }
  }
}
