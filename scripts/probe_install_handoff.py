"""
Browser-level verification of the automatic-installation disk hand-off.

Proves, in real Chromium against `pnpm -C apps/web preview` (port 4173):
  1. the Aero host's DiskManager selects the OPFS backend (patch 0003 — the
     capability probe must be worker-aware on current Chromium),
  2. disks the Cloudex launcher writes into OPFS `images/` are adopted,
  3. the `?hddDisk=` / `?cdDisk=` mount hints (patch 0002) pin BOTH disks,
  4. the mounts persist across a reload without hints.

Run with the preview server up:  python3 scripts/probe_install_handoff.py
"""
"""Behavioral probe for the full disk hand-off: seed OPFS images/, open the
host with ?hddDisk=/?cdDisk= hints, verify the DiskManager adopted the disks
AND pinned both mounts."""
from playwright.sync_api import sync_playwright

BASE = "http://localhost:4173"

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context().new_page()
    page.goto(f"{BASE}/", wait_until="load")
    page.evaluate(
        """async () => {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('images', { create: true });
            for (const name of ['probe.img', 'probe.iso']) {
                const h = await dir.getFileHandle(name, { create: true });
                const w = await h.createWritable();
                await w.write({ type: 'write', position: (name.endsWith('.img') ? 2*1024*1024 : 4*2048) - 1, data: new Uint8Array([0]) });
                await w.close();
            }
        }"""
    )
    print("[PASS] seeded OPFS images/probe.img + probe.iso")

    page.goto(f"{BASE}/win7/bringup.html?hddDisk=probe.img&cdDisk=probe.iso&vm=machine", wait_until="load")
    # Wait for a select offering probe.img (the HDD select), then read both disk selects.
    page.wait_for_function(
        """() => {
            const sel = [...document.querySelectorAll('select')].find(s =>
                [...s.options].some(o => o.textContent.includes('probe.img')));
            return !!sel;
        }""",
        timeout=20000,
    )
    state = page.evaluate(
        """() => {
            const out = {};
            for (const s of document.querySelectorAll('select')) {
                for (const o of s.options) {
                    const t = o.textContent || '';
                    if (t.includes('probe.img')) {
                        out.backend = (document.body.textContent.match(/Disk backend: ([a-z]+)/) || [])[1];
                        out.hdd = { selected: s.selectedOptions[0]?.textContent.trim() ?? '' , options: [...s.options].map(o => o.textContent.trim()) };
                    }
                    if (t.includes('probe.iso')) {
                        out.cd = { selected: s.selectedOptions[0]?.textContent.trim() ?? '', options: [...s.options].map(o => o.textContent.trim()) };
                    }
                }
            }
            return out;
        }"""
    )
    assert state.get("backend") == "opfs", f"backend not opfs: {state}"
    assert state["hdd"]["selected"].startswith("probe.img"), f"hdd not mounted: {state['hdd']}"
    assert state["cd"]["selected"].startswith("probe.iso"), f"cd not mounted: {state['cd']}"
    print(f"[PASS] backend=opfs; HDD select -> {state['hdd']['selected']}")
    print(f"[PASS] CD select   -> {state['cd']['selected']}")

    # Mounts persist across a reload without hints.
    page.goto(f"{BASE}/win7/bringup.html", wait_until="load")
    page.wait_for_function(
        """() => {
            const sel = [...document.querySelectorAll('select')].find(s =>
                s.selectedOptions[0] && s.selectedOptions[0].textContent.includes('probe.img'));
            return !!sel;
        }""",
        timeout=20000,
    )
    cd_kept = page.evaluate(
        """() => [...document.querySelectorAll('select')].some(s =>
            s.selectedOptions[0] && s.selectedOptions[0].textContent.includes('probe.iso'))"""
    )
    assert cd_kept, "cd mount lost after reload"
    print("[PASS] both mounts persist across reload without URL hints")
    browser.close()
    print("[PASS] full disk hand-off verified in Chromium (OPFS backend + adoption + URL hints + persistence)")
