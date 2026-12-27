import path from 'node:path';
import type { Config, MediaKind, MediaSetting, TokenConfig } from './types.js';
import {
  currencyLabel,
  isGifUrl,
  normalizeCurrency,
  tickerToCurrency,
} from './format.js';

// Public XRPL servers on port 443. Many hosts block other ports, so the
// port-51234 Ripple server is only a fallback.
export const MAINNET_RPC = 'https://xrplcluster.com';
export const MAINNET_WSS = 'wss://xrplcluster.com';
export const FALLBACK_RPC = 'https://s1.ripple.com:51234';
export const FALLBACK_WSS = 'wss://s1.ripple.com';
export const MAINNET_EXPLORER = 'https://livenet.xrpl.org';

export const DEFAULT_EMOJI: Record<MediaKind, string> = {
  buy: '🔥',
  liquidity: '💧',
  burn: '🔥',
};

const ADDRESS_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

export class ConfigError extends Error {}

function commaList(value: string | undefined): string[] {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function mediaFromUrl(name: string, url: string | undefined): MediaSetting | null {
  const clean = String(url ?? '').trim();
  if (!clean) return null;
  if (!/^https?:\/\//i.test(clean)) {
    throw new ConfigError(`${name} must be a public http or https image or GIF URL.`);
  }
  return { type: isGifUrl(clean) ? 'animation' : 'photo', url: clean };
}

function defaultEmoji(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = String(env[name] ?? '').trim();
  if (!value) return fallback;
  if (Array.from(value).length > 16 || /\s/.test(value)) {
    throw new ConfigError(`${name} must be one emoji with no spaces.`);
  }
  return value;
}

function numberFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  { min = 0, integer = false }: { min?: number; integer?: boolean } = {},
): number {
  const raw = String(env[name] ?? '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new ConfigError(`${name} must be ${integer ? 'a whole number' : 'a number'} of at least ${min}.`);
  }
  return value;
}

/**
 * Build a token currency from TOKEN_TICKER or TOKEN_CURRENCY.
 * Tickers follow the same rule as Ember Launchpad.
 */
export function resolveTokenCurrency(env: NodeJS.ProcessEnv): { currency: string; symbol: string } {
  return resolveCurrency(
    String(env.TOKEN_TICKER ?? '').trim(),
    String(env.TOKEN_CURRENCY ?? '').trim(),
    String(env.TOKEN_SYMBOL ?? '').trim(),
  );
}

/** Shared by the environment token and /addtoken. */
export function resolveCurrency(
  tickerRaw: string,
  rawCurrencyRaw: string,
  symbolRaw = '',
): { currency: string; symbol: string } {
  const ticker = tickerRaw.trim().toUpperCase();
  const rawCurrency = rawCurrencyRaw.trim().toUpperCase();
  const symbolEnv = symbolRaw.trim();

  if (!ticker && !rawCurrency) {
    throw new ConfigError('Set TOKEN_TICKER (for example SRPL) or TOKEN_CURRENCY.');
  }

  let currency: string;
  if (ticker) {
    if (!/^[A-Z0-9]{3,20}$/.test(ticker) || ticker === 'XRP') {
      throw new ConfigError('TOKEN_TICKER must be 3 to 20 letters or numbers and cannot be XRP.');
    }
    currency = tickerToCurrency(ticker);
  } else {
    currency = normalizeCurrency(rawCurrency);
    if (!(currency.length === 3 && /^[A-Z0-9]{3}$/.test(currency)) && !/^[0-9A-F]{40}$/.test(currency)) {
      throw new ConfigError('TOKEN_CURRENCY must be a 3-character code or a 40-character hex code.');
    }
    if (currency === 'XRP') throw new ConfigError('XRP is not a token currency.');
  }

  if (ticker && rawCurrency) {
    const fromTicker = tickerToCurrency(ticker);
    const normalized = rawCurrency.length === 3 ? rawCurrency : rawCurrency.padEnd(40, '0');
    if (fromTicker !== normalized) {
      throw new ConfigError('TOKEN_TICKER and TOKEN_CURRENCY do not match.');
    }
  }

  return {
    currency,
    symbol: symbolEnv || ticker || currencyLabel(currency),
  };
}

