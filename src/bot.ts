import type { Config, MediaKind, MediaType, TokenConfig, TokenMetrics, TokenRow, ViewConfig } from './types.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Store } from './store.js';
import type { MetricsService } from './metrics.js';
import { fallbackMetrics } from './metrics.js';
import type { XrplRpc } from './xrpl.js';
import type { TelegramClient } from './telegram.js';
import { TelegramError } from './telegram.js';
import { sendView } from './alerts.js';
import {
  BOT_DESCRIPTION,
  BOT_SHORT_DESCRIPTION,
  buildAlertView,

  buildHelpMessage,
  buildHoldersView,
  buildSettingsKeyboard,
  buildSettingsMessage,
  buildStatsView,
  buildSubmenuKeyboard,
  KIND_LABEL,
  sampleEvent,
} from './views.js';
import {
  isValidEmoji,
  loadRuntimeSettings,
  MEDIA_KINDS,
  parseMediaKind,
  resetMediaSetting,
  setEmojiSetting,
  setLinkSetting,
  setMediaSetting,
  setMinBuySetting,
  toViewConfig,
} from './settings.js';
import type { ChatLinkField } from './settings.js';
import { currencyLabel, esc, fmtXrp, tickerToCurrency } from './format.js';

export interface BuyBotDeps {
  config: Config;
  store: Store;
  telegram: TelegramClient;
  metrics: MetricsService;
  rpc: XrplRpc;
  log: (message: string) => void;
}

interface ParsedCommand {
  command: string;
  mention: string | null;
  args: string[];
  rawArgs: string;
}

interface PendingUpload {
  mode: 'upload';
  media: MediaKind;
  expiresAt: number;
}

interface PendingInput {
  mode: 'input';
  field: 'minbuy' | 'tg' | 'x' | 'chart' | 'emoji';
  emojiKind?: MediaKind;
  expiresAt: number;
}

type Pending = PendingUpload | PendingInput;

const BOT_COMMANDS = [
  { command: 'start', description: 'Show help and turn on alerts in a group' },
  { command: 'addtoken', description: 'Track a token in this group: /addtoken <issuer> [ticker]' },
  { command: 'buysettings', description: 'Open the settings menu for this group' },
  { command: 'preview', description: 'Post a sample alert' },
  { command: 'stats', description: 'Price, market cap, volume, holders, trust lines' },
  { command: 'holders', description: 'Top 10 holders' },
  { command: 'setbuyimage', description: 'Set the buy alert photo or GIF' },
  { command: 'setliqimage', description: 'Set the liquidity alert photo or GIF' },
  { command: 'setburnimage', description: 'Set the burn alert photo or GIF' },
  { command: 'setemoji', description: 'Choose an alert emoji' },
  { command: 'enable', description: 'Post alerts in this chat' },
  { command: 'stop', description: 'Stop all alerts in this chat' },
  { command: 'help', description: 'Show all commands' },
];

const UPLOAD_TTL_MS = 10 * 60 * 1000;
const ADMIN_CACHE_MS = 60_000;
const ADDRESS_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseCommand(text: string): ParsedCommand | null {
  const match = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const rawArgs = (match[3] ?? '').trim();
  return {
    command: match[1].toLowerCase(),
    mention: match[2] ?? null,
    rawArgs,
    args: rawArgs ? rawArgs.split(/\s+/) : [],
  };
}

/** Turn "off", a handle, or a partial link into a clean URL. */
export function parseLinkInput(rawInput: string, field: ChatLinkField): { url: string | null } | { error: string } {
  const raw = rawInput.trim();
  if (/^(-|off|none|clear|remove)$/i.test(raw)) return { url: null };
  if (!raw) return { error: 'Send a link, or send "off" to remove it.' };

  if (field === 'tg') {
    const handle = /^@?([A-Za-z0-9_]{4,32})$/.exec(raw);
    if (handle) return { url: `https://t.me/${handle[1]}` };
    const withScheme = /^https?:\/\//i.test(raw)
      ? raw
      : /^(t\.me|telegram\.me)\//i.test(raw)
        ? `https://${raw}`
        : raw;
    if (/^https?:\/\/[^\s]+$/i.test(withScheme)) return { url: withScheme };
    return { error: 'Send a Telegram link or @username. Example: https://t.me/yourchannel' };
  }

  if (field === 'x') {
    const handle = /^@?([A-Za-z0-9_]{1,15})$/.exec(raw);
    if (handle) return { url: `https://x.com/${handle[1]}` };
    const withScheme = /^https?:\/\//i.test(raw)
      ? raw
      : /^(x\.com|twitter\.com)\//i.test(raw)
        ? `https://${raw}`
        : raw;
    if (/^https?:\/\/[^\s]+$/i.test(withScheme)) return { url: withScheme };
    return { error: 'Send an X link or @handle. Example: https://x.com/yourproject' };
  }

  const withScheme = /^https?:\/\//i.test(raw)
    ? raw
    : /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\//.test(raw)
      ? `https://${raw}`
      : raw;
  if (/^https?:\/\/[^\s]+$/i.test(withScheme)) return { url: withScheme };
  return { error: 'Send a link that starts with https://. Example: https://launchpad.example/token' };
}

