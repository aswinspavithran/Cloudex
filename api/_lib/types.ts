/**
 * Minimal structural types for Vercel serverless functions.
 *
 * Kept local (instead of importing @vercel/node) so the API has exactly one
 * runtime dependency: firebase-admin.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export interface FnQuery {
  [key: string]: string | string[] | undefined;
}

export interface FnRequest extends IncomingMessage {
  query?: FnQuery;
  /** Parsed JSON body when Content-Type was application/json. */
  body?: unknown;
}

export interface FnResponse extends ServerResponse {
  status(code: number): FnResponse;
}

export function json(res: FnResponse, code: number, obj: unknown): void {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

/** Read the raw request body as a Buffer (multipart uploads). */
export function readRawBody(req: FnRequest, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new HttpError(413, `Request body exceeds the ${formatMb(maxBytes)} serverless limit.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (err) => reject(err));
  });
}

/** Thrown by handlers; mapped to safe JSON error responses. */
export class HttpError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    /** Marks "the owner has not configured this integration" (setup guide). */
    public readonly setup?: boolean,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Wrap a handler: HttpError → JSON, anything else → safe 500. */
export function route(
  handler: (req: FnRequest, res: FnResponse) => Promise<void>,
): (req: FnRequest, res: FnResponse) => Promise<void> {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) {
          json(res, err.code, { error: err.message, setup: err.setup ?? false });
        }
        return;
      }
      // Unexpected: log server-side, never leak internals to the client.
      console.error("[api] unexpected error:", err);
      if (!res.headersSent) {
        json(res, 500, { error: "Internal server error." });
      }
    }
  };
}
