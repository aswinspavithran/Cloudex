/**
 * /api/gdrive/files — Drive file operations for the Cloudex tree.
 *
 * GET    ?path=            list the Cloudex folder (app-created files only,
 *                           per the minimal drive.file scope)
 * GET    ?download=<id>    stream a file back (no tokens reach the browser)
 * POST   multipart         upload into a Cloudex folder (~4.5 MB serverless cap)
 * POST   { folder: path }  create a folder
 * PATCH  { id, name }      rename server-side (Drive supports it natively)
 * DELETE ?id=              trash the file
 * GET    ?usage=1          storage quota when the configured scope allows it
 */
import { db, requireUid } from "../_lib/firebase";
import {
  type DriveFile,
  driveCall,
  freshTokens,
  resolveFolderId,
  mapFolder,
} from "../_lib/gdrive";
import {
  HttpError,
  formatMb,
  json,
  readRawBody,
  route,
  type FnRequest,
  type FnResponse,
} from "../_lib/types";

const MAX_UPLOAD_BYTES = 4.5 * 1024 * 1024;

function requestOrigin(req: FnRequest): string {
  const proto = String(req.headers["x-forwarded-proto"] ?? "https");
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
  return `${proto}://${host}`;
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

function toMeta(path: string, f: DriveFile): unknown {
  return {
    provider: "gdrive",
    path: path ? `${path}/${f.name}` : f.name,
    name: f.name,
    kind: f.mimeType === "application/vnd.google-apps.folder" ? "dir" : "file",
    sizeBytes: f.size ? Number(f.size) : 0,
    modifiedMs: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
    id: f.id,
  };
}

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  const uid = await requireUid(req);
  const method = req.method ?? "GET";
  const query = req.query ?? {};
  const origin = requestOrigin(req);

  if (method === "GET" && query.usage === "1") {
    try {
      const accessToken = await freshTokens(uid, `${origin}/api/gdrive/callback`);
      const about = await driveCall<{ storageQuota?: { limit?: string; usage?: string } }>(
        uid,
        "drive/v3/about?fields=storageQuota",
        { method: "GET", accessToken },
      );
      json(res, 200, {
        totalBytes: about.storageQuota?.limit ? Number(about.storageQuota.limit) : null,
        usedBytes: about.storageQuota?.usage ? Number(about.storageQuota.usage) : null,
      });
    } catch (err) {
      // The minimal drive.file scope cannot read the whole-Drive quota —
      // report that honestly instead of failing the panel.
      if (err instanceof HttpError && err.code === 403) {
        json(res, 200, { totalBytes: null, usedBytes: null, unavailable: true });
        return;
      }
      throw err;
    }
    return;
  }

  if (method === "GET") {
    const accessToken = await freshTokens(uid, `${origin}/api/gdrive/callback`);
    const downloadId = typeof query.download === "string" ? query.download : undefined;
    if (downloadId) {
      const res2 = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(downloadId)}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res2.ok || !res2.body) {
        throw new HttpError(502, `Google Drive download failed (${res2.status}).`);
      }
      const meta = await driveCall<DriveFile>(uid, `drive/v3/files/${encodeURIComponent(downloadId)}?fields=name`, {
        method: "GET",
        accessToken,
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(meta.name ?? "file")}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      const reader = res2.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
      return;
    }

    const path = safePath(query.path);
    const folderId = await resolveFolderId(uid, accessToken, path);
    const listing = await driveCall<{ files: DriveFile[] }>(
      uid,
      `drive/v3/files?q=${encodeURIComponent(`'${folderId}' in parents and trashed=false`)}&fields=files(id,name,mimeType,size,modifiedTime)&pageSize=200`,
      { method: "GET", accessToken },
    );
    json(res, 200, { files: (listing.files ?? []).map((f) => toMeta(path, f)) });
    return;
  }

  if (method === "POST") {
    const contentType = String(req.headers["content-type"] ?? "");
    if (contentType.includes("application/json")) {
      const accessToken = await freshTokens(uid, `${origin}/api/gdrive/callback`);
      const body = (typeof req.body === "object" && req.body ? req.body : {}) as { folder?: unknown };
      const path = safePath(body.folder);
      if (!path) throw new HttpError(400, "A folder path is required.");
      const name = path.split("/").pop() as string;
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const parentId = await resolveFolderId(uid, accessToken, parent);
      const created = await driveCall<DriveFile>(uid, "upload/drive/v3/files?fields=id,name,mimeType", {
        method: "POST",
        accessToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parentId] }),
      });
      await mapFolder(uid, path, created.id);
      json(res, 200, { id: created.id, name, path, kind: "dir" });
      return;
    }

    if (contentType.includes("multipart/form-data")) {
      const accessToken = await freshTokens(uid, `${origin}/api/gdrive/callback`);
      const raw = await readRawBody(req, MAX_UPLOAD_BYTES);
      const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
      const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
      if (!boundary) throw new HttpError(400, "Malformed multipart request.");
      const parts = parseMultipart(raw, `--${boundary}`);
      const pathPart = parts.find((p) => p.name === "path");
      const filePart = parts.find((p) => p.name === "file" && p.filename);
      if (!filePart) throw new HttpError(400, "No file in the upload.");
      const folderPath = safePath(pathPart?.text ?? "");
      const parentId = await resolveFolderId(uid, accessToken, folderPath);
      const name = (filePart.filename as string).replace(/[\u0000-\u001f\\/:*?"<>|]/g, "_").slice(0, 120);
      const metadata = JSON.stringify({ name, parents: [parentId] });
      const uploadRes = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,mimeType,modifiedTime`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": `multipart/related; boundary=cloudex`,
          },
          body: Buffer.concat([
            Buffer.from(`--cloudex\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--cloudex\r\nContent-Type: ${filePart.contentType || "application/octet-stream"}\r\n\r\n`),
            filePart.data,
            Buffer.from(`\r\n--cloudex--`),
          ]),
        },
      );
      if (!uploadRes.ok) {
        const text = await uploadRes.text().catch(() => "");
        throw new HttpError(502, `Google Drive upload failed (${uploadRes.status}): ${text.slice(0, 200)}`);
      }
      const uploaded = (await uploadRes.json()) as DriveFile;
      json(res, 200, { id: uploaded.id, name, path: folderPath, kind: "file", sizeBytes: Number(uploaded.size ?? filePart.data.byteLength) });
      return;
    }
    throw new HttpError(415, "Unsupported content type.");
  }

  if (method === "PATCH") {
    const accessToken = await freshTokens(uid, `${origin}/api/gdrive/callback`);
    const body = (typeof req.body === "object" && req.body ? req.body : {}) as { id?: unknown; name?: unknown };
    if (typeof body.id !== "string" || typeof body.name !== "string") {
      throw new HttpError(400, "A file id and new name are required.");
    }
    const name = body.name.replace(/[\u0000-\u001f\\/:*?"<>|]/g, "_").slice(0, 120);
    const updated = await driveCall<DriveFile>(uid, `drive/v3/files/${encodeURIComponent(body.id)}?fields=id,name,mimeType,size,modifiedTime`, {
      method: "PATCH",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    json(res, 200, { id: updated.id, name: updated.name, kind: updated.mimeType === "application/vnd.google-apps.folder" ? "dir" : "file" });
    return;
  }

  if (method === "DELETE") {
    const accessToken = await freshTokens(uid, `${origin}/api/gdrive/callback`);
    const id = typeof query.id === "string" ? query.id : undefined;
    if (!id) throw new HttpError(400, "A file id is required.");
    await driveCall(uid, `drive/v3/files/${encodeURIComponent(id)}`, { method: "DELETE", accessToken });
    json(res, 200, { deleted: true });
    return;
  }

  throw new HttpError(405, `Method ${method} not allowed (uploads are limited to ${formatMb(MAX_UPLOAD_BYTES)} by the serverless platform).`);
});

interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
  text: string;
}

function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  const parts: MultipartPart[] = [];
  const marker = Buffer.from(boundary);
  let start = body.indexOf(marker);
  while (start !== -1) {
    const next = body.indexOf(marker, start + marker.byteLength);
    if (next === -1) break;
    let segStart = start + marker.byteLength;
    if (body[segStart] === 0x0d && body[segStart + 1] === 0x0a) segStart += 2;
    const segment = body.subarray(segStart, next - 2);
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
