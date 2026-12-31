import { beforeEach, describe, expect, it } from "vitest";
import { type CloudexOsSession, loadSession, saveSession } from "./session";
import { loadDefaultOs, loadLastUsedOs, saveDefaultOs, saveLastUsedOs } from "./prefs";

const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => store.delete(key),
};

describe("cloudexos session + prefs (per account)", () => {
  beforeEach(() => {
    store.clear();
  });

  it("round-trips a desktop session for one account only", () => {
    const session: CloudexOsSession = {
      theme: "dark",
      wallpaper: "midnight",
      notepadPath: "Documents/notes.txt",
      windows: [
        { app: "files", x: 10, y: 20, width: 700, height: 400, z: 11 },
        { app: "notepad", x: 40, y: 60, width: 500, height: 300, z: 12 },
      ],
    };
    saveSession("uid-a", session);
    const restored = loadSession("uid-a");
    expect(restored.theme).toBe("dark");
    expect(restored.wallpaper).toBe("midnight");
    expect(restored.notepadPath).toBe("Documents/notes.txt");
    expect(restored.windows).toHaveLength(2);
    expect(restored.windows[0]).toMatchObject({ app: "files", x: 10, z: 11 });
    // Another account starts fresh — no session leakage.
    expect(loadSession("uid-b").windows).toEqual([]);
    expect(loadSession("uid-b").theme).toBe("light");
  });

  it("drops malformed window entries instead of crashing", () => {
    store.set(
      "cloudex.os.session.uid-a.v1",
      JSON.stringify({
        theme: "dark",
        wallpaper: "nope",
        windows: [{ app: "evil", x: 1 }, "junk", { app: "files", x: 1, y: 2, width: 3, height: 4, z: 5 }],
        notepadPath: 42,
      }),
    );
    const restored = loadSession("uid-a");
    expect(restored.wallpaper).toBe("aurora"); // unknown wallpaper falls back
    expect(restored.windows).toHaveLength(1); // only the well-formed entry
    expect(restored.notepadPath).toBeNull();
  });

  it("keeps default-OS preference and last-used per account", () => {
    saveDefaultOs("uid-a", "windows7");
    expect(loadDefaultOs("uid-a")).toBe("windows7");
    expect(loadDefaultOs("uid-b")).toBe("boot-center");

    saveLastUsedOs("uid-a", "cloudex-os");
    const last = loadLastUsedOs("uid-a");
    expect(last?.os).toBe("cloudex-os");
    expect(loadLastUsedOs("uid-b")).toBeNull();
  });
});
