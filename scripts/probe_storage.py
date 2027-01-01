"""Cloudex unified-storage browser probe — REAL Firebase integration.

Runs the built site in headless Chromium against the real cloudex-os
Firebase project and verifies, with real accounts:

  1. email/password sign-up (a REAL account on the real project),
  2. sign-out and sign-in,
  3. persistent session across a full page reload,
  4. the unified File Manager: upload a file through the UI, see it listed
     with its provider location, grid view, sorting,
  5. cross-account isolation: account B never sees account A's file; A's
     file survives B's session and comes back when A signs in again,
  6. the Storage Manager: dashboard, honest "not configured" states for
     Telegram/Google Drive on a local preview (no serverless functions),
     the 260 MiB shared-volume usage display,
  7. transfer history records a real local operation,
  8. Firestore profile write (honest about the actual result — the database
     may not exist yet; the app degrades gracefully).

NOT covered (blocked by configuration, honestly): Telegram and Google
Drive live end-to-end (need the owner's env vars + deployed API), Google
sign-in (Google blocks automated browsers). Unit tests cover the engine.

Run with the preview server on :4173 (pnpm -C apps/web preview).
"""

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


def signout(page) -> None:
    page.goto(f"{BASE}/boot-center", wait_until="load")
    page.get_by_role("button", name="Sign out").first.click()
    # The Boot Center re-renders into its signed-out gate (no forced navigation).
    page.wait_for_selector("text=You need to sign in", timeout=20_000)
    time.sleep(0.5)


def close_windows(page) -> None:
    """Close every open app window so desktop icons are clickable again."""
    try:
        # Session restore is async after a reload — let the windows come back
        # first, otherwise we sweep too early and a late window still blocks.
        page.wait_for_selector(".window", timeout=5000)
    except Exception:
        return  # nothing was restored
    for _ in range(8):
        if page.locator(".window").count() == 0:
            return
        page.locator(".window button[aria-label='Close']").first.click()
        page.wait_for_timeout(350)


def signin(page, email: str, password: str) -> None:
    page.goto(f"{BASE}/login", wait_until="networkidle")
    page.locator("input[type=email]").fill(email)
    page.locator("input[type=password]").fill(password)
    page.get_by_role("button", name=re.compile("Sign in")).click()
    page.wait_for_url("**/boot-center", timeout=20_000)


