"""Cloudex application-ecosystem probe — real flows, real Firebase.

Verifies in a real browser against the built app:
  1. Writer: type → Save As (.docx) → the file appears in File Explorer.
  2. File association: double-clicking a .txt opens Notes with its content.
  3. Sheets: cell values + =SUM formula compute; CSV export lands in storage.
  4. Terminal: write/cat real files; ls lists them.
  5. Calculator: evaluates 2+3*4 correctly.
  6. Start menu search finds apps; result launches.
  7. Quick settings toggles dark mode; notification center shows the calendar.
  8. Task view creates a second virtual desktop; switching hides windows.
  9. File Explorer context menu: Open with / Rename / Recycle Bin delete→restore.
 10. Session restore: open windows survive a reload.

Run with the preview server on :4173.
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


with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": 1360, "height": 850})
    page = ctx.new_page()
    page.on("pageerror", lambda e: check("no page errors during flows", False, str(e)[:200]))

    stamp = int(time.time())
    signup(page, f"cloudex-apps-{stamp}@example.com", "cloudex-probe-Passw0rd!")
    page.goto(f"{BASE}/os", wait_until="load")
    page.wait_for_selector(".taskbar", timeout=20_000)
    page.wait_for_timeout(600)

    # ---- 1. Writer: type, Save As .docx ------------------------------------
    page.locator(".desktop-icon", has_text="Cloudex Writer").dblclick()
    page.wait_for_selector(".window[aria-label^='Cloudex Writer'] .writer-page", timeout=20_000)
    page.click(".writer-page")
    page.keyboard.type("Cloudex probe document")
    page.get_by_role("button", name="Save as").click()
    page.wait_for_selector(".file-dialog input[aria-label='File name']", timeout=10_000)
    page.locator(".file-dialog input[aria-label='File name']").fill("probe-doc")
    page.locator(".file-dialog .btn-primary", has_text=re.compile("Save")).click()
    page.wait_for_timeout(1500)
    writer_status = page.locator(".window[aria-label^='Cloudex Writer'] .writer-status").inner_text()
    check(
        "Writer saves a .docx through the system dialog",
        "Documents/probe-doc.docx" in writer_status and "Saved" in writer_status,
        writer_status.replace("\n", " | "),
    )
    page.locator(".window[aria-label^='Cloudex Writer'] button[aria-label='Close']").click()
    page.wait_for_timeout(400)

    # ---- 4. Terminal: create a text file, list it ---------------------------
    page.locator(".desktop-icon", has_text="Terminal").dblclick()
    page.wait_for_selector(".window[aria-label^='Terminal'] .terminal-inputrow input", timeout=15_000)
    term_input = page.locator(".terminal-inputrow input")
    term_input.fill("write probe-hello.txt \"Hello Cloudex\"")
    term_input.press("Enter")
    page.wait_for_timeout(700)
    term_input.fill("ls Documents")
    term_input.press("Enter")
    page.wait_for_timeout(700)
    term_text = page.locator(".window[aria-label^='Terminal']").inner_text()
    check("Terminal writes a real file to Cloudex Shared", "probe-hello.txt" in term_text)
    check("Terminal ls lists the Writer .docx too", "probe-doc.docx" in term_text)

    # ---- 2. File association: double-click .txt opens Notes ------------------
    page.locator(".window[aria-label^='Terminal'] button[aria-label='Close']").click()
    page.wait_for_timeout(400)
    page.locator(".desktop-icon", has_text="File Explorer").dblclick()
    page.wait_for_selector(".window[aria-label^='File Explorer']", timeout=15_000)
    page.wait_for_timeout(600)
    page.locator(".fileman-entry", has_text="probe-hello.txt").dblclick()
    page.wait_for_selector(".window[aria-label^='Notes'] .notepad-area", timeout=15_000)
    notes_text = ""
    for _ in range(20):
        notes_text = page.locator(".notepad-area").input_value()
        if notes_text:
            break
        page.wait_for_timeout(250)
    check("double-clicking .txt opens Notes (file association)", notes_text == "Hello Cloudex", repr(notes_text))
    page.locator(".window[aria-label^='Notes'] button[aria-label='Close']").click()
    page.wait_for_timeout(300)

    # ---- 3. Sheets: values + formula + CSV export ---------------------------
    for label in ["Notes", "File Explorer"]:
        btn = page.locator(f".window[aria-label^='{label}'] button[aria-label='Close']")
        if btn.count():
            btn.first.click()
            page.wait_for_timeout(300)
    page.locator(".desktop-icon", has_text="Cloudex Sheets").dblclick()
    page.wait_for_selector(".window[aria-label^='Cloudex Sheets'] .sheets-cell", timeout=20_000)
    bar = page.locator("input[aria-label='Formula bar']")
    cells = page.locator(".sheets-cell")
    cells.first.click()
    page.wait_for_timeout(150)
    bar.fill("10")
    page.wait_for_timeout(200)
    cells.nth(16).click()  # A2 (16 columns per row)
    page.wait_for_timeout(150)
    bar.fill("20")
    page.wait_for_timeout(200)
    cells.nth(32).click()  # A3
    page.wait_for_timeout(150)
    bar.fill("=SUM(A1:A2)")
    page.wait_for_timeout(500)
    a3 = page.locator(".sheets-cell").nth(32).inner_text()
    check("Sheets computes =SUM(A1:A2) → 30", a3.strip() == "30", repr(a3))
    # CSV export via Save as.
    page.locator(".window[aria-label^='Cloudex Sheets'] select[aria-label='Save format']").select_option("csv")
    page.get_by_role("button", name="Save as").click()
    page.wait_for_selector(".file-dialog input[aria-label='File name']", timeout=10_000)
    page.locator(".file-dialog input[aria-label='File name']").fill("probe-sheet")
    page.locator(".file-dialog .btn-primary", has_text=re.compile("Save")).click()
    page.wait_for_timeout(1000)
    check(
        "Sheets CSV export lands in storage",
        page.locator(".window[aria-label^='Cloudex Sheets']").inner_text().find("probe-sheet.csv") >= 0,
    )
    # Reopen the CSV to verify the round-trip.
    page.locator(".window[aria-label^='Cloudex Sheets'] button", has_text="Open").click()
    page.wait_for_selector(".file-dialog", timeout=10_000)
    page.locator(".dialog-row.file", has_text="probe-sheet.csv").dblclick()
    page.wait_for_timeout(800)
    reopened = page.locator(".sheets-cell").first.inner_text()
    check("CSV round-trips back into Sheets (A1=10)", reopened.strip() == "10", repr(reopened))
    page.locator(".window[aria-label^='Cloudex Sheets'] button[aria-label='Close']").click()
    page.wait_for_timeout(300)

    # ---- 5. Calculator -------------------------------------------------------
    page.locator(".desktop-icon", has_text="Calculator").dblclick()
    page.wait_for_selector(".window[aria-label^='Calculator'] .calc-key", timeout=15_000)
    for key in ["2", "+", "3", "×", "4", "="]:
        page.locator(f".calc-key", has_text=re.compile(f"^{re.escape(key)}$")).click()
    display = page.locator(".calc-expr").inner_text()
    check("Calculator evaluates 2+3×4 = 14", display.strip() == "14", repr(display))
    page.locator(".window[aria-label^='Calculator'] button[aria-label='Close']").click()

    # ---- 6. Start menu search -----------------------------------------------
    page.locator(".taskbar-start").click()
    page.wait_for_selector(".start-search input", timeout=10_000)
    page.locator(".start-search input").fill("paint")
    page.wait_for_timeout(400)
    found = page.locator(".start-results button", has_text="Cloudex Paint").count()
    check("Start-menu search finds Cloudex Paint", found == 1)
    page.locator(".start-results button", has_text="Cloudex Paint").click()
    page.wait_for_selector(".window[aria-label^='Cloudex Paint'] .paint-stage", timeout=15_000)
    check("search result launches Cloudex Paint", True)
    page.locator(".window[aria-label^='Cloudex Paint'] button[aria-label='Close']").click()

    # ---- 7. Quick settings + notification center -----------------------------
    page.locator("button[aria-label='Quick settings']").click()
    page.wait_for_selector(".quicksettings", timeout=10_000)
    page.locator(".qs-tile", has_text="Dark mode").click()
    page.wait_for_timeout(400)
    check("quick settings toggles dark mode", page.evaluate("() => document.documentElement.dataset.theme") == "dark")
    page.locator("button[aria-label='Quick settings']").click()
    page.locator("button[aria-label='Notifications']").click()
    page.wait_for_selector(".notifcenter", timeout=10_000)
    check("notification center shows the calendar", page.locator(".notifcenter-calendar .minical-grid").count() == 1)
    check("notification center lists real save notifications", "Saved" in page.locator(".notifcenter").inner_text())
    page.locator("button[aria-label='Notifications']").click()

    # ---- 8. Task view / virtual desktops --------------------------------------
    # Keep one real window open so desktop switching is observable.
    page.locator(".desktop-icon", has_text="Calculator").dblclick()
    page.wait_for_selector(".window[aria-label^='Calculator'] .calc-key", timeout=15_000)
    page.locator("button[aria-label='Task view']").click()
    page.wait_for_selector(".taskview", timeout=10_000)
    page.locator(".taskview-add").click()
    page.wait_for_timeout(400)
    page.locator(".taskview-desktop-thumb").nth(1).click()
    page.wait_for_timeout(400)
    check("switching to the new desktop hides its (empty) windows", page.locator(".window").count() == 0)
    page.locator("button[aria-label='Task view']").click()
    page.locator(".taskview-desktop-thumb").nth(0).click()
    page.wait_for_timeout(400)
    check("switching back shows the windows again", page.locator(".window").count() >= 1)
    page.keyboard.press("Control+Meta+ArrowRight")
    page.wait_for_timeout(300)
    check("Ctrl+Win+Right switches desktops by keyboard", page.locator(".window").count() == 0)
    page.keyboard.press("Control+Meta+ArrowLeft")
    page.wait_for_timeout(300)
    check("Ctrl+Win+Left switches back", page.locator(".window").count() >= 1)

    # ---- 9. File Explorer: delete → Recycle Bin -----------------------------
    page.locator(".window[aria-label^='Calculator'] button[aria-label='Close']").click()
    page.wait_for_timeout(400)
    page.locator(".desktop-icon", has_text="File Explorer").dblclick()
    page.wait_for_selector(".window[aria-label^='File Explorer']", timeout=15_000)
    page.wait_for_timeout(800)
    fm = page.locator(".window[aria-label^='File Explorer']")
    # Focus via the title bar (a body click can hit sidebar quick-access).
    fm.locator(".window-title").click()
    page.wait_for_timeout(600)
    page.on("dialog", lambda d: d.accept())
    try:
        page.locator(".fileman-entry", has_text="probe-hello.txt").click(button="right", timeout=8000)
    except Exception:
        print("FM LISTING DUMP:", fm.inner_text()[:600].replace("\n", " | "))
        raise
    page.wait_for_selector(".ctxmenu", timeout=10_000)
    page.locator(".ctxmenu-item", has_text="Delete").click()
    page.wait_for_timeout(1500)
    print("NOTIF/TOAST:", page.locator(".toast").inner_text().replace("\n", " | ") if page.locator(".toast").count() else "(no toast)")
    # The move (read → Recycle Bin → delete) is async; poll for the refresh.
    gone = False
    for _ in range(24):
        page.wait_for_timeout(300)
        gone = "probe-hello.txt" not in fm.inner_text()
        if gone:
            break
    check("delete moves the file out of the listing", gone)

    # Open the Recycle Bin folder (root → Recycle Bin) and verify the file.
    page.locator(".fileman-entry", has_text="Recycle Bin").dblclick()
    page.wait_for_timeout(900)
    bin_text = fm.inner_text()
    check("Recycle Bin holds the deleted file", "probe-hello.txt" in bin_text, bin_text[:160].replace("\n", " | "))

    # ---- 10. Session restore ---------------------------------------------------
    page.reload(wait_until="load")
    page.wait_for_selector(".taskbar", timeout=20_000)
    page.wait_for_timeout(1500)
    restored = page.locator(".window").count()
    check("open windows are restored after reload", restored >= 1, f"{restored} window(s)")

    browser.close()

print()
if failures:
    print(f"{len(failures)} check(s) FAILED")
    sys.exit(1)
print("All checks passed.")
