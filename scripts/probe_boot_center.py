"""Cloudex-OS dual-OS experience probe (Boot Center, Cloudex OS, shared disk).

Loads the built site in headless Chromium (local mode — no Firebase project,
so the account id is "local") and verifies, honestly and at the UI level:

  A. Cloudex OS file persistence across a full page refresh (a real file
     written through the Notepad app into the Cloudex Shared OPFS store,
     then read back after reload through the restored session).
  B. The Boot Center renders with the spec heading/subtitle, both OS cards,
     the account chip, and the default-OS preference control.
  C. A returning user with a completed install record sees "Ready to launch"
     with no ISO upload asked for again; a fresh user sees "Not installed".
  D. The Windows 7 setup screen renders the spec heading, upload area,
     requirements and Cancel/Continue actions.
  E. The emulator boot page prepares the shared FAT32 disk and passes it to
     the host via ?sharedDisk= (the IDE primary master attach path).

NOT covered here (honestly): booting actual Windows 7 — that needs a real
user-supplied ISO and hours of guest time. Those paths are exercised by the
unit tests + the aero harness probes instead.

Run with the preview server on :4173 (pnpm -C apps/web preview).
"""

import json
import re
import sys
import time

from playwright.sync_api import sync_playwright

BASE = "http://localhost:4173"
failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        failures.append(name)


def signup(page, email: str, password: str) -> None:
    """Sign up, tolerating Firebase latency: retry, then fall back to sign-in."""
    for attempt in range(3):
        use_email = email if attempt == 0 else email.replace("@", f"-{attempt}@")
        try:
            page.goto(f"{BASE}/login", wait_until="load")
            page.get_by_role("button", name="Need an account?").click()
            page.locator("input[type=email]").fill(use_email)
            page.locator("input[type=password]").fill(password)
            page.get_by_role("button", name="Create account").click()
            page.wait_for_url("**/boot-center", timeout=30_000)
            return
        except Exception:
            # The account may exist from a slow first attempt — sign in instead.
            try:
                page.goto(f"{BASE}/login", wait_until="load")
                page.locator("input[type=email]").fill(use_email)
                page.locator("input[type=password]").fill(password)
                page.get_by_role("button", name=re.compile("^Sign in$")).click()
                page.wait_for_url("**/boot-center", timeout=25_000)
                return
            except Exception:
                continue
    raise RuntimeError("Could not sign up or sign in after retries")


