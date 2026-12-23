import type { Config, MediaKind, MediaSetting, TokenRow, ViewConfig } from './types.js';
import type { Store } from './store.js';

/** Settings that belong to one chat, with environment defaults filled in. */
export interface RuntimeSettings {
  media: Record<MediaKind, MediaSetting | null>;
  emoji: Record<MediaKind, string>;
  /** Smallest buy in XRP that gets an alert in this chat. 0 means all buys. */
  minBuyAlertXrp: number;
  telegramUrl: string | null;
  xUrl: string | null;
  /** Chart / token page link. Falls back to TOKEN_URL for the environment token. */
  chartUrl: string | null;
}

export const MEDIA_KINDS: MediaKind[] = ['buy', 'liquidity', 'burn'];
export type ChatLinkField = 'tg' | 'x' | 'chart';

export function parseMediaKind(value: string | undefined): MediaKind | 'all' | null {
  const clean = String(value ?? '').trim().toLowerCase();
  if (clean === 'all') return 'all';
  if (clean === 'buy') return 'buy';
  if (clean === 'liquidity' || clean === 'liq') return 'liquidity';
  if (clean === 'burn') return 'burn';
  return null;
}

function chatKey(chatId: string, name: string): string {
  return `chat:${chatId}:${name}`;
}

export function mediaSettingKey(chatId: string, kind: MediaKind): string {
  return chatKey(chatId, `media:${kind}`);
}

export function emojiSettingKey(chatId: string, kind: MediaKind): string {
  return chatKey(chatId, `emoji:${kind}`);
}

function linkSettingKey(chatId: string, field: ChatLinkField): string {
  return chatKey(chatId, `link:${field}`);
}

function minBuySettingKey(chatId: string): string {
  return chatKey(chatId, 'minbuy');
}

function cleanUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return /^https?:\/\//i.test(text) ? text : null;
}

function isMediaSetting(value: unknown): value is MediaSetting {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as MediaSetting;
  if (candidate.type !== 'photo' && candidate.type !== 'animation' && candidate.type !== 'document') {
    return false;
  }
  return typeof candidate.fileId === 'string' || typeof candidate.url === 'string';
}

function isEnvToken(config: Config, token: TokenRow): boolean {
  const env = config.envToken;
  return !!env && env.issuer === token.issuer && env.currency.toUpperCase() === token.currency.toUpperCase();
}

export function loadRuntimeSettings(
  store: Store,
  config: Config,
  chatId: string,
  token: TokenRow | null,
): RuntimeSettings {
  const media = {} as Record<MediaKind, MediaSetting | null>;
  const emoji = {} as Record<MediaKind, string>;
  for (const kind of MEDIA_KINDS) {
    const saved = store.getJson<MediaSetting>(mediaSettingKey(chatId, kind));
    media[kind] = isMediaSetting(saved) ? saved : config.defaultMedia[kind];
    emoji[kind] = store.getSetting(emojiSettingKey(chatId, kind)) || config.defaultEmoji[kind];
  }

  const minRaw = store.getSetting(minBuySettingKey(chatId));
  const minValue = minRaw !== null ? Number(minRaw) : NaN;
  const minBuyAlertXrp = Number.isFinite(minValue) && minValue >= 0 ? minValue : config.minBuyAlertXrp;

  const chartSaved = cleanUrl(store.getSetting(linkSettingKey(chatId, 'chart')));
  const chartUrl = chartSaved ?? (token && isEnvToken(config, token) ? config.envTokenUrl : null);

  return {
    media,
    emoji,
    minBuyAlertXrp,
    telegramUrl: cleanUrl(store.getSetting(linkSettingKey(chatId, 'tg'))),
    xUrl: cleanUrl(store.getSetting(linkSettingKey(chatId, 'x'))),
    chartUrl,
  };
}

export function toViewConfig(config: Config, token: TokenRow, settings: RuntimeSettings): ViewConfig {
  return {
    explorerUrl: config.explorerUrl,
    token,
    tokenUrl: settings.chartUrl,
    telegramUrl: settings.telegramUrl,
    xUrl: settings.xUrl,
  };
}

export function setMediaSetting(store: Store, chatId: string, kind: MediaKind, media: MediaSetting): void {
  store.setSetting(mediaSettingKey(chatId, kind), JSON.stringify(media));
}

export function resetMediaSetting(store: Store, chatId: string, kind: MediaKind): void {
  store.deleteSetting(mediaSettingKey(chatId, kind));
}

export function setEmojiSetting(store: Store, chatId: string, kind: MediaKind, emoji: string): void {
  store.setSetting(emojiSettingKey(chatId, kind), emoji);
}

export function setMinBuySetting(store: Store, chatId: string, xrp: number | null): void {
  if (xrp === null) store.deleteSetting(minBuySettingKey(chatId));
  else store.setSetting(minBuySettingKey(chatId), String(xrp));
}

export function setLinkSetting(store: Store, chatId: string, field: ChatLinkField, url: string | null): void {
  if (url === null) store.deleteSetting(linkSettingKey(chatId, field));
  else store.setSetting(linkSettingKey(chatId, field), url);
}

/** One emoji, no spaces or line breaks. ZWJ sequences are allowed. */
export function isValidEmoji(value: string): boolean {
  const clean = value.trim();
  if (!clean || clean.length > 64) return false;
  if (/\s/.test(clean)) return false;
  return Array.from(clean).length <= 16;
}
