/**
 * POST /api/telegram/webhook — receives Telegram bot updates.
 *
 * The webhook is registered by the owner once (see docs/STORAGE_PLATFORM.md)
 * and, when registered with a secret_token, Telegram sends it back on every
 * update — an unverified caller is rejected.
 *
 * This handler is the ONLY unauthenticated write path, and it writes solely
 * what the linking code authorizes: /start <CODE> redeems that code and
 * connects the chat to the Cloudex account that requested it. A /start
 * without a code gets instructions. No user data crosses between accounts:
 * the vault is the user's private chat with the bot.
 */
import { db } from "../_lib/firebase";
import { isValidLinkCode } from "../_lib/linkCode";
import { sendMessage, webhookSecret } from "../_lib/telegram";
import { HttpError, json, route, type FnRequest, type FnResponse } from "../_lib/types";

interface TgUpdate {
  message?: {
    chat: { id: number };
    from?: { id: number; username?: string; first_name?: string };
    text?: string;
  };
}

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
  const secret = webhookSecret();
  if (secret) {
    const provided = (req.headers["x-telegram-bot-api-secret-token"] as string | undefined) ?? (req.query?.secret as string | undefined);
    if (provided !== secret) throw new HttpError(401, "Invalid webhook secret.");
  }

  const update = (typeof req.body === "object" && req.body ? req.body : {}) as TgUpdate;
  const message = update.message;
  if (!message?.from || typeof message.text !== "string") {
    json(res, 200, { ok: true });
    return;
  }
  const chatId = message.chat.id;
  const from = message.from;

  const text = message.text.trim();
  if (text.startsWith("/start")) {
    const payload = text.slice("/start".length).trim();
    if (!isValidLinkCode(payload)) {
      await sendMessage(
        chatId,
        "👋 This is the <b>Cloudex Telegram Vault</b> bot.\n\n" +
          "It stores files you upload from Cloudex and delivers them back on demand — " +
          "privately, in this chat only.\n\n" +
          "To connect it to your Cloudex account: open <b>Cloudex → Settings → Storage Manager → " +
          "Telegram</b>, press <i>Connect Telegram</i>, and open the link it shows. The connection " +
          "code is included in that link.",
      );
      json(res, 200, { ok: true });
      return;
    }

    // Redeem the code: pending, not expired, not already redeemed.
    const ref = db().collection("telegramLinks").doc(payload);
    const link = await ref.get();
    const data = link.data();
    if (!link.exists || data?.status !== "pending" || !data.uid || typeof data.expiresAtMs !== "number") {
      await sendMessage(chatId, "❌ That connection code is not valid. Generate a new one in Cloudex (Settings → Storage Manager → Telegram).");
      json(res, 200, { ok: true });
      return;
    }
    if (Date.now() >= data.expiresAtMs) {
      await sendMessage(chatId, "❌ That connection code expired (they last 10 minutes). Generate a new one in Cloudex.");
      json(res, 200, { ok: true });
      return;
    }

    // Identity comes from Telegram's verified sender id, never a username.
    await ref.update({ status: "redeemed", telegramUserId: from.id, redeemedAtMs: Date.now() });
    await db()
      .collection("users")
      .doc(data.uid)
      .collection("connections")
      .doc("telegram")
      .set(
        {
          connected: true,
          telegramUserId: from.id,
          chatId,
          username: from.username ?? null,
          firstName: from.first_name ?? null,
          linkedAtMs: Date.now(),
        },
        { merge: true },
      );
    await sendMessage(chatId, `✅ Connected to your Cloudex account!\n\nFiles you upload from Cloudex appear here, and you can browse, download and delete them from the Cloudex File Manager at any time.`);
    json(res, 200, { ok: true });
    return;
  }

  await sendMessage(
    chatId,
    "This chat is your Cloudex storage vault. Manage files from Cloudex (Settings → Storage Manager). " +
      "Messages sent here are not automatically stored.",
  );
  json(res, 200, { ok: true });
});
