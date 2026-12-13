import { sanitizeErrorMessage, splitTelegramMessage } from "../lib/text";

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
  style?: "primary" | "success" | "danger";
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramMessageEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  reply_to_message?: TelegramMessage;
  entities?: TelegramMessageEntity[];
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  inline_message_id?: string;
  chat_instance?: string;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramMessageOptions {
  parseMode?: "HTML";
  replyMarkup?: InlineKeyboardMarkup;
  disableWebPagePreview?: boolean;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
}

const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

/**
 * Minimal Telegram Bot API client with automatic 4096-char HTML splitting,
 * graceful `"message is not modified"` handling, and zero token logging.
 */
export class TelegramClient {
  private readonly botToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(botToken: string, fetchImpl?: typeof fetch) {
    this.botToken = botToken;
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private scrubError(raw: string): string {
    return sanitizeErrorMessage(raw, [this.botToken]);
  }

  private async postMethod<T>(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; data: TelegramApiResponse<T> | null }> {
    const endpoint = `https://api.telegram.org/bot${this.botToken}/${method}`;
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new Error(`Telegram API ${method} network error: ${this.scrubError(rawMsg)}`);
    }

    let data: TelegramApiResponse<T> | null = null;
    try {
      data = (await response.json()) as TelegramApiResponse<T>;
    } catch {
      data = null;
    }

    return {
      ok: response.ok && Boolean(data?.ok),
      status: response.status,
      data,
    };
  }

  async sendMessage(
    chatId: string | number,
    text: string,
    opts?: TelegramMessageOptions,
  ): Promise<number[]> {
    const chunks = splitTelegramMessage(text, MAX_TELEGRAM_MESSAGE_LENGTH);
    if (chunks.length === 0) {
      return [];
    }

    const messageIds: number[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const payload: Record<string, unknown> = {
        chat_id: chatId,
        text: chunks[i]!,
      };
      if (opts?.parseMode) {
        payload.parse_mode = opts.parseMode;
      }
      if (opts?.disableWebPagePreview !== undefined) {
        payload.disable_web_page_preview = opts.disableWebPagePreview;
      }
      if (i === chunks.length - 1 && opts?.replyMarkup) {
        payload.reply_markup = opts.replyMarkup;
      }

      const res = await this.postMethod<{ message_id: number }>("sendMessage", payload);
      if (!res.ok) {
        const desc = this.scrubError(res.data?.description ?? `HTTP ${res.status}`);
        throw new Error(`Telegram API sendMessage failed (${res.status}): ${desc}`);
      }
      if (typeof res.data?.result?.message_id === "number") {
        messageIds.push(res.data.result.message_id);
      }
    }

    return messageIds;
  }

  async editMessageText(
    chatId: string | number,
    messageId: number,
    text: string,
    opts?: TelegramMessageOptions,
  ): Promise<void> {
    if (text.length > MAX_TELEGRAM_MESSAGE_LENGTH) {
      await this.sendMessage(chatId, text, opts);
      return;
    }

    const payload: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
    };
    if (opts?.parseMode) {
      payload.parse_mode = opts.parseMode;
    }
    if (opts?.disableWebPagePreview !== undefined) {
      payload.disable_web_page_preview = opts.disableWebPagePreview;
    }
    if (opts?.replyMarkup) {
      payload.reply_markup = opts.replyMarkup;
    }

    const res = await this.postMethod<unknown>("editMessageText", payload);
    if (!res.ok) {
      const desc = this.scrubError(res.data?.description ?? `HTTP ${res.status}`);
      const isNotModified =
        (res.status === 400 || res.data?.error_code === 400) &&
        /message is not modified/i.test(desc);
      if (isNotModified) {
        return;
      }
      throw new Error(`Telegram API editMessageText failed (${res.status}): ${desc}`);
    }
  }

  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string,
    showAlert?: boolean,
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      callback_query_id: callbackQueryId,
    };
    if (text !== undefined) {
      payload.text = text;
    }
    if (showAlert !== undefined) {
      payload.show_alert = showAlert;
    }

    const res = await this.postMethod<boolean>("answerCallbackQuery", payload);
    if (!res.ok) {
      const desc = this.scrubError(res.data?.description ?? `HTTP ${res.status}`);
      throw new Error(`Telegram API answerCallbackQuery failed (${res.status}): ${desc}`);
    }
  }
}