export class BuyBot {
  private running = false;
  private offset = 0;
  private botUsername = '';
  private pending = new Map<string, Pending>();
  private adminCache = new Map<string, { at: number; admin: boolean }>();

  constructor(private readonly deps: BuyBotDeps) {}

  async start(): Promise<void> {
    const { telegram, log } = this.deps;
    const me = await telegram.getMe();
    this.botUsername = me.username ?? '';
    const profileSetup: Array<[string, () => Promise<boolean>]> = [
      ['command list', () => telegram.setMyCommands(BOT_COMMANDS)],
      ['description', () => telegram.setMyDescription(BOT_DESCRIPTION)],
      ['short description', () => telegram.setMyShortDescription(BOT_SHORT_DESCRIPTION)],
    ];
    for (const [name, run] of profileSetup) {
      try {
        await run();
      } catch (error) {
        log(`[bot] Could not set ${name}: ${(error as Error).message}`);
      }
    }
    await this.syncProfilePhoto();
    this.running = true;
    log(`[bot] Telegram bot @${this.botUsername || 'unknown'} is running (long polling).`);
    void this.pollLoop();
  }

  stop(): void {
    this.running = false;
  }

  /** Upload the logo once, and again only when the file content changes. */
  private async syncProfilePhoto(): Promise<void> {
    const { telegram, store, config, log } = this.deps;
    const logoPath = config.botLogoPath;
    try {
      if (!existsSync(logoPath)) return;
      const hash = createHash('sha256').update(await readFile(logoPath)).digest('hex');
      if (store.getSetting('bot:profile_photo_hash') === hash) return;
      await telegram.setMyProfilePhoto(logoPath);
      store.setSetting('bot:profile_photo_hash', hash);
      log('[bot] Bot profile photo updated.');
    } catch (error) {
      log(`[bot] Could not set profile photo: ${(error as Error).message}`);
    }
  }

  private async pollLoop(): Promise<void> {
    const { telegram, log } = this.deps;
    while (this.running) {
      try {
        const updates = await telegram.getUpdates(this.offset, 25);
        for (const update of updates) {
          if (!this.running) break;
          const updateId = Number(update?.update_id);
          if (Number.isInteger(updateId)) this.offset = Math.max(this.offset, updateId + 1);
          try {
            await this.handleUpdate(update);
          } catch (error) {
            log(`[bot] update ${updateId} failed: ${(error as Error).message}`);
          }
        }
      } catch (error) {
        if (!this.running) break;
        const code = error instanceof TelegramError ? error.code : 0;
        const description = error instanceof Error ? error.message : String(error);
        if (code === 409) {
          log('[bot] Telegram conflict (409). Another bot copy uses this token. Retrying in 10s.');
          await sleep(10_000);
        } else {
          log(`[bot] polling failed: ${description}`);
          await sleep(2000);
        }
      }
    }
  }

  private async handleUpdate(update: any): Promise<void> {
    if (update?.callback_query) {
      await this.handleCallback(update.callback_query);
      return;
    }
    if (update?.message) await this.handleMessage(update.message);
  }

  /* ---------- Admin checks ---------- */

  private async isAdmin(chat: any, from: any): Promise<boolean> {
    const userId = String(from?.id ?? '');
    if (!userId) return false;
    const { config, telegram } = this.deps;
    if (config.adminUserIds.size > 0) return config.adminUserIds.has(userId);
    if (chat?.type === 'private') return true;

    const key = `${chat.id}:${userId}`;
    const cached = this.adminCache.get(key);
    if (cached && Date.now() - cached.at < ADMIN_CACHE_MS) return cached.admin;
    let admin = false;
    try {
      const member = await telegram.getChatMember(String(chat.id), userId);
      admin = member.status === 'creator' || member.status === 'administrator';
    } catch {
      admin = false;
    }
    this.adminCache.set(key, { at: Date.now(), admin });
    return admin;
  }

