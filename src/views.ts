import type {
  BurnEvent,
  BuyEvent,
  Config,
  LiquidityEvent,
  MediaKind,
  MediaSetting,
  SellEvent,
  TokenEvent,
  TokenMetrics,
  TokenRow,
  ViewConfig,
} from './types.js';
import type { InlineButton, InlineKeyboard } from './telegram.js';
import type { RuntimeSettings } from './settings.js';
import {
  esc,
  fmtNumber,
  fmtPercent,
  fmtPrice,
  fmtToken,
  fmtUsd,
  fmtUtc,
  fmtXrp,
  shortAddress,
  shortHash,
} from './format.js';

export const KIND_LABEL: Record<MediaKind, string> = {
  buy: 'Buy',
  liquidity: 'Liquidity',
  burn: 'Burn',
};

export interface AlertView {
  text: string;
  media: MediaSetting | null;
  keyboard: InlineKeyboard;
}

function accountUrl(cfg: ViewConfig, account: string): string {
  return `${cfg.explorerUrl}/accounts/${encodeURIComponent(account)}`;
}

function txUrl(cfg: ViewConfig, hash: string): string {
  return `${cfg.explorerUrl}/transactions/${encodeURIComponent(hash)}`;
}

function tokenExplorerUrl(cfg: ViewConfig): string {
  return `${cfg.explorerUrl}/token/${encodeURIComponent(`${cfg.token.currency}.${cfg.token.issuer}`)}`;
}

/** The chat's chart / token page link when set; otherwise the XRPL Explorer token page. */
function chartUrl(cfg: ViewConfig): string {
  return cfg.tokenUrl ?? tokenExplorerUrl(cfg);
}

function linkOrText(href: string, text: string, linked = true): string {
  return linked ? `<a href="${esc(href)}">${esc(text)}</a>` : esc(text);
}

function chartLine(cfg: ViewConfig): string {
  const parts: string[] = [`📊 ${linkOrText(chartUrl(cfg), 'Chart')}`];
  if (cfg.tokenUrl) parts.push(linkOrText(tokenExplorerUrl(cfg), 'Explorer'));
  if (cfg.telegramUrl) parts.push(linkOrText(cfg.telegramUrl, 'Telegram'));
  if (cfg.xUrl) parts.push(linkOrText(cfg.xUrl, 'X'));
  return parts.join(' | ');
}

function usdSuffix(xrp: number | null, metrics: TokenMetrics, compact = false): string {
  if (xrp === null || metrics.xrpUsd === null) return '';
  return ` (${fmtUsd(xrp * metrics.xrpUsd, compact)})`;
}

function footerLines(metrics: TokenMetrics): string[] {
  const marketCap =
    metrics.marketCapXrp !== null
      ? metrics.xrpUsd !== null
        ? fmtUsd(metrics.marketCapXrp * metrics.xrpUsd, true)
        : `${fmtXrp(metrics.marketCapXrp, true)} XRP`
      : '—';
  return [
    `🏦 Market Cap: <b>${marketCap}</b>`,
    `👥 Hold: <b>${fmtNumber(metrics.holders)}</b> | Trust: <b>${fmtNumber(metrics.trustLines)}</b>`,
  ];
}

function priceSourceLabel(source: TokenMetrics['priceSource']): string {
  if (source === 'amm') return 'AMM';
  if (source === 'dex') return 'DEX order book';
  if (source === 'last_trade') return 'last trade';
  return 'none';
}

function metricLines(metrics: TokenMetrics): string[] {
  const price = metrics.priceXrp !== null ? `${fmtPrice(metrics.priceXrp)} XRP` : '—';
  const marketCap = metrics.marketCapXrp !== null ? `${fmtXrp(metrics.marketCapXrp, true)} XRP` : '—';
  return [
    `💵 Price: <b>${price}</b>${usdSuffix(metrics.priceXrp, metrics)}`,
    `📊 Market cap: <b>${marketCap}</b>${usdSuffix(metrics.marketCapXrp, metrics, true)}`,
    `📈 24h volume: <b>${fmtXrp(metrics.volume24hXrp, true)} XRP</b>${usdSuffix(metrics.volume24hXrp, metrics, true)}`,
    `👥 Holders: <b>${fmtNumber(metrics.holders)}</b>`,
    `🔗 Trust lines: <b>${fmtNumber(metrics.trustLines)}</b>`,
  ];
}

export const LAUNCHPAD_BOT_URL = 'https://t.me/emberlaunchbot';
const LAUNCHPAD_BOT = { text: '@emberlaunchbot', url: LAUNCHPAD_BOT_URL };