/** Optional default token from the environment. Returns null when TOKEN_* is empty. */
function envTokenFrom(env: NodeJS.ProcessEnv): { token: TokenConfig; tokenUrl: string | null } | null {
  const issuer = String(env.TOKEN_ISSUER ?? '').trim();
  const hasCurrency = String(env.TOKEN_TICKER ?? '').trim() !== '' || String(env.TOKEN_CURRENCY ?? '').trim() !== '';
  if (!issuer && !hasCurrency) return null;

  if (!issuer) {
    throw new ConfigError('TOKEN_ISSUER is required when TOKEN_TICKER or TOKEN_CURRENCY is set.');
  }
  if (!ADDRESS_RE.test(issuer)) {
    throw new ConfigError('TOKEN_ISSUER must be a valid XRPL address (it starts with "r").');
  }
  const { currency, symbol } = resolveTokenCurrency(env);
  const name = String(env.TOKEN_NAME ?? '').trim() || symbol;

  const supplyRaw = String(env.TOKEN_SUPPLY ?? '').trim();
  let supply: number | undefined;
  if (supplyRaw) {
    supply = Number(supplyRaw.replace(/[,_\s]/g, ''));
    if (!Number.isFinite(supply) || supply <= 0) {
      throw new ConfigError('TOKEN_SUPPLY must be a positive number.');
    }
  }

  const tokenUrlRaw = String(env.TOKEN_URL ?? '').trim();
  if (tokenUrlRaw && !/^https?:\/\//i.test(tokenUrlRaw)) {
    throw new ConfigError('TOKEN_URL must start with http:// or https://.');
  }

  return { token: { issuer, currency, symbol, name, supply }, tokenUrl: tokenUrlRaw || null };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const telegramToken = String(env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!telegramToken) throw new ConfigError('TELEGRAM_BOT_TOKEN is required.');

  const envToken = envTokenFrom(env);

  const burnAddresses = commaList(env.BURN_ADDRESSES);
  for (const address of burnAddresses) {
    if (!ADDRESS_RE.test(address)) throw new ConfigError(`BURN_ADDRESSES has an invalid address: ${address}`);
  }

  const adminUserIds = new Set(commaList(env.ADMIN_USER_IDS));
  for (const id of adminUserIds) {
    if (!/^-?\d+$/.test(id)) throw new ConfigError('ADMIN_USER_IDS must be numeric Telegram user IDs.');
  }

  const dbPath = path.resolve(String(env.DB_PATH ?? '').trim() || 'data/ember-buy-bot.sqlite');
  const rpcUrls = commaList(env.XRPL_RPC_URL);
  const wssUrls = commaList(env.XRPL_WSS_URL);

  return {
    telegramToken,
    telegramApiBase: (String(env.TELEGRAM_API_BASE ?? '').trim() || 'https://api.telegram.org').replace(/\/$/, ''),
    telegramChatIds: commaList(env.TELEGRAM_CHAT_ID),
    adminUserIds,
    envToken: envToken?.token ?? null,
    envTokenUrl: envToken?.tokenUrl ?? null,
    xrplRpcUrls: rpcUrls.length ? rpcUrls : [MAINNET_RPC, FALLBACK_RPC],
    xrplWssUrls: wssUrls.length ? wssUrls : [MAINNET_WSS, FALLBACK_WSS],
    explorerUrl: (String(env.XRPL_EXPLORER_URL ?? '').trim() || MAINNET_EXPLORER).replace(/\/$/, ''),
    dbPath,
    botLogoPath: path.resolve(String(env.BOT_LOGO_PATH ?? '').trim() || 'assets/ember-buybot-logo.jpg'),
    metricsTtlMs: numberFromEnv(env, 'METRICS_TTL_MS', 8_000, { min: 0, integer: true }),
    minBuyAlertXrp: numberFromEnv(env, 'MIN_BUY_ALERT_XRP', 0, { min: 0 }),
    sellAlerts: /^(1|true|yes)$/i.test(String(env.SELL_ALERTS ?? '').trim()),
    maxBackfillLedgers: numberFromEnv(env, 'MAX_BACKFILL_LEDGERS', 300, { min: 1, integer: true }),
    watchRefreshMs: numberFromEnv(env, 'WATCH_REFRESH_MS', 60_000, { min: 5_000, integer: true }),
    defaultMedia: {
      buy: mediaFromUrl('BUY_IMAGE_URL', env.BUY_IMAGE_URL),
      liquidity: mediaFromUrl('LIQUIDITY_IMAGE_URL', env.LIQUIDITY_IMAGE_URL),
      burn: mediaFromUrl('BURN_IMAGE_URL', env.BURN_IMAGE_URL),
    },
    defaultEmoji: {
      buy: defaultEmoji(env, 'BUY_EMOJI', DEFAULT_EMOJI.buy),
      liquidity: defaultEmoji(env, 'LIQUIDITY_EMOJI', DEFAULT_EMOJI.liquidity),
      burn: defaultEmoji(env, 'BURN_EMOJI', DEFAULT_EMOJI.burn),
    },
    burnAddresses,
  };
}