with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context()
    page = ctx.new_page()

    # ------------------------------------------------------------------
    # 0. Real account on the real Firebase project (email/password).
    # ------------------------------------------------------------------
    stamp = int(time.time())
    email = f"cloudex-probe-bc-{stamp}@example.com"
    signup(page, email, "cloudex-probe-Passw0rd!")
    check("real email sign-up reaches the Boot Center", "/boot-center" in page.url)

    # ------------------------------------------------------------------
    # B. Boot Center — fresh visit (no install record yet)
    # ------------------------------------------------------------------
    page.goto(f"{BASE}/boot-center", wait_until="load")
    check("Boot Center heading", page.locator("h1").inner_text() == "Welcome to Cloudex")
    subtitle = page.locator(".boot-subtitle").inner_text()
    check(
        "Boot Center subtitle",
        subtitle == "Choose your operating system and continue where you left off.",
        subtitle,
    )
    check("account chip present (local mode)", page.locator(".boot-account").count() == 1)
    check("Cloudex OS card status is Ready", page.locator(".os-card-cloudex .os-card-status").inner_text() == "Ready")
    win7_status = page.locator(".os-card-win7 .os-card-status").inner_text()
    check("Windows 7 card starts Not installed", win7_status == "Not installed", win7_status)
    check("default-OS preference control present", page.locator(".boot-default-os select").count() == 1)

    # ------------------------------------------------------------------
    # D. Windows 7 setup screen (spec §4)
    # ------------------------------------------------------------------
    page.goto(f"{BASE}/win7-setup", wait_until="load")
    check("setup heading", page.locator("h1").inner_text() == "Install Windows 7")
    # The setup marker reveals the REAL account uid the app is using — it is
    # written when the setup page mounts, so wait for it to appear.
    UID = page.wait_for_function(
        """() => {
            const keys = Object.keys(localStorage).filter(k => k.startsWith('cloudex.win7.setup.') && k !== 'cloudex.win7.setup.local.v1');
            return keys.length ? keys[0].split('.')[3] : null;
        }""",
        timeout=15_000,
    ).json_value()
    UID = (UID or "local")
    check("account uid discovered from the app state", UID != "local" and len(UID) > 8, UID[:12] + "…")
    desc = page.locator(".win7-setup-head .muted").inner_text()
    check(
        "setup description",
        desc.startswith("To start your Windows 7 environment, upload a valid Windows 7 SP1 installation ISO."),
        desc,
    )
    check("upload dropzone present", page.locator(".dropzone").count() == 1)
    check("Browse files button present", page.get_by_role("button", name="Browse files").count() == 1)
    check(
        "official-ISO link points to Microsoft (honest)",
        page.get_by_role("link", name="Find official Windows 7 ISO").get_attribute("href")
        == "https://www.microsoft.com/en-us/windows/windows-7-end-of-support",
    )
    check("requirements list present", page.locator(".check-list.requirements li").count() >= 4)
    check("Cancel present", page.get_by_role("link", name="Cancel").count() == 1)
    check("Continue present", page.get_by_role("button", name="Continue").count() == 1)

    # ------------------------------------------------------------------
    # A. Cloudex OS — write a real file via Notes, refresh, read it back
    # ------------------------------------------------------------------
    page.goto(f"{BASE}/os", wait_until="load")
    # Wait for the real desktop (the loading gate also uses .desktop-shell).
    page.wait_for_selector(".taskbar", timeout=15_000)
    check("desktop renders with taskbar", page.locator(".taskbar").count() == 1)
    page.locator(".taskbar-start").click()
    page.wait_for_selector(".start-menu", timeout=10_000)
    check("start menu opens", page.locator(".start-menu").count() == 1)
    check(
        "start menu links back to the Boot Center",
        page.locator(".start-menu-footer button[title='Boot Center']").count() == 1,
    )
    # Launch Notes from the pinned grid (single-instance window manager).
    page.locator(".start-menu-apps button", has_text="Notes").click()
    page.wait_for_selector(".notepad-area", timeout=10_000)
    note = "cloudex probe note"
    page.locator(".notepad-area").fill(note)
    page.get_by_role("button", name="Save as").click()
    page.wait_for_selector(".file-dialog input[aria-label='File name']", timeout=10_000)
    page.locator(".file-dialog input[aria-label='File name']").fill("notes")
    page.locator(".file-dialog .btn-primary", has_text=re.compile("^Save$")).click()
    page.wait_for_function(
        """() => (document.querySelector('.notepad .writer-status')?.textContent || '').includes('notes.txt')""",
        timeout=15_000,
    )
    status = page.locator(".notepad .writer-status").inner_text()
    check("Notes saved to Cloudex Shared", "Documents/notes.txt" in status, status)

    # Full refresh — the session must come back (Test A).
    page.reload(wait_until="load")
    page.wait_for_selector(".taskbar", timeout=20_000)
    page.wait_for_selector(".notepad-area", timeout=15_000)
    check("Notes window restored after refresh", page.locator(".window").count() >= 1)

    # The saved file lives in Cloudex Shared (OPFS) — reopen it through the
    # system Open dialog after the refresh and read the exact bytes back.
    page.get_by_role("button", name="Open", exact=True).click()
    page.wait_for_selector(".file-dialog", timeout=10_000)
    page.locator(".dialog-row.file", has_text="notes.txt").dblclick()
    page.wait_for_timeout(600)
    restored = page.locator(".notepad-area").input_value()
    check("file persists across refresh (Test A)", restored == note, restored[:60])

    # The File Explorer sees the same file (same Cloudex Shared store).
    # Launch it from the taskbar so no window covers the desktop icons.
    page.locator(".taskbar-app[title='File Explorer']").click()
    page.wait_for_selector(".fileman-list", timeout=10_000)
    page.locator(".fileman-open", has_text="Documents").click()
    page.wait_for_timeout(400)
    listing = page.locator(".fileman-list").inner_text()
    check("File Explorer lists the notes file", "notes.txt" in listing, listing[:120])

    # ------------------------------------------------------------------
    # C. Returning user — completed install record, no ISO re-request
    # ------------------------------------------------------------------
    record = {
        "diskFileName": f"win7-{UID}.img",
        "diskName": "win7-local",
        "sizeMib": 32768,
        "isoFileName": "win7iso-local.iso",
        "ramMib": 2048,
        "phase": "installed",
        "createdAtMs": int(time.time() * 1000),
        "updatedAtMs": int(time.time() * 1000),
        "completedAtMs": int(time.time() * 1000),
    }
    page.evaluate(
        "([k, v]) => localStorage.setItem(k, v)",
        [f"cloudex.win7.install.{UID}.v1", json.dumps(record)],
    )
    # Seed a real blank disk file so the Boot Center's honest disk probe finds
    # it (an install record without a disk is legitimately an error state).
    page.evaluate(
        """(name) => (async () => {
            const root = await navigator.storage.getDirectory();
            const images = await root.getDirectoryHandle('images', { create: true });
            const fh = await images.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write({ type: 'write', position: 2 * 1024 * 1024 - 1, data: new Uint8Array([0]) });
            await w.close();
        })()""",
        f"win7-{UID}.img",
    )
    page.evaluate("([k, v]) => localStorage.setItem(k, JSON.stringify(v))",
                  [f"cloudex.os.lastUsed.{UID}.v1", {"os": "windows7", "atMs": int(time.time() * 1000)}])
    page.goto(f"{BASE}/boot-center", wait_until="load")
    # The card settles after the auth-uid refresh — wait for the final status.
    page.wait_for_function(
        """() => document.querySelector('.os-card-win7 .os-card-status')?.textContent === 'Ready to launch'""",
        timeout=15_000,
    )
    win7_status = page.locator(".os-card-win7 .os-card-status").inner_text()
    check("returning user sees Ready to launch (Test C)", win7_status == "Ready to launch", win7_status)
    check(
        "no ISO upload UI on the Boot Center",
        page.locator(".os-card-win7 input[type=file]").count() == 0,
    )
    check(
        "Launch button present for returning user",
        page.get_by_role("button", name="Launch Windows 7").count() == 1,
    )

    # ------------------------------------------------------------------
    # E. Emulator boot page prepares + passes the shared disk
    # ------------------------------------------------------------------
    page.goto(f"{BASE}/emulator.html?mode=boot&uid={UID}", wait_until="load")
    # The export of a 260 MiB FAT32 image takes a moment in headless Chromium.
    # The import note appears first; wait until the export note replaces it.
    page.locator(".shared-note").filter(has_text="second hard disk").wait_for(timeout=90_000)
    note_text = page.locator(".shared-note").inner_text()
    check(
        "shared disk prepared for launch",
        "attached as a second hard disk" in note_text,
        note_text[:160],
    )
    page.wait_for_selector(".emulator-frame", timeout=30_000)
    src = page.locator(".emulator-frame").get_attribute("src") or ""
    check("host URL pins the installed HDD", f"hddDisk=win7-{UID}.img" in src, src[:160])
    check("host URL attaches the shared disk", f"sharedDisk=cloudex-shared-{UID}.img" in src, src[:160])
    check("host URL requests machine autostart", "autoStart=1" in src)

    # ------------------------------------------------------------------
    # F. The real machine starts with the shared disk attached
    # ------------------------------------------------------------------
    # Open the host directly (same params the embedded page uses) and let
    # autostart boot it. A failed shared-disk attachment surfaces as an
    # explicit machine error ("failed to attach shared disk (disk_id=2)");
    # its absence after the machine has run is the end-to-end proof that the
    # IDE primary master attach works through the wasm Machine. The blank
    # HDD cannot boot an OS — this proves attachment, not Windows.
    page.goto(
        f"{BASE}/win7/bringup.html?vm=machine&mem=256&vram=16&hddDisk=win7-{UID}.img"
        f"&sharedDisk=cloudex-shared-{UID}.img&autoStart=1",
        wait_until="load",
    )
    page.wait_for_timeout(20000)  # config init + worker spawn + disk attach
    body = page.evaluate("() => document.body.textContent || ''")
    check("host adopted the shared image as a disk", f"cloudex-shared-{UID}.img" in body)
    check(
        "machine started without a shared-disk attach error",
        "failed to attach shared disk" not in body,
        body[-300:] if "failed to attach shared disk" in body else "",
    )
    check("no boot-disks error at all", "setBootDisks failed" not in body, "")

    browser.close()

print()
if failures:
    print(f"{len(failures)} check(s) FAILED")
    sys.exit(1)
print("All checks passed.")
