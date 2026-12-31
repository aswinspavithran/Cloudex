import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  buildHostQuery,
  hostUrl,
  installHostUrl,
  loadSettings,
  sanitizeSettings,
} from "./settings";

// Minimal localStorage stub for the node test environment.
const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};

describe("settings", () => {
  it("falls back to defaults on invalid stored values", () => {
    const bad = sanitizeSettings({
      ramMib: 99_999,
      vramMib: -1,
      vmRuntime: "nonsense" as never,
      enableWebGPU: "yes" as never,
      logLevel: "loud" as never,
      diskName: 42 as never,
    });
    expect(bad.ramMib).toBe(DEFAULT_SETTINGS.ramMib);
    expect(bad.vramMib).toBe(DEFAULT_SETTINGS.vramMib);
    expect(bad.vmRuntime).toBe("machine");
    expect(bad.enableWebGPU).toBe(true);
    expect(bad.logLevel).toBe("info");
    expect(bad.diskName).toBeNull();
  });

  it("builds the locked-override query the Aero host parses", () => {
    const query = buildHostQuery({
      ramMib: 2048,
      vramMib: 64,
      vmRuntime: "machine",
      enableWebGPU: true,
      logLevel: "debug",
      diskName: "win7.raw",
    });
    const params = new URLSearchParams(query);
    expect(params.get("vm")).toBe("machine");
    expect(params.get("mem")).toBe("2048");
    expect(params.get("vram")).toBe("64");
    expect(params.get("webgpu")).toBe("1");
    expect(params.get("log")).toBe("debug");
    expect(params.get("disk")).toBe("win7.raw");
  });

  it("omits the disk hint when none is selected", () => {
    const query = buildHostQuery({ ...DEFAULT_SETTINGS, diskName: null });
    expect(query).not.toContain("disk=");
  });

  it("hostUrl points at the bring-up host with the query", () => {
    const url = hostUrl(DEFAULT_SETTINGS);
    expect(url.startsWith("/win7/bringup.html?")).toBe(true);
    expect(url).toContain("vm=machine");
  });

  it("round-trips through localStorage", () => {
    const settings = { ...DEFAULT_SETTINGS, ramMib: 1024 as 256 | 512 | 1024 | 2048 | 3072, diskName: "a.raw" };
    localStorage.setItem("cloudex.win7.settings.v1", JSON.stringify(settings));
    expect(loadSettings()).toEqual(settings);
    localStorage.removeItem("cloudex.win7.settings.v1");
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("installHostUrl mounts both disks and locks the machine runtime", () => {
    const url = installHostUrl(DEFAULT_SETTINGS, {
      hddName: "win7.img",
      cdName: "Win7.iso",
    });
    expect(url.startsWith("/win7/bringup.html?")).toBe(true);
    const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    expect(params.get("vm")).toBe("machine");
    expect(params.get("mem")).toBe("2048");
    expect(params.get("hddDisk")).toBe("win7.img");
    expect(params.get("cdDisk")).toBe("Win7.iso");
    expect(params.get("disk")).toBeNull(); // legacy hint unused in install mode
  });

  it("installHostUrl boots HDD-only when no CD is given", () => {
    const url = installHostUrl(DEFAULT_SETTINGS, { hddName: "win7.img" });
    const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    expect(params.get("hddDisk")).toBe("win7.img");
    expect(params.get("cdDisk")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Shared-disk URL hint (patch 0004 wiring)
// ---------------------------------------------------------------------------

describe("installHostUrl shared disk", () => {
  it("attaches the shared disk via ?sharedDisk= when provided", () => {
    const url = installHostUrl(loadSettings(), {
      hddName: "win7-a.img",
      cdName: null,
      sharedDiskName: "cloudex-shared-a.img",
    });
    const params = new URLSearchParams(url.split("?")[1]);
    expect(params.get("hddDisk")).toBe("win7-a.img");
    expect(params.get("cdDisk")).toBeNull();
    expect(params.get("sharedDisk")).toBe("cloudex-shared-a.img");
  });

  it("omits the hint when no shared disk is attached (install mode)", () => {
    const url = installHostUrl(loadSettings(), { hddName: "win7.img", cdName: "win7iso.iso" });
    expect(url).not.toContain("sharedDisk=");
  });
});
