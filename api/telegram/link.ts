/**
 * POST /api/telegram/link — issue a one-time linking code for the signed-in
 *                           Cloudex account (the code expires in 10 minutes
 *                           and is single-use).
 * GET  /api/telegram/link  — current connection status for the account.
 */
import { db, requireUid } from "../_lib/firebase";
import { botUsername, telegramConfigured } from "../_lib/telegram";
import { generateLinkCode, LINK_TTL_MS } from "../_lib/linkCode";
import { HttpError, json, route, type FnRequest, type FnResponse } from "../_lib/types";

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  const uid = await requireUid(req);
  const database = db();

  if (req.method === "POST") {
    if (!telegramConfigured()) {
      throw new HttpError(503, "Telegram is not configured on this deployment (missing TELEGRAM_BOT_TOKEN).", true);
    }
    // One active pending link at a time per account.
    const pending = await database
      .collection("telegramLinks")
      .where("uid", "==", uid)
      .where("status", "==", "pending")
      .where("expiresAtMs", ">", Date.now())
      .limit(1)
      .get();
    if (!pending.empty) {
      const doc = pending.docs[0];
      const data = doc.data();
      if (!data.expiresAtMs) throw new Error("missing expiry");
      json(res, 200, {
        code: doc.id,
        expiresAtMs: data.expiresAtMs,
        botUrl: `https://t.me/${await botUsername()}?start=${doc.id}`,
      });
      return;
    }
    const code = generateLinkCode();
    const expiresAtMs = Date.now() + LINK_TTL_MS;
    await database.collection("telegramLinks").doc(code).set({
      uid,
      status: "pending",
      createdAtMs: Date.now(),
      expiresAtMs,
      redeemedAtMs: null,
      telegramUserId: null,
    });
    json(res, 200, { code, expiresAtMs, botUrl: `https://t.me/${await botUsername()}?start=${code}` });
    return;
  }

  if (req.method === "GET") {
    const connection = await database.collection("users").doc(uid).collection("connections").doc("telegram").get();
    const data = connection.data();
    if (data?.connected && typeof data.telegramUserId === "number") {
      json(res, 200, { status: "connected", telegramUserId: data.telegramUserId, username: data.username ?? null });
      return;
    }
    const pending = await database
      .collection("telegramLinks")
      .where("uid", "==", uid)
      .where("status", "==", "pending")
      .where("expiresAtMs", ">", Date.now())
      .limit(1)
      .get();
    if (!pending.empty) {
      json(res, 200, { status: "pending" });
      return;
    }
    json(res, 200, { status: "none" });
    return;
  }

  throw new HttpError(405, "Method not allowed.");
});
