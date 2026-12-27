import { loadConfig, ConfigError } from './config.js';
import { Store } from './store.js';
import { XrplRpc } from './xrpl.js';
import { MetricsService } from './metrics.js';
import { TelegramClient } from './telegram.js';
import { AlertService } from './alerts.js';
import { BuyBot } from './bot.js';
import { XrplMonitor } from './monitor.js';
import { parseTransaction } from './events.js';
import type { Config, TokenEvent, XrplTransaction } from './types.js';
import { fmtToken, fmtXrp, shortHash } from './format.js';

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

function createHandler(
  config: Config,
  store: Store,
  alerts: AlertService,
): (tx: XrplTransaction) => Promise<void> {
  return async (tx: XrplTransaction) => {
    // Every tracked token is checked against the same transaction.
    const tokens = store.listTokens();
    for (const token of tokens) {
      let events: TokenEvent[];
      try {
        events = parseTransaction(tx, token, config.burnAddresses);
      } catch (error) {
        log(`[events] Could not parse transaction ${String(tx.hash ?? '').slice(0, 12)}: ${(error as Error).message}`);
        continue;
      }

      const ledgerIndex = Number(tx.ledger_index ?? 0) || 0;
      for (const event of events) {
        if (!tx.hash) continue;
        // Claim first so stream reconnects and RPC gap fill never post the same event twice.
        if (!store.claimEvent(tx.hash, `${token.id}:${event.kind}:${event.account}`, ledgerIndex)) continue;

        if (event.kind === 'buy' || event.kind === 'sell') {
          store.insertTrade({
            tokenId: token.id,
            txHash: event.txHash,
            ledgerIndex: event.ledgerIndex,
            timestampMs: event.timestampMs,
            account: event.account,
            side: event.kind,
            source: event.source,
            tokenAmount: event.tokenAmount,
            xrpAmount: event.xrpAmount,
            priceXrp: event.priceXrp,
          });
        } else if (event.kind === 'burn') {
          store.insertBurn({
            tokenId: token.id,
            txHash: event.txHash,
            ledgerIndex: event.ledgerIndex,
            timestampMs: event.timestampMs,
            account: event.account,
            tokenAmount: event.tokenAmount,
          });
        }

        const sym = token.symbol;
        if (event.kind === 'buy') {
          log(
            `[buy] ${fmtToken(event.tokenAmount)} ${sym} for ${fmtXrp(event.xrpAmount)} XRP · ${event.source} · ${shortHash(event.txHash)}`,
          );
          // Each chat applies its own minimum buy size inside AlertService.
          await alerts.notify(token, event);
        } else if (event.kind === 'sell') {
          log(
            `[sell] ${fmtToken(event.tokenAmount)} ${sym} for ${fmtXrp(event.xrpAmount)} XRP · ${event.source} · ${shortHash(event.txHash)}`,
          );
          if (config.sellAlerts) await alerts.notify(token, event);
        } else if (event.kind === 'liquidity') {
          log(
            `[liquidity] +${fmtXrp(event.xrpAdded)} XRP, +${fmtToken(event.tokenAdded)} ${sym} · ${shortHash(event.txHash)}`,
          );
          await alerts.notify(token, event);
        } else {
          log(`[burn] ${fmtToken(event.tokenAmount)} ${sym} · ${shortHash(event.txHash)}`);
          await alerts.notify(token, event);
        }
      }
    }
  };
}

async function main(): Promise<void> {
  // Load .env for local runs. Variables already set by the host or Docker win.
  try {
    process.loadEnvFile('.env');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log(`[config] Could not load .env: ${(error as Error).message}`);
    }
  }

  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error: ${error.message}`);
      console.error('Copy .env.example to .env, fill in the values, then start again.');
      process.exit(1);
    }
    throw error;
  }

  const store = new Store(config.dbPath);
  store.pruneProcessed(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
  for (const chatId of config.telegramChatIds) store.enableChat(chatId, 'TELEGRAM_CHAT_ID');

  // The optional environment token keeps working for existing setups and new groups.
  if (config.envToken) {
    const envToken = store.upsertToken({ ...config.envToken, tokenUrl: config.envTokenUrl });
    store.assignOrphanData(envToken.id);
    for (const chat of store.listChatsWithoutTokens()) store.addChatToken(chat.chat_id, envToken.id);
  }

  const rpc = new XrplRpc(config.xrplRpcUrls);
  const telegram = new TelegramClient(config.telegramToken, config.telegramApiBase);
  const metrics = new MetricsService({ rpc, store, config, log });
  const alerts = new AlertService({ config, store, metrics, telegram, log });
  const bot = new BuyBot({ config, store, telegram, metrics, rpc, log });
  const handleTx = createHandler(config, store, alerts);
  const monitor = new XrplMonitor({ config, rpc, store, handleTx, log });

  try {
    await bot.start();
  } catch (error) {
    console.error(`Could not start the Telegram bot: ${(error as Error).message}`);
    store.close();
    process.exit(1);
  }

  try {
    await monitor.start();
  } catch (error) {
    console.error(`Could not start the XRPL monitor: ${(error as Error).message}`);
    bot.stop();
    store.close();
    process.exit(1);
  }

  const tokens = store.listTokens();
  log(
    tokens.length
      ? `Tracking ${tokens.length} token(s): ${tokens.map((token) => `$${token.symbol} (${token.issuer})`).join(', ')}.`
      : 'No tokens yet. Add one in a group with /addtoken <issuer> [ticker].',
  );
  log(
    `Alert chats: ${store.listEnabledChats().map((chat) => chat.chat_id).join(', ') || 'none yet (send /start in a group)'}.`,
  );
  log(`Sell alerts: ${config.sellAlerts ? 'on' : 'off'}. Metrics cache: ${config.metricsTtlMs} ms.`);

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    log(`[shutdown] ${signal} received.`);
    bot.stop();
    monitor.stop();
    try {
      store.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
