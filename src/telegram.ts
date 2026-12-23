import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { MediaSetting } from './types.js';
import { stripHtml } from './format.js';

export type InlineButton = { text: string; url?: string; callback_data?: string };
export type InlineKeyboard = InlineButton[][];

export class TelegramError extends Error {
  code: number;
  description: string;

  constructor(code: number, description: string) {
    super(`Telegram error ${code}: ${description}`);
    this.name = 'TelegramError';
    this.code = code;
    this.description = description;
  }
}

type FetchLike = typeof fetch;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fitCaption(text: string, limit = 1024): string {
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf('\n', limit - 2);
  return `${text.slice(0, cut > 0 ? cut : limit - 1).trimEnd()}…`;
}

export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly apiBase: string = 'https://api.telegram.org',
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async call<T = any>(
    method: string,
    payload: Record<string, unknown> = {},
    options: { attempts?: number; timeoutMs?: number } = {},
  ): Promise<T> {
    const attempts = options.attempts ?? 3;
    const timeoutMs = options.timeoutMs ?? 20_000;
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = new TelegramError(0, `request failed: ${(error as Error).message}`);
        if (attempt < attempts) await sleep(700 * attempt);
        continue;
      }

      const json = (await response.json().catch(() => null)) as any;
      if (response.ok && json?.ok) return json.result as T;

      const code = Number(json?.error_code ?? response.status);
      const description = String(json?.description ?? `HTTP ${response.status}`);
      lastError = new TelegramError(code, description);

      if (code === 429 && attempt < attempts) {
        const wait = Math.min(30, Math.max(1, Number(json?.parameters?.retry_after ?? 3)));
        await sleep(wait * 1000);
        continue;
      }
      if (code >= 500 && attempt < attempts) {
        await sleep(800 * attempt);
        continue;
      }
      throw lastError;
    }
    throw lastError instanceof Error ? lastError : new TelegramError(0, 'Telegram request failed.');
  }

  getMe(): Promise<{ id: number; username?: string; first_name?: string }> {
    return this.call('getMe', {}, { attempts: 2 });
  }

  setMyCommands(commands: Array<{ command: string; description: string }>): Promise<boolean> {
    return this.call('setMyCommands', { commands }, { attempts: 2 });
  }

  setMyDescription(description: string): Promise<boolean> {
    return this.call('setMyDescription', { description }, { attempts: 2 });
  }

  setMyShortDescription(shortDescription: string): Promise<boolean> {
    return this.call('setMyShortDescription', { short_description: shortDescription }, { attempts: 2 });
  }

  /** Upload a JPEG file as the bot profile photo. The file must be sent as multipart. */
  async setMyProfilePhoto(filePath: string): Promise<boolean> {
    const bytes = await readFile(filePath);
    const form = new FormData();
    form.append('photo', JSON.stringify({ type: 'static', photo: 'attach://profile_photo' }));
    form.append('profile_photo', new Blob([bytes], { type: 'image/jpeg' }), basename(filePath));
    const response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/setMyProfilePhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await response.json().catch(() => null)) as any;
    if (!response.ok || !json?.ok) {
      const code = Number(json?.error_code ?? response.status);
      throw new TelegramError(code, String(json?.description ?? `HTTP ${response.status}`));
    }
    return true;
  }

  getUpdates(offset: number, timeoutSec: number): Promise<any[]> {
    return this.call(
      'getUpdates',
      {
        offset,
        timeout: timeoutSec,
        allowed_updates: ['message', 'callback_query'],
      },
      { attempts: 1, timeoutMs: (timeoutSec + 15) * 1000 },
    );
  }

  getChatMember(chatId: string, userId: string): Promise<{ status?: string }> {
    return this.call('getChatMember', { chat_id: chatId, user_id: userId }, { attempts: 2 });
  }

  answerCallbackQuery(callbackId: string, text?: string, showAlert = false): Promise<boolean> {
    const payload: Record<string, unknown> = { callback_query_id: callbackId };
    if (text) {
      payload.text = text.slice(0, 200);
      payload.show_alert = showAlert;
    }
    return this.call('answerCallbackQuery', payload, { attempts: 1 });
  }

  async sendMessageHtml(
    chatId: string,
    text: string,
    keyboard?: InlineKeyboard,
    extra: Record<string, unknown> = {},
  ): Promise<any> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: text.slice(0, 4096),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    };
    if (keyboard?.length) payload.reply_markup = { inline_keyboard: keyboard };
    try {
      return await this.call('sendMessage', payload);
    } catch (error) {
      if (error instanceof TelegramError && /parse|entity/i.test(error.description)) {
        const plain: Record<string, unknown> = {
          ...payload,
          parse_mode: undefined,
          text: stripHtml(text).slice(0, 4096),
        };
        delete plain.parse_mode;
        return this.call('sendMessage', plain);
      }
      throw error;
    }
  }

  async editMessageHtml(
    chatId: string,
    messageId: number,
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<any> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text: text.slice(0, 4096),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    };
    if (keyboard?.length) payload.reply_markup = { inline_keyboard: keyboard };
    try {
      return await this.call('editMessageText', payload);
    } catch (error) {
      if (error instanceof TelegramError && /message is not modified/i.test(error.description)) return true;
      if (error instanceof TelegramError && /parse|entity/i.test(error.description)) {
        const plain: Record<string, unknown> = {
          ...payload,
          parse_mode: undefined,
          text: stripHtml(text).slice(0, 4096),
        };
        delete plain.parse_mode;
        return this.call('editMessageText', plain);
      }
      throw error;
    }
  }

  async sendMediaHtml(
    chatId: string,
    media: MediaSetting,
    caption: string,
    keyboard?: InlineKeyboard,
  ): Promise<any> {
    const file = media.fileId ?? media.url;
    if (!file) throw new TelegramError(400, 'Media has no file or URL.');
    // photo -> sendPhoto, animation -> sendAnimation, document -> sendDocument.
    // A GIF sent "as a file" has a document file_id and must go back as a document.
    const method = media.type === 'animation' ? 'sendAnimation' : media.type === 'document' ? 'sendDocument' : 'sendPhoto';
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      [media.type]: file,
      caption: fitCaption(caption, 1024),
      parse_mode: 'HTML',
    };
    if (keyboard?.length) payload.reply_markup = { inline_keyboard: keyboard };
    try {
      return await this.call(method, payload);
    } catch (error) {
      if (error instanceof TelegramError && /parse|entity/i.test(error.description)) {
        const plain: Record<string, unknown> = {
          ...payload,
          parse_mode: undefined,
          caption: fitCaption(stripHtml(caption), 1024),
        };
        delete plain.parse_mode;
        return this.call(method, plain);
      }
      throw error;
    }
  }
}
