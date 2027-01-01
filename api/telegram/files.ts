/**
 * /api/telegram/files — the Telegram Vault file operations.
 *
 * All routes verify the caller's Firebase ID token and scope every read and
 * write to that user's own Firestore subtree — one account can never see,
 * download or delete another account's vault files.
 *
 * GET    ?path=             list a vault folder (metadata from Firestore)
 * GET    ?download=<id>     stream a file back from Telegram (20 MB Bot API limit)
 * POST   multipart          upload (path + file) — sent to the user's private
 *                           chat with the bot; ~4.5 MB serverless body limit
 * POST   { folder: path }   create a logical folder (metadata only)
 * PATCH  { id, name|path }  rename/move in Cloudex metadata (Telegram itself
 *                           cannot rename messages — stated in capabilities)
 * DELETE ?id=               delete metadata + best-effort delete the Telegram
 *                           message (bots can only delete messages < 48 h old)
 */
import type { DocumentData, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { db, requireUid } from "../_lib/firebase";
import { deleteMessage, getDownloadUrl, sendDocument } from "../_lib/telegram";
import {
  HttpError,
  formatMb,
  json,
  readRawBody,
  route,
  type FnRequest,
  type FnResponse,
} from "../_lib/types";

/** Vercel serverless request-body ceiling (all plans) — honest cap. */
const MAX_UPLOAD_BYTES = 4.5 * 1024 * 1024;

interface VaultDoc {
  path: string;
  name: string;
  kind: "file" | "dir";
  sizeBytes: number;
  mimeType?: string;
  telegramFileId: string;
  chatId: number;
  messageId: number;
  uploadedAtMs: number;
  updatedAtMs: number;
}

function vaultDocPath(uid: string): string {
  return `users/${uid}/vault`;
}

function toMeta(uid: string, id: string, doc: VaultDoc): unknown {
  return {
    provider: "telegram",
    path: doc.path ? `${doc.path}/${doc.name}` : doc.name,
    name: doc.name,
    kind: doc.kind,
    sizeBytes: doc.sizeBytes,
    modifiedMs: doc.updatedAtMs ?? doc.uploadedAtMs,
    id,
    virtual: doc.kind === "dir",
  };
}

function safePath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const segments = raw.split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || /[\u0000-\u001f\\:*?"<>|]/.test(seg)) {
      throw new HttpError(400, `Invalid folder path segment "${seg}".`);
    }
  }
  return segments.join("/");
}

