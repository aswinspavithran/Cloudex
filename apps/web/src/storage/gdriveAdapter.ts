/**
 * Google Drive storage adapter (client side).
 *
 * Everything routes through the Cloudex serverless functions with the
 * signed-in user's ID token; OAuth tokens are exchanged and stored
 * server-side only. The tree shown is the app-created "Cloudex" folder —
 * with the default minimal scope (drive.file) Google only exposes files
 * this app created, which is the privacy-preserving choice; see
 * docs/STORAGE_PLATFORM.md for the scope trade-off.
 */
import { getAuth } from "firebase/auth";
import { getFirebaseApp } from "../lib/firebase";
import {
  type FileMeta,
  type ProgressFn,
  type ProviderCapabilities,
  type ProviderConnectionState,
  type ProviderId,
  type StorageProvider,
  type StorageUsage,
  UnsupportedOperationError,
  splitProviderPath,
} from "./types";

async function idToken(): Promise<string> {
  const user = getAuth(getFirebaseApp()).currentUser;
  if (!user) throw new Error("Sign in to use Google Drive.");
  return user.getIdToken();
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await idToken();
  const res = await fetch(`/api/gdrive/${path}`, {
    ...init,
    headers: {
      ...(init?.headers as Record<string, string> | undefined),
      Authorization: `Bearer ${token}`,
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; setup?: boolean };
  if (!res.ok) {
    const err = new Error(data?.error ?? `Google Drive request failed (${res.status}).`) as Error & {
      setup?: boolean;
    };
    if (data?.setup) err.setup = true;
    throw err;
  }
  return data;
}

export class GDriveProvider implements StorageProvider {
  readonly id: ProviderId = "gdrive";
  readonly label = "Google Drive";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    download: true,
    renameInPlace: true,
    delete: true,
    createFolders: true,
    search: false, // Drive search could be added server-side; metadata search covers the app tree
    usageReport: true, // when the configured scope allows about.get
  };

  /** Begin OAuth: returns the Google consent URL to open. */
  async connectUrl(): Promise<string> {
    const res = await api<{ authUrl: string }>("auth");
    return res.authUrl;
  }

  async disconnect(): Promise<void> {
    await api("disconnect", { method: "POST" });
  }

  async checkConnection(): Promise<ProviderConnectionState> {
    try {
      // Connection state is checked by performing a real (cheap) listing.
      await api("files?path=");
      return {
        provider: "gdrive",
        status: "connected",
        detail: "Browsing the Cloudex folder inside your Google Drive (files this app created).",
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const setup = (err as { setup?: boolean }).setup === true;
      const notConnected = /not connected/i.test(message);
      return {
        provider: "gdrive",
        status: notConnected ? "not-connected" : setup ? "unavailable" : "unavailable",
        detail: notConnected
          ? "Not connected."
          : setup
            ? `${message} (The owner must configure this deployment — see docs/STORAGE_PLATFORM.md.)`
            : message,
      };
    }
  }

  async listFiles(path: string): Promise<FileMeta[]> {
    splitProviderPath(path);
    const res = await api<{ files: FileMeta[] }>(`files?path=${encodeURIComponent(path)}`);
    return res.files.map((f) => ({ ...f, provider: "gdrive" }));
  }

  async downloadFile(path: string, onProgress?: ProgressFn): Promise<Uint8Array> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const listing = await this.listFiles(parent);
    const meta = listing.find((f) => f.path === path && f.kind === "file");
    if (!meta?.id) throw new Error(`"${path}" was not found.`);
    const token = await idToken();
    const res = await fetch(`/api/gdrive/files?download=${encodeURIComponent(meta.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Download failed (${res.status}).`);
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
        `File is too large for this deployment's upload path (${(bytes.byteLength / 1048576).toFixed(1)} MB; the serverless limit is ~4.5 MB).`,
      );
    }
    const token = await idToken();
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const name = path.split("/").pop() as string;
    const form = new FormData();
    form.append("path", parent);
    form.append("file", new Blob([bytes as unknown as BlobPart]), name);
    const res = await fetch("/api/gdrive/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const out = (await res.json().catch(() => ({}))) as {
      error?: string;
      id?: string;
      name?: string;
      sizeBytes?: number;
    };
    if (!res.ok) throw new Error(out.error ?? `Upload failed (${res.status}).`);
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return {
      provider: "gdrive",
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
    if (!meta?.id) throw new Error(`"${path}" was not found.`);
    await api(`files?id=${encodeURIComponent(meta.id)}`, { method: "DELETE" });
  }

  async renameFile(path: string, newName: string): Promise<FileMeta> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const listing = await this.listFiles(parent);
    const meta = listing.find((f) => f.path === path);
    if (!meta?.id) throw new Error(`"${path}" was not found.`);
    const res = await api<{ id: string; name: string; kind: "file" | "dir" }>("files", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: meta.id, name: newName }),
    });
    return {
      provider: "gdrive",
      path: parent ? `${parent}/${newName}` : newName,
      name: res.name,
      kind: res.kind,
      sizeBytes: meta.sizeBytes,
      modifiedMs: Date.now(),
      id: res.id,
    };
  }

  async createFolder(path: string): Promise<FileMeta> {
    await api("files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: path }),
    });
    return {
      provider: "gdrive",
      path,
      name: path.split("/").pop() ?? path,
      kind: "dir",
      sizeBytes: 0,
      modifiedMs: Date.now(),
    };
  }

  async getFileMetadata(path: string): Promise<FileMeta | null> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const listing = await this.listFiles(parent);
    return listing.find((f) => f.path === path) ?? null;
  }

  async getStorageUsage(): Promise<StorageUsage> {
    const res = await api<{
      totalBytes: number | null;
      usedBytes: number | null;
      unavailable?: boolean;
    }>("files?usage=1");
    if (res.unavailable || res.totalBytes == null) {
      return { usedBytes: res.usedBytes ?? 0, totalBytes: null, totalFromService: false };
    }
    return { usedBytes: res.usedBytes ?? 0, totalBytes: res.totalBytes, totalFromService: true };
  }

  async searchFiles(): Promise<FileMeta[]> {
    // Drive-side search not wired; the File Manager searches loaded metadata.
    throw new UnsupportedOperationError("gdrive", "searchFiles");
  }
}
