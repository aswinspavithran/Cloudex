/**
 * POST /api/gdrive/disconnect — revoke the stored Google tokens and clear
 * the connection metadata. The browser never sees a token at any point.
 */
import { db, requireUid } from "../_lib/firebase";
import { revokeTokens } from "../_lib/gdrive";
import { json, route, type FnRequest, type FnResponse } from "../_lib/types";

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  const uid = await requireUid(req);
  await revokeTokens(uid);
  await db()
    .collection("users")
    .doc(uid)
    .collection("connections")
    .doc("gdrive")
    .set({ connected: false, unlinkedAtMs: Date.now() }, { merge: true });
  json(res, 200, { disconnected: true });
});
