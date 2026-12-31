/**
 * GET /api/health — which integrations are configured on this deployment.
 *
 * Returns booleans only — never values, never secrets. The Storage Manager
 * uses this to state honestly what is available before the user tries it.
 */
import { adminConfigured } from "./_lib/firebase";
import { telegramConfigured } from "./_lib/telegram";
import { gdriveConfigured } from "./gdrive/auth";
import { json, route, type FnRequest, type FnResponse } from "./_lib/types";

export default route(async (_req: FnRequest, res: FnResponse): Promise<void> => {
  json(res, 200, {
    ok: true,
    firebaseAdmin: adminConfigured(),
    telegram: telegramConfigured() && adminConfigured(),
    gdrive: gdriveConfigured() && adminConfigured(),
  });
});
