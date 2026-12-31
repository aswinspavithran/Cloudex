/**
 * Telegram Vault storage adapter (client side).
 *
 * All operations go through the Cloudex serverless functions (/api/telegram)
 * with the signed-in user's Firebase ID token — the bot token never reaches
 * the browser. File bytes are sent to (and received from) the user's own
 * private chat with the Cloudex bot; metadata lives in the account's
 * Firestore subtree, so vaults are isolated per account.
 *
 * Real limits, stated rather than hidden: uploads are capped at ~4.5 MB by
 * the serverless request body (Telegram itself allows 50 MB via the bot);
 * downloads by Telegram's 20 MB bot getFile limit; renames are Cloudex
 * metadata changes (Telegram messages cannot be renamed).
 */
import { getAuth } from "firebase/auth";
import { getFirebaseApp } from "../lib/firebase";
import {
  type FileMeta,
  type ProgressFn,
  type ProviderCapabilities,
  type ProviderConnectionState,
  type ProviderId,
  ProviderUnavailableError,
  type StorageProvider,
  type StorageUsage,
  joinProviderPath,
  splitProviderPath,
} from "./types";

async function idToken(): Promise<string> {
  const user = getAuth(getFirebaseApp()).currentUser;
  if (!user) throw new Error("Sign in to use the Telegram Vault.");
  return user.getIdToken();
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await idToken();
  const res = await fetch(`/api/telegram/${path}`, {
    ...init,
    headers: {
      ...(init?.headers as Record<string, string> | undefined),
      Authorization: `Bearer ${token}`,
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; setup?: boolean };
  if (!res.ok) {
    const err = new Error(data?.error ?? `Telegram Vault request failed (${res.status}).`) as Error & {
      setup?: boolean;
    };
    if (data?.setup) err.setup = true;
    throw err;
  }
  return data;
}

export class TelegramVaultProvider implements StorageProvider {
  readonly id: ProviderId = "telegram";
  readonly label = "Telegram Vault";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    download: true,
    renameInPlace: false, // metadata rename — Telegram messages cannot be renamed
    delete: true,
    createFolders: true,
    search: false, // Cloudex metadata search in the app
    usageReport: false, // Telegram does not expose account quota to bots
  };

  /** Start the linking flow: returns the bot link the user should open. */
  async connect(): Promise<{ botUrl: string; expiresAtMs: number }> {
    return api<{ botUrl: string; expiresAtMs: number }>("link", { method: "POST" });
  }

  async connectionStatus(): Promise<"pending" | "connected" | "none"> {
    const res = await api<{ status: "pending" | "connected" | "none" }>("link");
    return res.status;
  }

  async checkConnection(): Promise<ProviderConnectionState> {
    try {
      const status = await this.connectionStatus();
      if (status === "connected") {
        return {
          provider: "telegram",
          status: "connected",
          detail: "Files are stored in your private chat with the Cloudex bot and never shared with other accounts.",
        };
      }
      if (status === "pending") {
        return { provider: "telegram", status: "not-connected", detail: "A connection code is waiting — open the bot link to finish." };
      }
      return { provider: "telegram", status: "not-connected", detail: "Not connected." };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        provider: "telegram",
        status: "unavailable",
        detail:
          (err as { setup?: boolean }).setup === true
            ? `${message} (The owner must configure this deployment — see docs/STORAGE_PLATFORM.md.)`
            : message,
      };
    }
  }

  async listFiles(path: string): Promise<FileMeta[]> {
    splitProviderPath(path);
    const res = await api<{ files: FileMeta[] }>(`files?path=${encodeURIComponent(path)}`);
    return res.files.map((f) => ({ ...f, provider: "telegram" }));
  }

  async downloadFile(path: string, onProgress?: ProgressFn): Promise<Uint8Array> {
    const listing = await this.listFiles(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
    const meta = listing.find((f) => f.path === path && f.kind === "file");
    if (!meta?.id) throw new Error(`"${path}" was not found in your Telegram Vault.`);
    const token = await idToken();
    const res = await fetch(`/api/telegram/files?download=${encodeURIComponent(meta.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Download failed (${res.status}). Telegram's 20 MB bot limit may apply.`);
    }
    const buffer = await res.arrayBuffer();
    onProgress?.(buffer.byteLength, buffer.byteLength);
    return new Uint8Array(buffer);
  }

  async uploadFile(path: string, data: Uint8Array | Blob, onProgress?: ProgressFn): Promise<FileMeta> {
    splitProviderPath(path);
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
    if (bytes.byteLength > 4.4 * 1024 * 1024) {
      throw new Error(
        `File is too large for the Telegram Vault through this deployment (${(bytes.byteLength / 1048576).toFixed(1)} MB; the serverless limit is ~4.5 MB).`,
      );
    }
    const token = await idToken();
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const name = path.split("/").pop() as string;
    const form = new FormData();
    form.append("path", parent);
    form.append("file", new Blob([bytes as unknown as BlobPart]), name);
    const res = await fetch("/api/telegram/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const out = (await res.json().catch(() => ({}))) as { error?: string; id?: string; name?: string; sizeBytes?: number };
    if (!res.ok) throw new Error(out.error ?? `Upload failed (${res.status}).`);
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return {
      provider: "telegram",
      path,
      name: out.name ?? name,
      kind: "file",
      sizeBytes: out.sizeBytes ?? bytes.byteLength,
      modifiedMs: Date.now(),
      id: out.id,
    };
  }

  async deleteFile(path: string): Promise<void> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const listing = await this.listFiles(parent);
    const meta = listing.find((f) => f.path === path);
    if (!meta?.id) throw new Error(`"${path}" was not found in your Telegram Vault.`);
    await api(`files?id=${encodeURIComponent(meta.id)}`, { method: "DELETE" });
  }

  async renameFile(path: string, newName: string): Promise<FileMeta> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const listing = await this.listFiles(parent);
    const meta = listing.find((f) => f.path === path);
    if (!meta?.id) throw new Error(`"${path}" was not found.`);
    const res = await api<FileMeta>("files", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: meta.id, name: newName, path: parent }),
    });
    return { ...res, provider: "telegram", path: joinProviderPath(parent, newName) };
  }

  async createFolder(path: string): Promise<FileMeta> {
    await api("files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: path }),
    });
    return {
      provider: "telegram",
      path,
      name: path.split("/").pop() ?? path,
      kind: "dir",
      sizeBytes: 0,
      modifiedMs: Date.now(),
      virtual: true,
    };
  }

  async getFileMetadata(path: string): Promise<FileMeta | null> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const listing = await this.listFiles(parent);
    return listing.find((f) => f.path === path) ?? null;
  }

  async getStorageUsage(): Promise<StorageUsage> {
    // Sum the vault's own metadata — honest "what Cloudex manages" usage.
    const walk = async (dir: string): Promise<number> => {
      const listing = await this.listFiles(dir);
      let total = 0;
      for (const entry of listing) {
        if (entry.kind === "file") total += entry.sizeBytes;
        else total += await walk(joinProviderPath(dir, entry.name));
      }
      return total;
    };
    return { usedBytes: await walk(""), totalBytes: null, totalFromService: false };
  }

  async searchFiles(): Promise<FileMeta[]> {
    throw new ProviderUnavailableError("telegram", "provider-side search (search runs over Cloudex metadata instead)");
  }
}
