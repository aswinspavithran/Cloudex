"""Cloudex-OS ISO-validator probe (browser, real WASM).

Drives the real /win7-setup page in headless Chromium against four
synthetic ISOs (see scripts/iso_fixtures.py):

  1. A 3.11 GiB sparse image in the shape of real Windows 7 retail media:
     full UDF file tree, EMPTY ISO 9660 bridge, El Torito boot — validated
     by the Rust→WASM module via the UDF fallback, all checks pass,
     Continue enables, the file stays selected. Wall-clock time proves the
     validator streams a few kilobytes rather than reading 3.11 GiB.
  2. A classic ISO 9660 image with the installer files in its own tree —
     the pure ISO path still validates.
  3. A malformed image (root directory record shorter than 34 bytes) —
     the exact error the user saw before the fix, now as a deliberate
     rejection with a meaningful message, Continue disabled, and a working
     "Validate again" retry.
  4. A truncated image (declares the full volume, contains 100 KB) —
     caught by the volume-size-vs-file-size check.

Honest scope: this probe does NOT click Continue (that would import the
3.11 GiB media into OPFS — a multi-gigabyte copy), and booting the actual
Windows 7 installer remains untested without a real Microsoft ISO.

Run with the built preview server on :4173 (vite build && vite preview).
"""

import re
import sys
import time

from playwright.sync_api import sync_playwright

sys.path.insert(0, "scripts")
from iso_fixtures import build_malformed_iso, build_truncated_iso, build_win7_like_iso  # noqa: E402

BASE = "http://localhost:4173"
FIXTURE_DIR = "/tmp/iso-fixtures"
BIG_ISO = f"{FIXTURE_DIR}/win7_udf_3.11gib.iso"  # GRMCULXFRER shape
BIG_SIZE = 1_630_860 * 2048  # exactly 3,340,001,280 bytes ≈ 3.11 GiB
ISO_ONLY = f"{FIXTURE_DIR}/win7_iso_tree.iso"
MALFORMED_ISO = f"{FIXTURE_DIR}/malformed.iso"
TRUNCATED_ISO = f"{FIXTURE_DIR}/truncated.iso"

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


def pick(page, path: str) -> None:
    page.locator("input[type=file]").set_input_files(path)


def report_text(page) -> str:
    return page.locator(".iso-report").inner_text()