/** Bot profile "About" text (max 120 characters, plain text). */
export const BOT_SHORT_DESCRIPTION =
  'Live buy, liquidity and burn alerts for Ember Launchpad tokens on XRPL. Launch your own token: @Emberlaunchbot';

/** Text shown in the empty chat before the user sends /start (max 512 characters, plain text). */
export const BOT_DESCRIPTION = [
  'Ember Buy Bot posts live buy, liquidity, and burn alerts for Ember Launchpad tokens on XRPL Mainnet.',
  '',
  'How to use:',
  '1. Add the bot to your group.',
  '2. A group admin sends /start to turn alerts on.',
  '3. Send /addtoken <issuer> [ticker] to track a token.',
  '4. Send /buysettings to set links, min buy, emojis, and images.',
  '5. Send /preview buy to see a sample alert.',
  '',
  'Each group has its own tokens and settings.',
  '',
  'Launch your own token with @Emberlaunchbot:',
  LAUNCHPAD_BOT_URL,
].join('\n');

function alertKeyboard(
  cfg: ViewConfig,
  options: { account?: string; accountLabel?: string; txHash?: string; preview?: boolean },
): InlineKeyboard {
  // Two buttons per row so the labels fit on a phone screen and the keyboard
  // is not wider than the alert text. The links row is last, above one wide bar.
  const main: InlineButton[] = [{ text: '📊 Chart', url: chartUrl(cfg) }];
  const second: InlineButton[] = [];
  if (options.preview) {
    main.push({ text: '📈 Stats', callback_data: 'stats' });
  } else {
    if (options.account) {
      main.push({
        text: `👤 ${options.accountLabel ?? 'Wallet'}`,
        url: accountUrl(cfg, options.account),
      });
    }
    if (options.txHash) second.push({ text: '🧾 TX', url: txUrl(cfg, options.txHash) });
    second.push({ text: '📈 Stats', callback_data: 'stats' });
  }

  const keyboard: InlineKeyboard = second.length ? [main, second] : [main];
  const links: InlineButton[] = [];
  if (cfg.telegramUrl) links.push({ text: '📱 Telegram', url: cfg.telegramUrl });
  if (cfg.xUrl) links.push({ text: '𝕏 X', url: cfg.xUrl });
  if (links.length) keyboard.push(links);
  keyboard.push([LAUNCHPAD_BOT]);
  return keyboard;
}

function buyCaption(
  event: BuyEvent,
  metrics: TokenMetrics,
  cfg: ViewConfig,
  emoji: string,
  preview: boolean,
): string {
  const sym = esc(cfg.token.symbol);
  const usd = metrics.xrpUsd !== null ? ` | <b>${fmtUsd(event.xrpAmount * metrics.xrpUsd)}</b>` : '';
  return [
    `🆕 <b>New BUY ${sym}</b>`,
    esc(emoji),
    '',
    `🔻 <b>${fmtXrp(event.xrpAmount)} XRP</b>${usd}`,
    `🔺 <b>${fmtToken(event.tokenAmount)} ${sym}</b>`,
    `💸 ${linkOrText(txUrl(cfg, event.txHash), 'TX', !preview)} | ${event.newHolder ? '🚨 New Holder' : '✅ Holder'}`,
    `💵 Buyer | ${linkOrText(accountUrl(cfg, event.account), 'Wallet', !preview)}`,
    chartLine(cfg),
    '',
    ...footerLines(metrics),
  ].join('\n');
}

function sellCaption(
  event: SellEvent,
  metrics: TokenMetrics,
  cfg: ViewConfig,
  emoji: string,
  preview: boolean,
): string {
  const sym = esc(cfg.token.symbol);
  const usd = metrics.xrpUsd !== null ? ` | <b>${fmtUsd(event.xrpAmount * metrics.xrpUsd)}</b>` : '';
  return [
    `📉 <b>SELL ${sym}</b>`,
    esc(emoji),
    '',
    `🔻 <b>${fmtToken(event.tokenAmount)} ${sym}</b>`,
    `🔺 <b>${fmtXrp(event.xrpAmount)} XRP</b>${usd}`,
    `💸 ${linkOrText(txUrl(cfg, event.txHash), 'TX', !preview)}`,
    `💵 Seller | ${linkOrText(accountUrl(cfg, event.account), 'Wallet', !preview)}`,
    chartLine(cfg),
    '',
    ...footerLines(metrics),
  ].join('\n');
}

