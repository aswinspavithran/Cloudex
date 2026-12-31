/**
 * Telegram Bot API helpers.
 *
 * Limits honoured (Bot API, documented — no bypassing):
 *   - sendDocument: max 50 MB upload from the bot.
 *   - getFile download: max 20 MB.
 *   - Vercel serverless request bodies cap uploads at ~4.5 MB — enforced
 *     in the handler and reported to the user honestly.
 */
import { HttpError } from "./types";

function token(): string {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  if (!t) {
    throw new HttpError(503, "Telegram is not configured on this deployment (missing TELEGRAM_BOT_TOKEN).", true);
  }
  return t;
}

export function telegramConfigured(): boolean {
  return !!process.env.TELEGRAM_BOT_TOKEN;
}

export function webhookSecret(): string | null {
  return process.env.TELEGRAM_WEBHOOK_SECRET ?? null;
}

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

async function call<T>(method: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await res.json()) as TgResponse<T>;
  if (!data.ok) {
    throw new HttpError(502, `Telegram API error in ${method}: ${data.description ?? "unknown error"}`);
  }
  return data.result as T;
}

export interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TgDocument {
  file_id: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number };
  from?: TgUser;
  text?: string;
  document?: TgDocument;
}

let cachedBotUsername: string | null = null;

export async function botUsername(): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;
  const me = await call<TgUser>("getMe");
  if (!me.username) throw new HttpError(502, "Telegram returned a bot without a username.");
  cachedBotUsername = me.username;
  return cachedBotUsername;
}

/** Send a document to the user's private chat with the bot. */
export async function sendDocument(
  chatId: number,
  fileName: string,
  bytes: Buffer,
  mimeType: string,
  caption?: string,
): Promise<{ messageId: number; fileId: string; sizeBytes: number }> {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("document", new Blob([new Uint8Array(bytes)], { type: mimeType || "application/octet-stream" }), fileName);
  const res = await fetch(`https://api.telegram.org/bot${token()}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = (await res.json()) as TgResponse<{ message_id: number; document: TgDocument }>;
  if (!data.ok || !data.result?.document) {
    throw new HttpError(502, `Telegram upload failed: ${data.description ?? "unknown error"}`);
  }
  return {
    messageId: data.result.message_id,
    fileId: data.result.document.file_id,
    sizeBytes: data.result.document.file_size ?? bytes.byteLength,
  };
}

/** Signed download URL for a file_id (20 MB Bot API limit applies). */
export async function getDownloadUrl(fileId: string): Promise<string> {
  const result = await call<{ file_path?: string }>("getFile", { file_id: fileId });
  if (!result.file_path) {
    throw new HttpError(502, "Telegram did not return a file path (the 20 MB bot download limit may apply).");
  }
  return `https://api.telegram.org/file/bot${token()}/${result.file_path}`;
}

export async function sendMessage(chatId: number, text: string): Promise<void> {
  await call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
}

/** Best-effort message delete (bots may delete own messages, ≤ 48 h old). */
export async function deleteMessage(chatId: number, messageId: number): Promise<boolean> {
  try {
    await call("deleteMessage", { chat_id: chatId, message_id: messageId });
    return true;
  } catch {
    return false;
  }
}
