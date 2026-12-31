"""Cloudex-OS end-to-end deployment probe.

Loads the built Cloudex-OS site in headless Chromium and verifies:
  1. the SPA renders (local mode without Firebase),
  2. /emulator.html loads with the embedded host iframe,
  3. the host page is genuinely cross-origin isolated (SharedArrayBuffer),
  4. the Aero bring-up host mounts its app root.

Run with the preview server on :4173 (pnpm -C apps/web preview).
"""

import sys
from playwright.sync_api import sync_playwright

BASE = "http://localhost:4173"
failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        failures.append(name)


with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page()

    # 1. SPA shell renders (now against the real cloudex-os Firebase project).
    page.goto(f"{BASE}/", wait_until="networkidle")
    check("SPA shell renders", page.title() == "Cloudex-OS", f"title={page.title()!r}")
    signed_out_cta = page.locator("a", has_text="Sign in to get started").count() > 0
    check("sign-in CTA renders for signed-out visitors", signed_out_cta)

    # 2. Windows 7 section redirects to sign-in when signed out (auth gate).
    page.goto(f"{BASE}/windows7", wait_until="networkidle")
    on_login = page.locator(".auth-panel").count() > 0
    check("Windows 7 section requires sign-in (redirects to /login)", on_login)

    # 3. Emulator page with embedded host.
    page.goto(f"{BASE}/emulator.html", wait_until="load")
    iframe = page.locator(".emulator-frame")
    check("emulator iframe present", iframe.count() == 1)
    page.wait_for_function(
        """() => {
            const frame = document.querySelector('.emulator-frame');
            const doc = frame?.contentWindow?.document;
            return !!doc && doc.getElementById('app')?.children?.length > 0;
        }""",
        timeout=30_000,
    )
    isolated = page.evaluate(
        "() => document.querySelector('.emulator-frame').contentWindow.crossOriginIsolated"
    )
    check("embedded host is cross-origin isolated (SAB available)", isolated is True,
          f"crossOriginIsolated={isolated}")
    sab = page.evaluate(
        "() => typeof document.querySelector('.emulator-frame').contentWindow.SharedArrayBuffer === 'function'"
    )
    check("SharedArrayBuffer available in host", sab is True)
    status = page.locator(".emulator-statusline").inner_text()
    check("emulator status line reports host loaded", "host loaded" in status, status[:80])

    # 4. The bring-up host itself mounts its app.
    page.goto(f"{BASE}/win7/bringup.html?vm=machine&mem=512&log=info", wait_until="load")
    page.wait_for_function(
        "() => document.getElementById('app') && document.getElementById('app').children.length > 0",
        timeout=30_000,
    )
    body_len = page.evaluate("() => document.getElementById('app').children.length")
    check("Aero bring-up host mounts its UI", body_len > 0, f"app children={body_len}")
    host_isolated = page.evaluate("() => crossOriginIsolated")
    check("bring-up host isolated directly", host_isolated is True)

    browser.close()

if failures:
    print(f"\n{len(failures)} check(s) FAILED: {failures}")
    sys.exit(1)
print("\nAll deployment checks passed.")