function liquidityCaption(
  event: LiquidityEvent,
  metrics: TokenMetrics,
  cfg: ViewConfig,
  emoji: string,
  preview: boolean,
): string {
  const sym = esc(cfg.token.symbol);
  const added: string[] = [];
  if (event.xrpAdded > 1e-9) added.push(`+${fmtXrp(event.xrpAdded)} XRP`);
  if (event.tokenAdded > 1e-9) added.push(`+${fmtToken(event.tokenAdded, event.tokenAdded >= 1_000_000)} ${sym}`);
  const lines = [
    `💧 <b>LIQUIDITY ADDED ${sym}</b>`,
    esc(emoji),
    '',
    `${added.length ? added.join(' and ') : 'New liquidity'} added to the pool.`,
  ];
  if (metrics.liquidityXrp !== null && metrics.liquidityToken !== null) {
    lines.push(
      `💧 Pool liquidity: <b>${fmtXrp(metrics.liquidityXrp, true)} XRP</b> / ${fmtToken(metrics.liquidityToken, true)} ${sym}`,
    );
  }
  lines.push(
    `💸 ${linkOrText(txUrl(cfg, event.txHash), 'TX', !preview)}`,
    `👤 Provider | ${linkOrText(accountUrl(cfg, event.account), 'Wallet', !preview)}`,
    chartLine(cfg),
    '',
    ...footerLines(metrics),
  );
  return lines.join('\n');
}

function burnCaption(
  event: BurnEvent,
  metrics: TokenMetrics,
  cfg: ViewConfig,
  emoji: string,
  preview: boolean,
): string {
  const sym = esc(cfg.token.symbol);
  let value = '';
  if (metrics.priceXrp !== null) {
    value =
      metrics.xrpUsd !== null
        ? ` (~${fmtUsd(event.tokenAmount * metrics.priceXrp * metrics.xrpUsd)})`
        : ` (~${fmtXrp(event.tokenAmount * metrics.priceXrp, true)} XRP)`;
  }
  return [
    `🔥 <b>BURN ${sym}</b>`,
    esc(emoji),
    '',
    `🔻 <b>${fmtToken(event.tokenAmount, event.tokenAmount >= 1_000_000)} ${sym}</b> burned${value}`,
    `🔥 Total burned (tracked): <b>${fmtToken(metrics.burnedTracked, metrics.burnedTracked >= 1_000_000)} ${sym}</b>`,
    `💸 ${linkOrText(txUrl(cfg, event.txHash), 'TX', !preview)}`,
    `👤 From | ${linkOrText(accountUrl(cfg, event.account), 'Wallet', !preview)}`,
    chartLine(cfg),
    '',
    ...footerLines(metrics),
  ].join('\n');
}

export function sampleEvent(
  kind: MediaKind,
  metrics: TokenMetrics,
  cfg: ViewConfig,
): BuyEvent | LiquidityEvent | BurnEvent {
  const now = Date.now();
  const hash = '0'.repeat(64);
  const account = 'Preview';
  const price = metrics.priceXrp && metrics.priceXrp > 0 ? metrics.priceXrp : 0.0001;

  if (kind === 'buy') {
    const tokenAmount = 1000;
    const xrpAmount = Math.max(0.001, tokenAmount * price);
    return {
      kind: 'buy',
      txHash: hash,
      ledgerIndex: 0,
      timestampMs: now,
      account,
      tokenAmount,
      xrpAmount,
      priceXrp: xrpAmount / tokenAmount,
      source: 'amm',
      newHolder: true,
    };
  }
  if (kind === 'liquidity') {
    return {
      kind: 'liquidity',
      txHash: hash,
      ledgerIndex: 0,
      timestampMs: now,
      account,
      xrpAdded: metrics.liquidityXrp ? Math.max(1, metrics.liquidityXrp * 0.05) : 10,
      tokenAdded: metrics.liquidityToken ? Math.max(1, metrics.liquidityToken * 0.05) : 1000,
      eventType: 'add',
    };
  }
  return {
    kind: 'burn',
    txHash: hash,
    ledgerIndex: 0,
    timestampMs: now,
    account,
    tokenAmount: metrics.supply > 0 ? Math.max(1, metrics.supply * 0.01) : 1000,
  };
}