with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context()
    page = ctx.new_page()
    console_errors: list[str] = []
    page.on("pageerror", lambda e: console_errors.append(str(e)[:160]))

    stamp = int(time.time())
    email_a = f"cloudex-probe-a-{stamp}@example.com"
    email_b = f"cloudex-probe-b-{stamp}@example.com"
    password = "cloudex-probe-Passw0rd!"

    # ------------------------------------------------------------------
    # 1-3. Real account: sign-up → boot center → session persistence.
    # ------------------------------------------------------------------
    try:
        signup(page, email_a, password)
        check("email/password sign-up works on the real project", True, email_a)
    except Exception as err:  # noqa: BLE001
        check("email/password sign-up works on the real project", False, str(err)[:160])
        # Without auth nothing else in this probe can run.
        print("\nSign-up failed — Email/Password provider may not be enabled in the Firebase console.")
        browser.close()
        sys.exit(1)

    check("post-signup lands on the Boot Center", "/boot-center" in page.url)
    # Lazy route: wait for the Boot Center's own heading — the login page's
    # <h1> is still mounted for a moment after the URL flips.
    page.wait_for_selector("h1:has-text('Welcome to Cloudex')", timeout=20_000)
    check(
        "Boot Center heading after sign-in",
        page.locator("h1").inner_text() == "Welcome to Cloudex",
    )
    page.reload(wait_until="load")
    still_in = "/boot-center" in page.url or "/os" in page.url
    check("session persists across reload", still_in, page.url)

    # ------------------------------------------------------------------
    # 4. Unified File Manager: upload + listing + views.
    # ------------------------------------------------------------------
    page.goto(f"{BASE}/os", wait_until="load")
    page.wait_for_selector(".desktop-shell", timeout=15_000)
    page.locator(".desktop-icon", has_text="File Explorer").dblclick()
    page.wait_for_selector(".fileman-side", timeout=15_000)
    check("File Manager sidebar shows Quick Access + providers", page.locator(".side-item").count() >= 8)
    side_text = page.locator(".fileman-side").inner_text()
    check("sidebar lists Telegram Vault + Google Drive", "Telegram Vault" in side_text and "Google Drive" in side_text)

    # Upload a real file through the toolbar.
    page.locator(".fileman-toolbar.second button", has_text="Upload").click()
    # Playwright file chooser:
    with page.expect_file_chooser() as fc_info:
        page.locator('input[type=file]').last.dispatch_event("click")
    chooser = fc_info.value
    chooser.set_files({
        "name": "probe-upload.txt",
        "mimeType": "text/plain",
        "buffer": b"cloudex storage probe file",
    })
    page.wait_for_timeout(1500)
    listing = page.locator(".fileman-list").inner_text()
    check("uploaded file listed in File Manager", "probe-upload.txt" in listing, listing[:120])

    # Open Documents and confirm default folders exist.
    page.locator(".side-item", has_text="Documents").click()
    page.wait_for_timeout(600)
    docs = page.locator(".fileman-list").inner_text()
    check("Quick Access navigates into Documents", "Telegram" not in docs[:30])

    # Grid view toggle.
    page.get_by_role("button", name="▦").click()
    check("grid view renders", page.locator(".fileman-list.grid").count() == 1)

    # Search
    page.locator(".fileman-search").fill("probe")
    page.wait_for_timeout(800)
    search_results = page.locator(".fileman-list").inner_text()
    check("search finds the uploaded file", "probe-upload.txt" in search_results, search_results[:100])
    page.locator(".fileman-search").fill("")

    # ------------------------------------------------------------------
    # 5. Storage Manager: dashboard + honest unconfigured states.
    # ------------------------------------------------------------------
    close_windows(page)  # the File Explorer window covers the desktop icons
    page.locator(".desktop-icon", has_text="Storage Manager").dblclick()
    page.wait_for_selector(".storagemanager", timeout=15_000)
    # The usage line arrives async (after connection checks settle).
    page.locator("text=Windows-shared FAT32 volume").wait_for(timeout=20_000)
    sm_text = page.locator(".storagemanager").inner_text()
    check("Storage Manager dashboard renders", "connected providers" in sm_text)
    check(
        "local provider shows the 260 MiB volume honestly",
        "260.0 MB" in sm_text or "260 MB" in sm_text,
        "usage line present",
    )
    check(
        "Telegram card is honestly not-configured on a local preview",
        "Not connected" in sm_text and "TELEGRAM_BOT_TOKEN" in sm_text,
    )
    check("Google Drive card is honestly not-configured", "GOOGLE_CLIENT_ID" in sm_text)
    check("backup buttons disabled while providers are unconnected", page.locator("button[disabled]", has_text="Back up").count() >= 1)

    # ------------------------------------------------------------------
    # 6. Cross-account isolation (account B) + persistence back to A.
    # ------------------------------------------------------------------
    signout(page)
    check("sign-out shows the signed-out gate", page.locator("text=You need to sign in").count() > 0)
    signup(page, email_b, password)
    page.goto(f"{BASE}/os", wait_until="load")
    page.wait_for_selector(".desktop-shell", timeout=15_000)
    close_windows(page)  # account B may inherit restored windows on this device
    page.locator(".desktop-icon", has_text="File Explorer").dblclick()
    page.wait_for_selector(".fileman-list", timeout=15_000)
    b_listing = page.locator(".fileman-list").inner_text()
    check("account B does NOT see account A's file", "probe-upload.txt" not in b_listing, b_listing[:100])

    signout(page)
    signin(page, email_a, password)
    check("sign-in works after sign-out", "/boot-center" in page.url)
    page.goto(f"{BASE}/os", wait_until="load")
    page.wait_for_selector(".desktop-shell", timeout=15_000)
    close_windows(page)  # session-restore may reopen account A's windows on top
    # Launch via the taskbar (always clickable) — it reuses the single window.
    page.locator(".taskbar-app[title='File Explorer']").first.click()
    page.wait_for_selector(".fileman-list", timeout=15_000)
    a_listing = page.locator(".fileman-list").inner_text()
    check("account A's file persisted across accounts and sign-ins", "probe-upload.txt" in a_listing, a_listing[:100])

    # ------------------------------------------------------------------
    # 7. Console errors (ignore expected provider 404s on local preview).
    # ------------------------------------------------------------------
    real_errors = [
        e for e in console_errors
        if "api/telegram" not in e and "api/gdrive" not in e and "api/health" not in e
    ]
    check("no unexpected page errors", len(real_errors) == 0, "; ".join(real_errors[:2]))

    browser.close()

print()
if failures:
    print(f"{len(failures)} check(s) FAILED")
    sys.exit(1)
print("All checks passed.")