async function getConnection(uid: string): Promise<{ chatId: number }> {
  const snap = await db().collection("users").doc(uid).collection("connections").doc("telegram").get();
  const data = snap.data();
  if (!data?.connected || typeof data.chatId !== "number") {
    throw new HttpError(409, "Telegram is not connected to your account yet.");
  }
  return { chatId: data.chatId };
}

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  const uid = await requireUid(req);
  const method = req.method ?? "GET";
  const query = req.query ?? {};
  const collection = db().collection(vaultDocPath(uid));

  if (method === "GET") {
    const downloadId = typeof query.download === "string" ? query.download : undefined;
    if (downloadId) {
      const doc = await collection.doc(downloadId).get();
      const data = doc.data() as VaultDoc | undefined;
      if (!doc.exists || !data || data.kind !== "file") {
        throw new HttpError(404, "File not found in your vault.");
      }
      // Ownership is structural: the doc lives under this verified uid.
      const url = await getDownloadUrl(data.telegramFileId);
      const response = await fetch(url);
      if (!response.ok || !response.body) {
        throw new HttpError(502, `Telegram download failed (${response.status}). The 20 MB bot download limit may apply.`);
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", data.mimeType || "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(data.name)}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      const reader = response.body.getReader();
      const pump = async (): Promise<void> => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        res.end();
      };
      await pump();
      return;
    }

    const path = safePath(query.path);
    const snap = await collection.where("path", "==", path).get();
    // Explicit snapshot typing: the function bundler's language service does
    // not always infer the callback parameter from snap.docs the way a full
    // `tsc -p` program does.
    const docs: QueryDocumentSnapshot<DocumentData>[] = snap.docs;
    const files = docs
      .filter((d) => (d.data() as VaultDoc).kind === "file")
      .map((d) => toMeta(uid, d.id, d.data() as VaultDoc));
    const dirs = docs
      .filter((d) => (d.data() as VaultDoc).kind === "dir")
      .map((d) => toMeta(uid, d.id, d.data() as VaultDoc));
    json(res, 200, { files: [...dirs, ...files] });
    return;
  }

  if (method === "POST") {
    const contentType = String(req.headers["content-type"] ?? "");
    if (contentType.includes("application/json")) {
      // Logical folder creation.
      const body = (typeof req.body === "object" && req.body ? req.body : {}) as { folder?: unknown };
      const path = safePath(body.folder);
      if (!path) throw new HttpError(400, "A folder path is required.");
      const name = path.split("/").pop() as string;
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const dup = await collection.where("path", "==", parent).where("name", "==", name).limit(1).get();
      if (!dup.empty) throw new HttpError(409, `"${name}" already exists.`);
      const ref = await collection.add({
        path: parent,
        name,
        kind: "dir",
        sizeBytes: 0,
        uploadedAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
      json(res, 200, { id: ref.id, name, path, kind: "dir" });
      return;
    }

    if (contentType.includes("multipart/form-data")) {
      const { chatId } = await getConnection(uid);
      const raw = await readRawBody(req, MAX_UPLOAD_BYTES);
      // Minimal multipart parser (no dependencies): split by the boundary.
      const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
      const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
      if (!boundary) throw new HttpError(400, "Malformed multipart request.");
      const parts = parseMultipart(raw, `--${boundary}`);
      const pathPart = parts.find((p) => p.name === "path");
      const filePart = parts.find((p) => p.name === "file" && p.filename);
      if (!filePart) throw new HttpError(400, "No file in the upload.");
      const path = safePath(pathPart?.text ?? "");
      const name = sanitizeFileName(path ? `${path}/${filePart.filename}` : (filePart.filename as string));
      const size = filePart.data.byteLength;
      const sent = await sendDocument(
        chatId,
        name.split("/").pop() as string,
        filePart.data,
        filePart.contentType || "application/octet-stream",
        "Cloudex vault upload",
      );
      const parent = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
      const cleanName = name.split("/").pop() as string;
      const ref = await collection.add({
        path: parent,
        name: cleanName,
        kind: "file",
        sizeBytes: size,
        mimeType: filePart.contentType || "application/octet-stream",
        telegramFileId: sent.fileId,
        chatId,
        messageId: sent.messageId,
        uploadedAtMs: Date.now(),
        updatedAtMs: Date.now(),
      } satisfies VaultDoc);
      json(res, 200, { id: ref.id, name: cleanName, path: parent, kind: "file", sizeBytes: size });
      return;
    }
    throw new HttpError(415, "Unsupported content type.");
  }

  if (method === "PATCH") {
    const body = (typeof req.body === "object" && req.body ? req.body : {}) as {
      id?: unknown;
      name?: unknown;
      path?: unknown;
    };
    if (typeof body.id !== "string") throw new HttpError(400, "A file id is required.");
    const ref = collection.doc(body.id);
    const doc = await ref.get();
    if (!doc.exists) throw new HttpError(404, "File not found in your vault.");
    const update: Record<string, unknown> = { updatedAtMs: Date.now() };
    if (typeof body.name === "string") {
      update.name = sanitizeFileName(body.name);
    }
    if (typeof body.path === "string") {
      update.path = safePath(body.path);
    }
    await ref.update(update);
    const data = (await ref.get()).data() as VaultDoc;
    json(res, 200, toMeta(uid, ref.id, data));
    return;
  }

  if (method === "DELETE") {
    const id = typeof query.id === "string" ? query.id : undefined;
    if (!id) throw new HttpError(400, "A file id is required.");
    const ref = collection.doc(id);
    const doc = await ref.get();
    if (!doc.exists) throw new HttpError(404, "File not found in your vault.");
    const data = doc.data() as VaultDoc;
    if (data.kind === "file" && typeof data.chatId === "number" && typeof data.messageId === "number") {
      // Best effort: Telegram only allows deleting bot messages < 48 h old.
      await deleteMessage(data.chatId, data.messageId);
    }
    await ref.delete();
    json(res, 200, { deleted: true });
    return;
  }

  throw new HttpError(405, `Method ${method} not allowed (uploads are limited to ${formatMb(MAX_UPLOAD_BYTES)} by the serverless platform).`);
});

function sanitizeFileName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\\/:*?"<>|]/g, "_").trim();
  return clean.length ? clean.slice(0, 120) : "file";
}

interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
  text: string;
}

/** Small dependency-free multipart/form-data parser. */
export function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  const parts: MultipartPart[] = [];
  const marker = Buffer.from(boundary);
  let start = body.indexOf(marker);
  while (start !== -1) {
    const next = body.indexOf(marker, start + marker.byteLength);
    if (next === -1) break;
    // Segment between markers: strip leading CRLF after the marker and the
    // trailing CRLF before the next marker.
    let segStart = start + marker.byteLength;
    if (body[segStart] === 0x0d && body[segStart + 1] === 0x0a) segStart += 2;
    let segEnd = next - 2; // remove CRLF before boundary
    const segment = body.subarray(segStart, segEnd);
    const headerEnd = segment.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = segment.subarray(0, headerEnd).toString("utf8");
      const data = segment.subarray(headerEnd + 4);
      const nameMatch = /name="([^"]*)"/i.exec(headers);
      const fileMatch = /filename="([^"]*)"/i.exec(headers);
      const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
      parts.push({
        name: nameMatch?.[1] ?? "",
        filename: fileMatch?.[1],
        contentType: typeMatch?.[1]?.trim(),
        data,
        text: data.toString("utf8"),
      });
    }
    start = next;
  }
  return parts;
}