export function buildAlertView(
  event: TokenEvent,
  metrics: TokenMetrics,
  cfg: ViewConfig,
  settings: RuntimeSettings,
  options: { preview?: boolean } = {},
): AlertView {
  const preview = options.preview ?? false;

  if (event.kind === 'liquidity') {
    return {
      text: liquidityCaption(event, metrics, cfg, settings.emoji.liquidity, preview),
      media: settings.media.liquidity,
      keyboard: alertKeyboard(cfg, {
        account: event.account,
        accountLabel: 'Provider',
        txHash: event.txHash,
        preview,
      }),
    };
  }

  if (event.kind === 'burn') {
    return {
      text: burnCaption(event, metrics, cfg, settings.emoji.burn, preview),
      media: settings.media.burn,
      keyboard: alertKeyboard(cfg, {
        account: event.account,
        accountLabel: 'Account',
        txHash: event.txHash,
        preview,
      }),
    };
  }

  const isSell = event.kind === 'sell';
  return {
    text: isSell
      ? sellCaption(event, metrics, cfg, settings.emoji.buy, preview)
      : buyCaption(event, metrics, cfg, settings.emoji.buy, preview),
    media: settings.media.buy,
    keyboard: alertKeyboard(cfg, {
      account: event.account,
      accountLabel: 'Wallet',
      txHash: event.txHash,
      preview,
    }),
  };
}

export function buildStatsView(metrics: TokenMetrics, cfg: ViewConfig): AlertView {
  const sym = esc(cfg.token.symbol);
  const lines = [
    `<b>Ember Buy Bot · $${sym}</b>`,
    `<i>${esc(cfg.token.name)} · XRPL Mainnet</i>`,
    '',
    ...metricLines(metrics),
    `💧 Liquidity: <b>${
      metrics.liquidityXrp !== null && metrics.liquidityToken !== null
        ? `${fmtXrp(metrics.liquidityXrp, true)} XRP / ${fmtToken(metrics.liquidityToken, true)} ${sym}`
        : '—'
    }</b>`,
    `🪙 Supply: <b>${fmtToken(metrics.supply, true)} ${sym}</b>`,
    `🔥 Burned (tracked): <b>${fmtToken(metrics.burnedTracked, true)} ${sym}</b>`,
    '',
    `Issuer: <code>${esc(cfg.token.issuer)}</code>`,
    `Currency: <code>${esc(cfg.token.currency.length > 20 ? shortHash(cfg.token.currency) : cfg.token.currency)}</code>`,
    `Price source: ${priceSourceLabel(metrics.priceSource)} · Updated ${fmtUtc(metrics.updatedAt)}`,
  ];
  const keyboard: InlineKeyboard = [];
  const row: InlineButton[] = [];
  if (cfg.tokenUrl) row.push({ text: 'Token page', url: cfg.tokenUrl });
  if (cfg.telegramUrl) row.push({ text: '📱 Telegram', url: cfg.telegramUrl });
  if (cfg.xUrl) row.push({ text: '𝕏', url: cfg.xUrl });
  row.push({ text: '🔄 Refresh', callback_data: 'stats:refresh' });
  keyboard.push(row);
  return { text: lines.join('\n'), media: null, keyboard };
}

export function buildHoldersView(metrics: TokenMetrics, cfg: ViewConfig): AlertView {
  const sym = esc(cfg.token.symbol);
  const lines = [`<b>Top holders · $${sym}</b>`, ''];
  if (!metrics.topHolders.length) {
    lines.push('No holder data yet.');
  } else {
    metrics.topHolders.forEach((holder, index) => {
      lines.push(
        `${index + 1}. <a href="${esc(accountUrl(cfg, holder.account))}">${esc(shortAddress(holder.account))}</a> — ` +
          `<b>${fmtToken(holder.balance, holder.balance >= 1_000_000)} ${sym}</b> (${fmtPercent(holder.percent)})`,
      );
    });
  }
  lines.push(
    '',
    `Holders: <b>${fmtNumber(metrics.holders)}</b> · Trust lines: <b>${fmtNumber(metrics.trustLines)}</b>`,
    `Updated ${fmtUtc(metrics.updatedAt)}`,
  );
  return {
    text: lines.join('\n'),
    media: null,
    keyboard: [[{ text: '📊 Stats', callback_data: 'stats' }]],
  };
}