  private async requireAdmin(chat: any, from: any, chatId: string): Promise<boolean> {
    if (await this.isAdmin(chat, from)) return true;
    await this.sendPlain(
      chatId,
      'Only a group admin or a user in ADMIN_USER_IDS can change settings or turn alerts on and off.',
    );
    return false;
  }

  private chatTitle(chat: any): string {
    return String((chat?.title ?? (chat?.username ? `@${chat.username}` : chat?.first_name ?? '')) || '');
  }

  private async sendPlain(chatId: string, text: string, keyboard?: any): Promise<void> {
    await this.deps.telegram.sendMessageHtml(chatId, text, keyboard);
  }

  /* ---------- Per-chat token helpers ---------- */

  private primaryToken(chatId: string): TokenRow | null {
    return this.deps.store.listChatTokens(chatId)[0] ?? null;
  }

  /** Find a token linked to this chat, by ticker or issuer. Defaults to the first one. */
  private chatTokenFor(chatId: string, selector?: string): TokenRow | null {
    const tokens = this.deps.store.listChatTokens(chatId);
    if (!selector) return tokens[0] ?? null;
    const clean = selector.trim().replace(/^\$/, '').toLowerCase();
    return (
      tokens.find(
        (token) =>
          token.symbol.toLowerCase() === clean ||
          token.issuer.toLowerCase() === clean ||
          token.currency.toLowerCase() === clean.replace(/^0x/, ''),
      ) ?? null
    );
  }

  /** Existing groups with no token get the environment token once. */
  private linkEnvTokenIfEmpty(chatId: string): void {
    const { config, store } = this.deps;
    if (!config.envToken) return;
    if (store.listChatTokens(chatId).length > 0) return;
    const token = store.findToken(config.envToken.issuer, config.envToken.currency);
    if (token) store.addChatToken(chatId, token.id);
  }

  private viewFor(chatId: string, token: TokenRow): { view: ViewConfig; minBuy: number } {
    const settings = loadRuntimeSettings(this.deps.store, this.deps.config, chatId, token);
    return { view: toViewConfig(this.deps.config, token, settings), minBuy: settings.minBuyAlertXrp };
  }

  /* ---------- Messages ---------- */

  private async handleMessage(message: any): Promise<void> {
    const chat = message.chat;
    const from = message.from;
    if (!chat || !from) return;
    const chatId = String(chat.id);
    const userId = String(from.id);

    const upload = this.extractUpload(message);
    if (upload) {
      await this.handleUpload(chat, from, chatId, upload);
      return;
    }

    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!text) return;
    if (!text.startsWith('/')) {
      await this.handlePendingInput(chat, from, chatId, text);
      return;
    }
    const parsed = parseCommand(text);
    if (!parsed) return;
    const { command, mention, args } = parsed;
    if (mention && this.botUsername && mention.toLowerCase() !== this.botUsername.toLowerCase()) return;

    const title = this.chatTitle(chat);

