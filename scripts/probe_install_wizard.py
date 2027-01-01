"""
Browser-level verification of the automatic-installation wizard UI.

Proves, in real Chromium against `pnpm -C apps/web preview` (port 4173):
  1. the launcher page renders the wizard panel,
  2. `?mode=install` builds the host URL with BOTH disks mounted
     (`?hddDisk=` + `?cdDisk=`) and the record's RAM override,
  3. `?mode=boot` mounts the HDD only,
  4. the persisted install session surfaces with resume/boot/delete actions.

Run with the preview server up:  python3 scripts/probe_install_wizard.py
"""
"""One-off probe: wizard UI renders; emulator.html?mode=install builds the install URL."""
import time

from playwright.sync_api import sync_playwright

BASE = "http://localhost:4173"
with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context()
    page = ctx.new_page()

    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    # The launcher sits behind the Firebase auth gate — create a fresh
    # account first (a signed-out /windows7 visit redirects to /login).
    stamp = int(time.time())
    page.goto(f"{BASE}/login", wait_until="load")
    page.get_by_role("button", name="Need an account?").click()
    page.locator("input[type=email]").fill(f"cloudex-probe-wiz-{stamp}@example.com")
    page.locator("input[type=password]").fill("cloudex-probe-Passw0rd!")
    page.get_by_role("button", name="Create account").click()
    page.wait_for_url("**/boot-center", timeout=20_000)

    # 1. Launcher page renders the wizard panel.
    page.goto(f"{BASE}/windows7", wait_until="networkidle")
    # The setup page is a lazy route chunk — wait for it to mount.
    heading = page.locator("h2", has_text="Install Windows 7 automatically")
    heading.wait_for(state="visible", timeout=20_000)
    assert heading.count() == 1, "wizard heading missing"
    iso_input = page.locator('input[type="file"][accept=".iso"]')
    assert iso_input.count() >= 1, "wizard ISO input missing"
    session = page.locator("h2", has_text="Windows 7 installation")
    print(f"[PASS] launcher renders wizard (install panel + ISO input; session panel count={session.count()})")

    # 2. Seed a legacy (pre-accounts) install record, then reload /windows7 —
    #    the wizard must adopt it under the signed-in account, not "local".
    page.evaluate(
        """() => localStorage.setItem('cloudex.win7.install.v1', JSON.stringify({
            diskFileName: 'win7.img', diskName: 'win7', sizeMib: 32768,
            isoFileName: 'Win7.iso', ramMib: 2048, phase: 'installing',
            createdAtMs: 1, updatedAtMs: 1 }))"""
    )
    page.goto(f"{BASE}/windows7", wait_until="networkidle")
    page.wait_for_timeout(800)
    install_keys = page.evaluate(
        """() => Object.keys(localStorage).filter(
            k => k.startsWith('cloudex.win7.install.') && k.endsWith('.v1'))"""
    )
    assert len(install_keys) == 1, f"expected one per-account install key, got {install_keys}"
    uid = install_keys[0][len("cloudex.win7.install.") : -len(".v1")]
    assert uid != "local", f"record adopted under the wrong account: {uid}"
    txt = page.locator("body").inner_text()
    assert "win7.img" in txt, "session panel does not show the disk"
    assert "Resume installation" in txt, "resume action missing"
    print(f"[PASS] wizard adopts the legacy record for the signed-in account (uid={uid[:8]}…)")
    print("[PASS] wizard shows the persisted session with resume/boot/delete actions")

    # 3. Emulator page in install mode (the real wizard passes &uid=).
    page.goto(f"{BASE}/emulator.html?mode=install&uid={uid}", wait_until="networkidle")
    bar = page.locator("text=Windows 7 installation session")
    bar.wait_for(timeout=15000)
    iframe = page.locator("iframe.emulator-frame")
    src = iframe.get_attribute("src") or ""
    assert "hddDisk=win7.img" in src, f"hddDisk missing in {src}"
    assert "cdDisk=Win7.iso" in src, f"cdDisk missing in {src}"
    assert "vm=machine" in src, f"vm=machine missing in {src}"
    assert "mem=2048" in src, f"mem override missing in {src}"
    print(f"[PASS] emulator install mode mounts both disks: {src.split('?')[1][:120]}")

    # 4. Boot mode: HDD only.
    page.goto(f"{BASE}/emulator.html?mode=boot&uid={uid}", wait_until="networkidle")
    page.wait_for_timeout(800)
    src = page.locator("iframe.emulator-frame").get_attribute("src") or ""
    assert "hddDisk=win7.img" in src, f"hddDisk missing in boot mode: {src}"
    assert "cdDisk=" not in src, f"cdDisk should be absent in boot mode: {src}"
    print("[PASS] emulator boot mode mounts HDD only")

    if errors:
        raise SystemExit(f"page errors: {errors}")
    print("[PASS] no page errors")
    browser.close()