with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context()
    page = ctx.new_page()
    console_errors: list[str] = []
    page.on("pageerror", lambda e: console_errors.append(f"pageerror: {e}"))
    page.on(
        "console",
        lambda m: console_errors.append(f"console: {m.text}") if m.type == "error" else None,
    )

    # ------------------------------------------------------------------
    # Fixtures (sparse: the 3.11 GiB image occupies ~20 KB of real disk).
    # ------------------------------------------------------------------
    build_win7_like_iso(BIG_ISO, BIG_SIZE, label="GRMCULXFRER_EN_DVD", udf=True, iso_tree=False)
    build_win7_like_iso(ISO_ONLY, 512 * 2048, label="CLOUDEX_ISO_TREE", udf=False, iso_tree=True)
    build_malformed_iso(MALFORMED_ISO)
    build_truncated_iso(TRUNCATED_ISO, BIG_SIZE, 100_000)

    stamp = int(time.time())
    signup(page, f"cloudex-probe-iso-{stamp}@example.com", "cloudex-probe-Passw0rd!")
    page.goto(f"{BASE}/win7-setup", wait_until="load")
    page.wait_for_selector(".dropzone", timeout=15_000)

    # ------------------------------------------------------------------
    # 1. The 3.11 GiB UDF media (real Windows 7 retail shape) validates via
    #    the Rust WASM engine + the UDF fallback, without reading the file.
    # ------------------------------------------------------------------
    started = time.monotonic()
    pick(page, BIG_ISO)
    page.wait_for_selector(".iso-report.ok", timeout=60_000)
    elapsed = time.monotonic() - started
    check(
        "3.11 GiB UDF media validates quickly (streamed reads, no full load)",
        elapsed < 25,
        f"{elapsed:.2f}s for {BIG_SIZE:,} bytes",
    )

    text = report_text(page)
    check("the Rust WASM engine answered", "validator: rust-wasm" in text, text.splitlines()[0])
    check("ISO 9660 detected with the volume label", "GRMCULXFRER_EN_DVD" in text and "ISO 9660 file system" in text)
    check("volume size matches the file (3.11 GiB)", "3.11 GiB" in text and "Volume size matches the file" in text)
    check("El Torito boot record passes", "El Torito boot record" in text and "no emulation" in text)
    check(
        "installer files located in the UDF file system",
        "Windows installer files" in text and "UDF" in text,
    )
    check("BOOTMGR entry found", "BOOTMGR" in text and "406,720" in text)
    check("BOOT/BCD entry found", "BOOT/BCD" in text and "262,144" in text)
    check("INSTALL.WIM payload reported at ~2.75 GiB", "2.75 GiB" in text)
    check("BOOT.WIM payload reported", "BOOT.WIM" in text and "162 MiB" in text)
    check("success verdict shown", page.locator(".iso-verdict.ok").count() == 1)
    check(
        "verdict mentions the UDF file system",
        "UDF file system" in page.locator(".iso-verdict.ok").inner_text(),
    )
    check(
        "every individual check passes",
        page.locator(".check-list li.fail").count() == 0,
        f"{page.locator('.check-list li.fail').count()} failing check(s)",
    )

    continue_btn = page.get_by_role("button", name="Continue")
    check("Continue is ENABLED after successful validation", continue_btn.is_enabled())
    check("disk-capacity options appear", page.locator(".win7-options").count() == 1)
    check(
        "the selected ISO is preserved in the dropzone",
        "win7_udf_3.11gib.iso" in page.locator(".dropzone").inner_text(),
    )

    # ------------------------------------------------------------------
    # 2. Classic ISO 9660 media (files in the ISO tree itself) still
    #    validates through the pure ISO 9660 path.
    # ------------------------------------------------------------------
    pick(page, ISO_ONLY)
    page.wait_for_selector(".iso-report.ok", timeout=30_000)
    iso_text = report_text(page)
    check("pure ISO 9660 media validates", page.locator(".check-list li.fail").count() == 0)
    check(
        "its files are reported as found in the ISO 9660 file system",
        "found in the ISO 9660 file system" in iso_text,
        next((l for l in iso_text.splitlines() if "file system" in l), "")[:100],
    )
    check("Continue stays enabled for the classic media", continue_btn.is_enabled())

    # ------------------------------------------------------------------
    # 3. Malformed root directory record — the user's original symptom is
    #    now a deliberate, meaningful rejection.
    # ------------------------------------------------------------------
    pick(page, MALFORMED_ISO)
    page.wait_for_selector(".iso-report.bad", timeout=30_000)
    bad = report_text(page)
    check(
        "malformed root record is rejected with the exact reason",
        "root directory record is malformed" in bad,
        next((l for l in bad.splitlines() if "malformed" in l), "")[:100],
    )
    check("Continue is DISABLED for malformed media", continue_btn.is_disabled())
    check(
        "the failed file stays selected (preserved)",
        "malformed.iso" in page.locator(".dropzone").inner_text(),
    )
    retry = page.get_by_role("button", name="Validate again")
    check("retry validation button appears", retry.count() == 1)
    retry.click()
    page.wait_for_selector(".iso-report.bad", timeout=30_000)
    check("re-validating the same file still fails", continue_btn.is_disabled())

    # ------------------------------------------------------------------
    # 4. Truncated media — caught by the volume-size check.
    # ------------------------------------------------------------------
    pick(page, TRUNCATED_ISO)
    page.wait_for_selector(".iso-report.bad", timeout=30_000)
    trunc = report_text(page)
    check(
        "truncated download is caught",
        "truncated" in trunc or "shorter than the ISO volume" in trunc,
    )
    check("Continue stays disabled for truncated media", continue_btn.is_disabled())

    # ------------------------------------------------------------------
    # 5. Recovery — picking the good media again re-enables everything.
    # ------------------------------------------------------------------
    pick(page, BIG_ISO)
    page.wait_for_selector(".iso-report.ok", timeout=60_000)
    check("picking valid media again recovers the flow", continue_btn.is_enabled())

    real_errors = [e for e in console_errors if "Failed to load resource" not in e]
    check("no unexpected console/page errors", not real_errors, "; ".join(real_errors)[:200])

    browser.close()

print()
if failures:
    print(f"{len(failures)} check(s) FAILED")
    sys.exit(1)
print("All checks passed.")