    switch (command) {
      case 'start': {
        if (chat.type === 'private') {
          await this.sendPlain(chatId, buildHelpMessage(this.botUsername), [
            [{ text: '⚙️ Settings', callback_data: 'bs:refresh' }],
          ]);
          return;
        }
        if (await this.isAdmin(chat, from)) {
          this.deps.store.enableChat(chatId, title);
          this.linkEnvTokenIfEmpty(chatId);
          const tokens = this.deps.store.listChatTokens(chatId);
          const status = tokens.length
            ? `Alerts are on in this chat for <b>${tokens.map((token) => `$${esc(token.symbol)}`).join(', ')}</b>.`
            : 'Alerts are on in this chat. Send <code>/addtoken &lt;issuer&gt; [ticker]</code> to add a token to track here, or /buysettings to open the menu.';
          await this.sendPlain(chatId, `${status}\n\n${buildHelpMessage(this.botUsername)}`, [
            [{ text: '⚙️ Settings', callback_data: 'bs:refresh' }],
          ]);
        } else {
          await this.sendPlain(
            chatId,
            `Alerts are off in this chat. A group admin must send /start or /enable here.\n\n${buildHelpMessage(this.botUsername)}`,
          );
        }
        return;
      }
      case 'help':
        await this.sendPlain(chatId, buildHelpMessage(this.botUsername));
        return;
      case 'id': {
        const lines = [
          `Chat ID: <code>${esc(chatId)}</code>`,
          `User ID: <code>${esc(userId)}</code>`,
        ];
        if (this.botUsername) lines.push(`Bot: @${esc(this.botUsername)}`);
        await this.sendPlain(chatId, lines.join('\n'));
        return;
      }
      case 'addtoken': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        await this.addToken(chat, chatId, title, args);
        return;
      }
      case 'buysettings':
      case 'settings': {
        await this.sendSettings(chatId);
        return;
      }
      case 'stats': {
        await this.sendStats(chatId, args[0]);
        return;
      }
      case 'holders':
      case 'top': {
        await this.sendHolders(chatId, args[0]);
        return;
      }
      case 'setbuyimage':
      case 'setliqimage':
      case 'setliquidityimage':
      case 'setburnimage': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        const kind: MediaKind =
          command === 'setbuyimage' ? 'buy' : command === 'setburnimage' ? 'burn' : 'liquidity';
        await this.startMediaUpload(chatId, kind);
        return;
      }
      case 'cancel': {
        const removed = this.pending.delete(chatId);
        await this.sendPlain(chatId, removed ? 'Request cancelled.' : 'Nothing to cancel.');
        return;
      }
      case 'setemoji': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        const settings = loadRuntimeSettings(this.deps.store, this.deps.config, chatId, this.primaryToken(chatId));
        if (args.length === 0) {
          await this.sendPlain(
            chatId,
            `Current emojis — Buy: ${esc(settings.emoji.buy)} · Liquidity: ${esc(settings.emoji.liquidity)} · Burn: ${esc(settings.emoji.burn)}\n\n` +
              'Use <code>/setemoji buy 🔥</code>, <code>/setemoji liquidity 💧</code>, or <code>/setemoji burn 🔥</code>.',
          );
          return;
        }
        if (args.length === 1 && parseMediaKind(args[0]) !== null && parseMediaKind(args[0]) !== 'all') {
          await this.sendPlain(chatId, 'Add an emoji after the type. Example: <code>/setemoji buy 🔥</code>');
          return;
        }
        let kind: MediaKind = 'buy';
        let emoji = args[0];
        if (args.length >= 2) {
          const mapped = parseMediaKind(args[0]);
          if (mapped !== 'buy' && mapped !== 'liquidity' && mapped !== 'burn') {
            await this.sendPlain(chatId, 'Use <code>/setemoji [buy|liquidity|burn] &lt;emoji&gt;</code>.');
            return;
          }
          kind = mapped;
          emoji = args[1];
          if (args.length > 2) {
            await this.sendPlain(chatId, 'Use one emoji with no spaces.');
            return;
          }
        }
        if (!isValidEmoji(emoji)) {
          await this.sendPlain(chatId, 'Use one emoji with no spaces. Example: <code>/setemoji buy 🔥</code>');
          return;
        }
        setEmojiSetting(this.deps.store, chatId, kind, emoji.trim());
        await this.sendPlain(chatId, `${KIND_LABEL[kind]} emoji set to ${esc(emoji.trim())} for this chat.`);
        return;
      }
      case 'resetimage': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        const target = args[0] ?? 'all';
        const mapped = parseMediaKind(target);
        if (!mapped) {
          await this.sendPlain(chatId, 'Use <code>/resetimage [buy|liquidity|burn|all]</code>.');
          return;
        }
        if (mapped === 'all') {
          for (const kind of MEDIA_KINDS) resetMediaSetting(this.deps.store, chatId, kind);
          await this.sendPlain(chatId, 'All custom images in this chat were reset to the defaults.');
        } else {
          resetMediaSetting(this.deps.store, chatId, mapped);
          await this.sendPlain(chatId, `${KIND_LABEL[mapped]} image was reset to the default.`);
        }
        return;
      }
      case 'preview': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        const raw = (args[0] ?? 'buy').toLowerCase();
        if (raw === 'stats') {
          await this.sendStats(chatId);
          return;
        }
        const mapped = parseMediaKind(raw);
        if (mapped !== 'buy' && mapped !== 'liquidity' && mapped !== 'burn') {
          await this.sendPlain(chatId, 'Use <code>/preview [buy|liquidity|burn|stats]</code>.');
          return;
        }
        await this.sendPreview(chatId, mapped);
        return;
      }
      case 'enable': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        this.deps.store.enableChat(chatId, title);
        this.linkEnvTokenIfEmpty(chatId);
        const tokens = this.deps.store.listChatTokens(chatId);
        const list = tokens.length ? `<b>${tokens.map((token) => `$${esc(token.symbol)}`).join(', ')}</b>` : '';
        await this.sendPlain(
          chatId,
          tokens.length
            ? `Alerts are on in this chat for ${list}.`
            : 'Alerts are on in this chat. Send <code>/addtoken &lt;issuer&gt; [ticker]</code> to add a token to track here.',
        );
        return;
      }
      case 'stop': {
        if (!(await this.requireAdmin(chat, from, chatId))) return;
        if (this.deps.config.telegramChatIds.includes(chatId)) {
          await this.sendPlain(chatId, 'This chat is set by TELEGRAM_CHAT_ID and stays on. Remove it there to stop alerts.');
          return;
        }
        this.deps.store.disableChat(chatId);
        await this.sendPlain(chatId, 'Alerts are off in this chat. Send /enable to turn them on again.');
        return;
      }
      default:
        if (chat.type === 'private') {
          await this.sendPlain(chatId, 'Unknown command. Send /help for the list.');
        }
    }
  }

  /* ---------- /addtoken ---------- */

  private async addToken(chat: any, chatId: string, title: string, args: string[]): Promise<void> {
    const issuer = (args[0] ?? '').trim();
    if (!issuer) {
      await this.sendPlain(
        chatId,
        'Use <code>/addtoken &lt;issuer&gt; [ticker]</code>.\nExample: <code>/addtoken r3hgE8Uu6T45FZgonYGZePWn5vZNaVBahF EMBER</code>',
      );
      return;
    }
    if (!ADDRESS_RE.test(issuer)) {
      await this.sendPlain(chatId, 'That is not a valid XRPL issuer address. It must start with "r".');
      return;
    }

    const selector = args[1] ?? '';
    if (args.length > 2) {
      await this.sendPlain(chatId, 'Use <code>/addtoken &lt;issuer&gt; [ticker]</code>.');
      return;
    }

    let obligations: Record<string, number>;
    try {
      obligations = await this.deps.rpc.gatewayObligations(issuer);
    } catch (error) {
      this.deps.log(`[tokens] gateway_balances failed for ${issuer}: ${(error as Error).message}`);
      await this.sendPlain(chatId, 'Could not read this issuer from the XRP Ledger right now. Try again in a moment.');
      return;
    }

    const currencies = Object.keys(obligations);
    if (!currencies.length) {
      await this.sendPlain(chatId, 'This address has no tokens on XRPL Mainnet.');
      return;
    }

    const describe = (list: string[]) =>
      list
        .slice(0, 8)
        .map((code) => `<b>${esc(currencyLabel(code))}</b>${code.length === 40 ? ` (<code>${esc(code)}</code>)` : ''}`)
        .join(', ');

    let currency: string | undefined;
    if (selector) {
      const wanted = selector.trim().toUpperCase();
      if (/^[0-9A-F]{40}$/.test(wanted) || /^[A-Z0-9]{3}$/.test(wanted)) {
        currency = currencies.find((code) => code === wanted);
      }
      if (!currency && /^[A-Z0-9]{3,20}$/.test(wanted)) {
        const hex = tickerToCurrency(wanted);
        currency = currencies.find((code) => code === hex);
      }
      if (!currency) {
        await this.sendPlain(
          chatId,
          `This issuer has no token "${esc(selector)}". Tokens found: ${describe(currencies)}.`,
        );
        return;
      }
    } else if (currencies.length === 1) {
      currency = currencies[0];
    } else {
      await this.sendPlain(
        chatId,
        `This issuer has several tokens: ${describe(currencies)}.\nSend <code>/addtoken ${esc(issuer)} &lt;ticker&gt;</code> to pick one.`,
      );
      return;
    }

    const symbol =
      selector && /^[A-Z0-9]{3,20}$/.test(selector.toUpperCase()) && tickerToCurrency(selector.toUpperCase()) === currency
        ? selector.toUpperCase()
        : currencyLabel(currency);
    const tokenConfig: TokenConfig = { issuer, currency, symbol, name: symbol };

    const existing = this.deps.store.findToken(issuer, currency);
    const token = this.deps.store.upsertToken(tokenConfig);
    this.deps.store.enableChat(chatId, title);
    this.deps.store.addChatToken(chatId, token.id);

    this.deps.log(`[tokens] chat ${chatId} now tracks $${token.symbol} (${token.issuer}, currency ${token.currency})`);
    const msg = existing
      ? `✅ <b>$${esc(token.symbol)}</b> is already tracked by the bot. It is now on in this chat.`
      : `✅ Now tracking <b>$${esc(token.symbol)}</b> in this chat.\nIssuer: <code>${esc(token.issuer)}</code>`;
    await this.sendPlain(
      chatId,
      `${msg}\n\nSend /buysettings to set links, min buy, emojis, and media. Send /preview buy to see a sample alert.`,
      [[{ text: '⚙️ Buy settings', callback_data: 'bs:refresh' }]],
    );
  }

  /* ---------- Pending inputs (replies to prompts) ---------- */

  private async startMediaUpload(chatId: string, kind: MediaKind): Promise<void> {
    this.pending.set(chatId, {
      mode: 'upload',
      media: kind,
      expiresAt: Date.now() + UPLOAD_TTL_MS,
    });
    await this.sendPlain(
      chatId,
      `Send a photo or GIF for the <b>${KIND_LABEL[kind].toLowerCase()}</b> alert now.\n` +
        'Reply to this message with the photo or GIF. Send /cancel to stop.',
    );
  }

  private promptLink(chatId: string, field: 'tg' | 'x' | 'chart'): void {
    this.pending.set(chatId, { mode: 'input', field, expiresAt: Date.now() + UPLOAD_TTL_MS });
  }

  private async handlePendingInput(chat: any, from: any, chatId: string, text: string): Promise<void> {
    const pending = this.pending.get(chatId);
    if (!pending || pending.mode !== 'input') return;
    if (!(await this.isAdmin(chat, from))) return;
    if (Date.now() > pending.expiresAt) {
      this.pending.delete(chatId);
      await this.sendPlain(chatId, 'That request expired. Open /buysettings and try again.');
      return;
    }

    const store = this.deps.store;
    if (pending.field === 'minbuy') {
      const value = Number(text.replace(/[,_\s]/g, ''));
      if (!Number.isFinite(value) || value < 0) {
        await this.sendPlain(chatId, 'Send a number of XRP, for example <code>1</code> or <code>0.5</code>. Use 0 for all buys.');
        return;
      }
      setMinBuySetting(store, chatId, value);
      this.pending.delete(chatId);
      await this.sendPlain(
        chatId,
        value === 0
          ? 'All buys will get an alert in this chat.'
          : `Buy alerts in this chat now start at <b>${fmtXrp(value)} XRP</b>. Smaller buys still count in 24h volume.`,
      );
      return;
    }

    if (pending.field === 'emoji') {
      const kind = pending.emojiKind ?? 'buy';
      if (!isValidEmoji(text)) {
        await this.sendPlain(chatId, 'Send one emoji with no spaces. Example: 🔥');
        return;
      }
      setEmojiSetting(store, chatId, kind, text.trim());
      this.pending.delete(chatId);
      await this.sendPlain(chatId, `${KIND_LABEL[kind]} emoji set to ${esc(text.trim())} for this chat.`);
      return;
    }

    const label = pending.field === 'tg' ? 'Telegram link' : pending.field === 'x' ? 'X link' : 'Chart link';
    const parsed = parseLinkInput(text, pending.field);
    if ('error' in parsed) {
      await this.sendPlain(chatId, parsed.error);
      return;
    }
    setLinkSetting(store, chatId, pending.field, parsed.url);
    this.pending.delete(chatId);
    await this.sendPlain(
      chatId,
      parsed.url
        ? `${label} set for this chat: ${esc(parsed.url)}`
        : `${label} removed for this chat.`,
    );
  }

  /* ---------- Image uploads ---------- */

  private extractUpload(message: any): { type: MediaType; fileId: string } | null {
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const largest = message.photo[message.photo.length - 1];
      if (largest?.file_id) return { type: 'photo', fileId: String(largest.file_id) };
    }
    if (message.animation?.file_id) return { type: 'animation', fileId: String(message.animation.file_id) };
    if (message.document?.file_id && /^image\/gif$/i.test(String(message.document.mime_type ?? ''))) {
      return { type: 'document', fileId: String(message.document.file_id) };
    }
    return null;
  }

  private async handleUpload(
    chat: any,
    from: any,
    chatId: string,
    upload: { type: MediaType; fileId: string },
  ): Promise<void> {
    const pending = this.pending.get(chatId);
    if (!pending || pending.mode !== 'upload') return;
    if (Date.now() > pending.expiresAt) {
      this.pending.delete(chatId);
      await this.sendPlain(chatId, 'That image request expired. Open /buysettings or send the /set…image command again.');
      return;
    }
    if (!(await this.isAdmin(chat, from))) return;
    setMediaSetting(this.deps.store, chatId, pending.media, { type: upload.type, fileId: upload.fileId });
    const kind = pending.media;
    this.pending.delete(chatId);
    await this.sendPlain(chatId, `${KIND_LABEL[kind]} image saved for this chat. Here is a preview:`);
    await this.sendPreview(chatId, kind);
  }

  /* ---------- Settings menu ---------- */

  private async sendSettings(chatId: string): Promise<void> {
    const tokens = this.deps.store.listChatTokens(chatId);
    const token = tokens[0] ?? null;
    const settings = loadRuntimeSettings(this.deps.store, this.deps.config, chatId, token);
    const text = buildSettingsMessage(this.deps.config, tokens, settings, this.botUsername);
    await this.sendPlain(chatId, text, buildSettingsKeyboard());
  }

  /* ---------- Stats, holders, previews ---------- */

  private async metricsOrFallback(token: TokenRow, force: boolean): Promise<TokenMetrics> {
    try {
      return await this.deps.metrics.get(token, { force, allowStale: true });
    } catch {
      return fallbackMetrics(this.deps.store, token);
    }
  }

  private async sendStats(chatId: string, selector?: string): Promise<void> {
    const token = this.chatTokenFor(chatId, selector);
    if (!token) {
      await this.sendPlain(
        chatId,
        selector
          ? `Token "${esc(selector)}" is not tracked in this chat. Send /buysettings to see this chat's tokens.`
          : 'No token in this chat yet. Send <code>/addtoken &lt;issuer&gt; [ticker]</code> first.',
      );
      return;
    }
    try {
      const metrics = await this.deps.metrics.get(token, { force: true, allowStale: true });
      const view = buildStatsView(metrics, this.viewFor(chatId, token).view);
      await this.deps.telegram.sendMessageHtml(chatId, view.text, view.keyboard);
    } catch (error) {
      this.deps.log(`[bot] stats failed: ${(error as Error).message}`);
      await this.sendPlain(chatId, 'Could not read token data from the XRP Ledger right now. Try again in a moment.');
    }
  }

  private async sendHolders(chatId: string, selector?: string): Promise<void> {
    const token = this.chatTokenFor(chatId, selector);
    if (!token) {
      await this.sendPlain(
        chatId,
        selector
          ? `Token "${esc(selector)}" is not tracked in this chat. Send /buysettings to see this chat's tokens.`
          : 'No token in this chat yet. Send <code>/addtoken &lt;issuer&gt; [ticker]</code> first.',
      );
      return;
    }
    try {
      const metrics = await this.deps.metrics.get(token, { force: true, allowStale: true });
      const view = buildHoldersView(metrics, this.viewFor(chatId, token).view);
      await this.deps.telegram.sendMessageHtml(chatId, view.text, view.keyboard);
    } catch (error) {
      this.deps.log(`[bot] holders failed: ${(error as Error).message}`);
      await this.sendPlain(chatId, 'Could not read holder data from the XRP Ledger right now. Try again in a moment.');
    }
  }

  private async sendPreview(chatId: string, kind: MediaKind): Promise<void> {
    const token = this.primaryToken(chatId);
    if (!token) {
      await this.sendPlain(chatId, 'No token in this chat yet. Send <code>/addtoken &lt;issuer&gt; [ticker]</code> first.');
      return;
    }
    const snapshot = await this.metricsOrFallback(token, true);
    const settings = loadRuntimeSettings(this.deps.store, this.deps.config, chatId, token);
    const viewCfg = toViewConfig(this.deps.config, token, settings);
    const sample = sampleEvent(kind, snapshot, viewCfg);
    const view = buildAlertView(sample, snapshot, viewCfg, settings, { preview: true });
    try {
      await sendView(this.deps.telegram, chatId, view);
    } catch (error) {
      this.deps.log(`[bot] preview failed: ${(error as Error).message}`);
      await this.sendPlain(chatId, 'Could not send the preview. Check the image and try again.');
    }
  }

  /* ---------- Inline buttons ---------- */

  private async handleCallback(query: any): Promise<void> {
    const { telegram, config, metrics, log } = this.deps;
    const callbackId = String(query.id ?? '');
    const data = String(query.data ?? '');
    const chat = query.message?.chat ?? { type: 'private', id: query.from?.id };
    const chatId = String(chat?.id ?? query.from?.id ?? '');
    const messageId = Number(query.message?.message_id ?? 0);
    if (!callbackId || !chatId) return;

    if (data === 'stats') {
      void telegram.answerCallbackQuery(callbackId).catch(() => undefined);
      await this.sendStats(chatId);
      return;
    }

    if (data === 'stats:refresh') {
      const token = this.primaryToken(chatId);
      if (!token) {
        void telegram
          .answerCallbackQuery(callbackId, 'No token in this chat yet. Send /addtoken first.', true)
          .catch(() => undefined);
        return;
      }
      try {
        const snapshot = await metrics.get(token, { force: true, allowStale: true });
        const view = buildStatsView(snapshot, this.viewFor(chatId, token).view);
        void telegram.answerCallbackQuery(callbackId, 'Stats updated.').catch(() => undefined);
        try {
          await telegram.editMessageHtml(chatId, messageId, view.text, view.keyboard);
        } catch {
          await telegram.sendMessageHtml(chatId, view.text, view.keyboard);
        }
      } catch (error) {
        log(`[bot] refresh failed: ${(error as Error).message}`);
        void telegram
          .answerCallbackQuery(callbackId, 'Could not refresh stats. Try again in a moment.', true)
          .catch(() => undefined);
      }
      return;
    }

    if (data.startsWith('bs:')) {
      await this.handleSettingsCallback(query, chat, chatId, callbackId, data.slice(3));
      return;
    }

    void telegram.answerCallbackQuery(callbackId).catch(() => undefined);
  }

  private async handleSettingsCallback(
    query: any,
    chat: any,
    chatId: string,
    callbackId: string,
    action: string,
  ): Promise<void> {
    const { telegram } = this.deps;
    const answer = (text?: string, alert = false) =>
      telegram.answerCallbackQuery(callbackId, text, alert).catch(() => undefined);

    const admin = await this.isAdmin(chat, query.from);
    const viewOnly = action === 'refresh';
    if (!admin && !viewOnly) {
      await answer('Only a group admin can change these settings.', true);
      return;
    }

    if (action === 'refresh') {
      await answer();
      await this.sendSettings(chatId);
      return;
    }

    if (action === 'addtoken') {
      await answer();
      await this.sendPlain(
        chatId,
        'Send <code>/addtoken &lt;issuer&gt; [ticker]</code> to track a token in this chat.\n' +
          'Example: <code>/addtoken r3hgE8Uu6T45FZgonYGZePWn5vZNaVBahF EMBER</code>\n\n' +
          'If you leave out the ticker, the bot uses the issuer\'s only token, or lists the tokens it finds.',
      );
      return;
    }

    if (action === 'preview') {
      await answer();
      await this.sendPreview(chatId, 'buy');
      return;
    }

    if (action === 'minbuy') {
      await answer();
      this.pending.set(chatId, { mode: 'input', field: 'minbuy', expiresAt: Date.now() + UPLOAD_TTL_MS });
      await this.sendPlain(
        chatId,
        'Send the smallest buy size in XRP that should get an alert in this chat.\n' +
          'Example: <code>1</code> or <code>0.5</code>. Send <code>0</code> to alert on all buys.\nReply to this message.',
      );
      return;
    }

    if (action === 'tg' || action === 'x' || action === 'chart') {
      await answer();
      this.promptLink(chatId, action);
      const prompt =
        action === 'tg'
          ? 'Send the Telegram link for this chat\'s alerts.\nExample: <code>https://t.me/yourchannel</code> or <code>@yourchannel</code>.\nSend <code>off</code> to remove it.\nReply to this message.'
          : action === 'x'
            ? 'Send the X (Twitter) link for this chat\'s alerts.\nExample: <code>https://x.com/yourproject</code> or <code>@yourproject</code>.\nSend <code>off</code> to remove it.\nReply to this message.'
            : 'Send the Chart / token page link for this chat\'s alerts.\nExample: <code>https://launchpad.example/token</code>.\nSend <code>off</code> to use the XRPL Explorer link.\nReply to this message.';
      await this.sendPlain(chatId, prompt);
      return;
    }

    if (action === 'emoji') {
      await answer();
      await this.sendPlain(chatId, 'Which alert emoji do you want to change?', buildSubmenuKeyboard('emoji'));
      return;
    }

    if (action === 'media') {
      await answer();
      await this.sendPlain(chatId, 'Which alert image or GIF do you want to change?', buildSubmenuKeyboard('media'));
      return;
    }

    if (action.startsWith('emoji:')) {
      const kind = parseMediaKind(action.slice(6));
      if (kind !== 'buy' && kind !== 'liquidity' && kind !== 'burn') {
        await answer();
        return;
      }
      await answer();
      this.pending.set(chatId, {
        mode: 'input',
        field: 'emoji',
        emojiKind: kind,
        expiresAt: Date.now() + UPLOAD_TTL_MS,
      });
      await this.sendPlain(chatId, `Send one emoji for the <b>${KIND_LABEL[kind].toLowerCase()}</b> alert.\nReply to this message with the emoji.`);
      return;
    }

    if (action.startsWith('media:')) {
      const kind = parseMediaKind(action.slice(6));
      if (kind !== 'buy' && kind !== 'liquidity' && kind !== 'burn') {
        await answer();
        return;
      }
      await answer();
      await this.startMediaUpload(chatId, kind);
      return;
    }

    await answer();
  }
}
