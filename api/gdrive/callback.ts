/**
 * GET /api/gdrive/callback — the OAuth 2.0 redirect target.
 *
 * Exchanges the authorization code for tokens (server-side only), stores
 * them in the account's private subtree, ensures the "Cloudex" root folder
 * exists, and sends the user back to the desktop.
 */
import { db } from "../_lib/firebase";
import {
  ensureRootFolder,
  exchangeCode,
  gdriveConfigured,
  saveTokens,
} from "../_lib/gdrive";
import { HttpError, route, type FnRequest, type FnResponse } from "../_lib/types";

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  if (req.method !== "GET") throw new HttpError(405, "Method not allowed.");
  if (!gdriveConfigured()) {
    throw new HttpError(503, "Google Drive is not configured on this deployment.", true);
  }
  const query = req.query ?? {};
  const code = typeof query.code === "string" ? query.code : null;
  const state = typeof query.state === "string" ? query.state : null;
  const error = typeof query.error === "string" ? query.error : null;

  const proto = String(req.headers["x-forwarded-proto"] ?? "https");
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
  const origin = `${proto}://${host}`;
  const redirect = (path: string): void => {
    res.statusCode = 302;
    res.setHeader("Location", `${origin}${path}`);
    res.end();
  };

  if (error || !code || !state) {
    redirect("/os?gdrive=error");
    return;
  }

  const stateRef = db().collection("gdriveStates").doc(state);
  const stateDoc = await stateRef.get();
  const stateData = stateDoc.data();
  if (!stateDoc.exists || !stateData?.uid || Date.now() >= (stateData.expiresAtMs ?? 0)) {
    redirect("/os?gdrive=expired");
    return;
  }
  await stateRef.delete(); // single-use

  const tokens = await exchangeCode(code, `${origin}/api/gdrive/callback`);
  await saveTokens(stateData.uid, tokens);
  await ensureRootFolder(stateData.uid, tokens.accessToken);

  await db()
    .collection("users")
    .doc(stateData.uid)
    .collection("connections")
    .doc("gdrive")
    .set(
      {
        connected: true,
        scope: tokens.scope ?? null,
        linkedAtMs: Date.now(),
      },
      { merge: true },
    );
  redirect("/os?gdrive=connected");
});
