/**
 * The Cloudex Storage Manager — provider registry.
 *
 * Assembles the provider set for the current account. The File Manager and
 * the backup engine depend only on this registry + the StorageProvider
 * interface, never on a concrete provider — new providers plug in here.
 */
import { LocalStorageProvider } from "./localAdapter";
import { TelegramVaultProvider } from "./telegramAdapter";
import { GDriveProvider } from "./gdriveAdapter";
import { setCurrentUid } from "./history";
import type { FileMeta, ProviderId, StorageProvider } from "./types";

export interface ProviderRegistry {
  getProvider(id: ProviderId): StorageProvider;
  all(): StorageProvider[];
  /** Quick Access shortcuts inside the local provider. */
  quickAccess: Array<{ label: string; path: string }>;
}

export function createRegistry(uid: string): ProviderRegistry {
  // Transfer history is keyed per account.
  setCurrentUid(uid);
  const local = new LocalStorageProvider(uid);
  const telegram = new TelegramVaultProvider();
  const gdrive = new GDriveProvider();
  const providers: Record<ProviderId, StorageProvider> = {
    local,
    telegram,
    gdrive,
  };

  return {
    getProvider: (id) => providers[id],
    all: () => [local, telegram, gdrive],
    quickAccess: [
      { label: "Desktop", path: "Desktop" },
      { label: "Documents", path: "Documents" },
      { label: "Downloads", path: "Downloads" },
      { label: "Pictures", path: "Pictures" },
      { label: "Videos", path: "Videos" },
      { label: "Music", path: "Music" },
      { label: "Projects", path: "Projects" },
    ],
  };
}

/** Client-side metadata search across a provider's loaded folders. */
export async function searchListing(
  provider: StorageProvider,
  rootPath: string,
  query: string,
  limit = 200,
): Promise<FileMeta[]> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const out: FileMeta[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= limit) return;
    let listing: FileMeta[];
    try {
      listing = await provider.listFiles(dir);
    } catch {
      return; // unreadable folder — skip, never fail the whole search
    }
    for (const entry of listing) {
      if (out.length >= limit) return;
      if (entry.name.toLowerCase().includes(needle)) out.push(entry);
      if (entry.kind === "dir") await walk(entry.path);
    }
  };
  await walk(rootPath);
  return out;
}

export type SortKey = "name" | "size" | "modified";

export function sortFiles(files: FileMeta[], key: SortKey, ascending: boolean): FileMeta[] {
  const dir = ascending ? 1 : -1;
  return [...files].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1; // folders first, always
    let cmp = 0;
    switch (key) {
      case "size":
        cmp = a.sizeBytes - b.sizeBytes;
        break;
      case "modified":
        cmp = a.modifiedMs - b.modifiedMs;
        break;
      default:
        cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    }
    return cmp * dir;
  });
}