export function buildHelpMessage(botUsername?: string): string {
  const mention = botUsername ? `@${esc(botUsername)}` : 'this bot';
  return [
    '<b>Ember Buy Bot</b>',
    'I post buys, liquidity adds, and burns for XRPL tokens. Each group chooses its own tokens and settings.',
    '',
    '<b>Set up a group</b>',
    '/addtoken &lt;issuer&gt; [ticker] — track a token and turn on its alerts in this group',
    '/buysettings — open the settings menu: links, min buy, emojis, and images',
    '/preview [buy|liquidity|burn|stats] — post a sample alert',
    '/enable — post alerts in this chat',
    '/stop — stop all alerts in this chat',
    '',
    '<b>Token data</b>',
    '/stats [ticker] — price, market cap, volume, holders, trust lines',
    '/holders [ticker] — top 10 holders',
    '',
    '<b>Direct commands (same as the menu)</b>',
    '/setbuyimage, /setliqimage, /setburnimage — set the alert photo or GIF',
    '/setemoji [buy|liquidity|burn] &lt;emoji&gt; — choose an alert emoji',
    '/resetimage [buy|liquidity|burn] — go back to the default image',
    '/id — show chat and user IDs',
    '',
    `Add ${mention} to any group. A group admin can set up that group without changing other groups.`,
    'To upload an image, reply to the bot\'s prompt. This works with Telegram privacy mode on.',
    '',
    '<b>Launch your own token</b>',
    `Use <a href="${LAUNCHPAD_BOT_URL}">@emberlaunchbot</a> to launch a token on Ember Launchpad.`,
  ].join('\n');
}

function mediaDescription(active: MediaSetting | null): string {
  if (!active) return 'not set (text only)';
  const type = active.type === 'animation' ? 'GIF' : active.type === 'document' ? 'GIF file' : 'photo';
  if (active.fileId) return `uploaded ${type} (${shortHash(active.fileId)})`;
  return `URL (${type})`;
}

function shortLink(url: string | null): string {
  if (!url) return 'not set';
  return esc(url.length > 48 ? `${url.slice(0, 45)}…` : url);
}

export function buildSettingsMessage(
  config: Config,
  tokens: TokenRow[],
  settings: RuntimeSettings,
  botUsername?: string,
): string {
  const lines = ['<b>Buy settings · this chat</b>', ''];
  if (!tokens.length) {
    lines.push('Token: <b>none yet</b>');
    lines.push('Send <code>/addtoken &lt;issuer&gt; [ticker]</code> to add a token to this chat.');
  } else {
    lines.push(`<b>${tokens.length === 1 ? 'Token' : 'Tokens'}</b>`);
    for (const token of tokens) {
      lines.push(`$${esc(token.symbol)} · <code>${esc(token.issuer)}</code>`);
    }
  }
  lines.push(
    '',
    '<b>Alerts</b>',
    `Min buy for alerts: <b>${fmtXrp(settings.minBuyAlertXrp)} XRP</b>${settings.minBuyAlertXrp === 0 ? ' (all buys)' : ''}`,
    `Sell alerts: ${config.sellAlerts ? 'on' : 'off'}`,
    '',
    '<b>Links under each alert</b>',
    `Chart / token page: ${shortLink(settings.chartUrl)}`,
    `Telegram: ${shortLink(settings.telegramUrl)}`,
    `X: ${shortLink(settings.xUrl)}`,
    '',
    '<b>Emojis</b>',
    `Buy: ${esc(settings.emoji.buy)} · Liquidity: ${esc(settings.emoji.liquidity)} · Burn: ${esc(settings.emoji.burn)}`,
    '',
    '<b>Images and GIFs</b>',
    `Buy: ${mediaDescription(settings.media.buy)}`,
    `Liquidity: ${mediaDescription(settings.media.liquidity)}`,
    `Burn: ${mediaDescription(settings.media.burn)}`,
  );
  if (botUsername) lines.push('', `Bot: @${esc(botUsername)}`);
  return lines.join('\n');
}

export function buildSettingsKeyboard(): InlineKeyboard {
  return [
    [
      { text: '➕ Add token', callback_data: 'bs:addtoken' },
      { text: '👁 Preview buy', callback_data: 'bs:preview' },
    ],
    [
      { text: '🏦 Min buy', callback_data: 'bs:minbuy' },
      { text: '🔗 Chart link', callback_data: 'bs:chart' },
    ],
    [
      { text: '📱 Telegram link', callback_data: 'bs:tg' },
      { text: '𝕏 X link', callback_data: 'bs:x' },
    ],
    [
      { text: '😀 Emojis', callback_data: 'bs:emoji' },
      { text: '🖼 Media', callback_data: 'bs:media' },
    ],
  ];
}

export function buildSubmenuKeyboard(kind: 'emoji' | 'media'): InlineKeyboard {
  const action = kind === 'emoji' ? 'Set' : 'Upload';
  return [
    [
      { text: `${action} buy`, callback_data: `bs:${kind}:buy` },
      { text: `${action} liquidity`, callback_data: `bs:${kind}:liquidity` },
    ],
    [{ text: `${action} burn`, callback_data: `bs:${kind}:burn` }],
  ];
}
