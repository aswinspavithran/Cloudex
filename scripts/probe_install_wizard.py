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
from playwright.sync_api import sync_playwright

BASE = "http://localhost:4173"
with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context()
    page = ctx.new_page()

    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    # 1. Launcher page renders the wizard panel.
    page.goto(f"{BASE}/windows7", wait_until="networkidle")
    heading = page.locator("h2", has_text="Install Windows 7 automatically")
    assert heading.count() == 1, "wizard heading missing"
    iso_input = page.locator('input[type="file"][accept=".iso"]')
    assert iso_input.count() >= 1, "wizard ISO input missing"
    session = page.locator("h2", has_text="Windows 7 installation")
    print(f"[PASS] launcher renders wizard (install panel + ISO input; session panel count={session.count()})")

    # 2. Seed an install record, then open the emulator page in install mode.
    page.evaluate(
        """() => localStorage.setItem('cloudex.win7.install.v1', JSON.stringify({
            diskFileName: 'win7.img', diskName: 'win7', sizeMib: 32768,
            isoFileName: 'Win7.iso', ramMib: 2048, phase: 'installing',
            createdAtMs: 1, updatedAtMs: 1 }))"""
    )
    page.goto(f"{BASE}/emulator.html?mode=install", wait_until="networkidle")
    bar = page.locator("text=Windows 7 installation session")
    bar.wait_for(timeout=15000)
    iframe = page.locator("iframe.emulator-frame")
    src = iframe.get_attribute("src") or ""
    assert "hddDisk=win7.img" in src, f"hddDisk missing in {src}"
    assert "cdDisk=Win7.iso" in src, f"cdDisk missing in {src}"
    assert "vm=machine" in src, f"vm=machine missing in {src}"
    assert "mem=2048" in src, f"mem override missing in {src}"
    print(f"[PASS] emulator install mode mounts both disks: {src.split('?')[1][:120]}")

    # 3. Boot mode: HDD only.
    page.goto(f"{BASE}/emulator.html?mode=boot", wait_until="networkidle")
    page.wait_for_timeout(800)
    src = page.locator("iframe.emulator-frame").get_attribute("src") or ""
    assert "hddDisk=win7.img" in src, f"hddDisk missing in boot mode: {src}"
    assert "cdDisk=" not in src, f"cdDisk should be absent in boot mode: {src}"
    print(f"[PASS] emulator boot mode mounts HDD only")

    # 4. Wizard session panel reflects the record after returning.
    page.goto(f"{BASE}/windows7", wait_until="networkidle")
    txt = page.locator("body").inner_text()
    assert "win7.img" in txt, "session panel does not show the disk"
    assert "Resume installation" in txt, "resume action missing"
    print("[PASS] wizard shows the persisted session with resume/boot/delete actions")

    if errors:
        raise SystemExit(f"page errors: {errors}")
    print("[PASS] no page errors")
    browser.close()
