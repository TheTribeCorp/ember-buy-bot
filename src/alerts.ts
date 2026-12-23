import type { Config, TokenEvent, TokenMetrics, TokenRow } from './types.js';
import type { Store } from './store.js';
import type { MetricsService } from './metrics.js';
import { fallbackMetrics } from './metrics.js';
import type { TelegramClient } from './telegram.js';
import { TelegramError } from './telegram.js';
import type { AlertView } from './views.js';
import { buildAlertView } from './views.js';
import { loadRuntimeSettings, toViewConfig } from './settings.js';

export interface AlertDeps {
  config: Config;
  store: Store;
  metrics: MetricsService;
  telegram: TelegramClient;
  log: (message: string) => void;
}

/** Send one rendered view (alert, preview, stats) to a chat. */
export async function sendView(
  telegram: TelegramClient,
  chatId: string,
  view: AlertView,
): Promise<void> {
  if (view.media) {
    try {
      await telegram.sendMediaHtml(chatId, view.media, view.text, view.keyboard);
      return;
    } catch (error) {
      // A bad file_id or URL is a 400. Fall back to a text alert so the event is not lost.
      if (!(error instanceof TelegramError) || error.code !== 400) throw error;
    }
  }
  await telegram.sendMessageHtml(chatId, view.text, view.keyboard);
}

export class AlertService {
  constructor(private readonly deps: AlertDeps) {}

  /** Send one token event to every enabled chat that tracks this token. */
  async notify(token: TokenRow, event: TokenEvent): Promise<void> {
    const { config, store, metrics, telegram, log } = this.deps;
    const chats = store.listTokenChats(token.id);
    if (!chats.length) return;

    let snapshot: TokenMetrics;
    try {
      snapshot = await metrics.get(token, {
        maxAgeMs: event.kind === 'buy' || event.kind === 'sell' ? 1500 : 0,
        force: event.kind === 'liquidity' || event.kind === 'burn',
        allowStale: true,
      });
    } catch (error) {
      log(`[alert] metrics unavailable, using fallback: ${(error as Error).message}`);
      snapshot = fallbackMetrics(
        store,
        token,
        event.kind === 'buy' || event.kind === 'sell' ? event.priceXrp : null,
      );
    }

    // The cached snapshot can be up to 1.5s old for buys. Volume and burn totals
    // live in the local database, so read them fresh for every alert.
    snapshot = {
      ...snapshot,
      volume24hXrp: store.volume24hXrp(token.id),
      burnedTracked: store.burnedTotalTracked(token.id),
    };

    for (const chat of chats) {
      try {
        // Media, emojis, links, and the minimum buy size are set per chat.
        const settings = loadRuntimeSettings(store, config, chat.chat_id, token);
        if (event.kind === 'buy' && event.xrpAmount < settings.minBuyAlertXrp) continue;
        const view = buildAlertView(event, snapshot, toViewConfig(config, token, settings), settings);
        await sendView(telegram, chat.chat_id, view);
      } catch (error) {
        log(
          `[alert] ${event.kind} ${token.symbol} ${event.txHash.slice(0, 12)} failed for chat ${chat.chat_id}: ${(error as Error).message}`,
        );
      }
    }
  }
}
