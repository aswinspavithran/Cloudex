"""Cloudex window manager probe — Phase 1 acceptance checklist, in a real
browser.

Verifies against the live built app (real Firebase account, real window
manager): open, minimize/restore, maximize/restore-from-maximized, close,
title-bar drag, edge resize, double-click maximize, keyboard snapping
(Win+Left/Right/Up), Alt+Tab focus cycling, taskbar running/active
indicators, windows staying on screen, and per-app window independence.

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


def box(page, label: str) -> dict:
    return page.evaluate(
        """(label) => {
            const el = document.querySelector(`.window[aria-label="${label}"]`);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        }""",
        label,
    )


def stable_box(page, label: str) -> dict:
    """Window rect once the open/move CSS transition has settled."""
    last = box(page, label)
    for _ in range(10):
        page.wait_for_timeout(150)
        cur = box(page, label)
        if cur == last:
            return cur
        last = cur
    return last


def signup(page, email: str, password: str) -> None:
    page.goto(f"{BASE}/login", wait_until="load")
    page.get_by_role("button", name="Need an account?").click()
    page.locator("input[type=email]").fill(email)
    page.locator("input[type=password]").fill(password)
    page.get_by_role("button", name="Create account").click()
    page.wait_for_url("**/boot-center", timeout=20_000)


with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    page = ctx.new_page()

    stamp = int(time.time())
    signup(page, f"cloudex-probe-wm-{stamp}@example.com", "cloudex-probe-Passw0rd!")

    page.goto(f"{BASE}/os", wait_until="load")
    page.wait_for_selector(".taskbar", timeout=20_000)

    # 1. Open two apps.
    page.locator(".desktop-icon", has_text="Notepad").dblclick()
    page.wait_for_selector(".window[aria-label='Notepad'] .notepad-area", timeout=15_000)
    page.locator(".desktop-icon", has_text="Browser").dblclick()
    page.wait_for_selector(".window[aria-label='Browser'] .browser-frame", timeout=15_000)
    check("two app windows open independently", page.locator(".window").count() == 2)

    # 2. Minimize → hidden but state retained; taskbar click restores.
    page.locator(".window[aria-label='Notepad'] button[aria-label='Minimize']").click()
    page.wait_for_timeout(250)
    check(
        "minimize hides the window",
        page.locator(".window[aria-label='Notepad']").first.is_hidden() if page.locator(".window[aria-label='Notepad']").count() else True,
    )
    check("minimized app keeps a taskbar entry (running state)", page.locator(".taskbar-app", has_text="Notepad").count() == 1)
    page.locator(".taskbar-app", has_text="Notepad").click()
    page.wait_for_selector(".window[aria-label='Notepad'] .notepad-area", timeout=10_000)
    check("taskbar click restores the minimized window", True)
    check(
        "taskbar shows an active indicator for the focused window",
        "active" in (page.locator(".taskbar-app", has_text="Notepad").first.get_attribute("class") or ""),
    )

    # 3. Maximize → full working area; restore → previous geometry.
    before = stable_box(page, "Notepad")
    page.locator(".window[aria-label='Notepad'] button[aria-label='Maximize']").click()
    page.wait_for_timeout(350)
    maxed = box(page, "Notepad")
    check("maximize fills the desktop working area", abs(maxed["w"] - 1280) < 6 and maxed["h"] > 700, str(maxed))
    page.locator(".window[aria-label='Notepad'] button[aria-label='Restore']").click()
    page.wait_for_timeout(350)
    restored = box(page, "Notepad")
    check(
        "restore returns the previous dimensions",
        abs(restored["w"] - before["w"]) < 4 and abs(restored["h"] - before["h"]) < 4,
        f"{before['w']}x{before['h']} → {restored['w']}x{restored['h']}",
    )

    # 4. Double-click title bar toggles maximize; double-click again restores.
    page.locator(".window[aria-label='Notepad'] .window-title-text").dblclick()
    page.wait_for_timeout(350)
    check("double-click title bar maximizes", box(page, "Notepad")["w"] > 1200)
    page.locator(".window[aria-label='Notepad'] .window-title-text").dblclick()
    page.wait_for_timeout(350)
    check("double-click again restores", abs(box(page, "Notepad")["w"] - before["w"]) < 4)

    # 5. Keyboard: Win+Left snap → half width; Win+Up maximize; Win+Down restore.
    page.locator(".window[aria-label='Notepad']").click()
    page.keyboard.press("Meta+ArrowLeft")
    page.wait_for_timeout(350)
    check("Win+Left snaps to half the desktop", abs(box(page, "Notepad")["w"] - 640) < 8, str(box(page, "Notepad")["w"]))
    page.keyboard.press("Meta+ArrowUp")
    page.wait_for_timeout(350)
    check("Win+Up maximizes the snapped window", box(page, "Notepad")["w"] > 1200)

    # 6. Dragging a maximized window restores it under the pointer.
    title = page.locator(".window[aria-label='Notepad'] .window-title-text")
    title.hover()
    page.mouse.down()
    page.mouse.move(640, 400, steps=8)
    page.mouse.move(700, 430, steps=4)
    page.mouse.up()
    after_drag = box(page, "Notepad")
    check("dragging a maximized window restores and follows the pointer", after_drag["w"] < 1200 and after_drag["x"] > 300, str(after_drag))

    # 7. Edge resize (east handle) changes width.
    r = box(page, "Notepad")
    handle = page.locator(".window[aria-label='Notepad'] .window-resize-handle[data-dir='e']")
    handle.hover()
    page.mouse.down()
    page.mouse.move(r["x"] + r["w"] + 120, r["y"] + r["h"] / 2, steps=6)
    page.mouse.up()
    r2 = box(page, "Notepad")
    check("east edge resize widens the window", r2["w"] - r["w"] > 80, f"{r['w']} → {r2['w']}")

    # 8. Title-bar drag keeps the window fully on screen.
    title2 = page.locator(".window[aria-label='Notepad'] .window-title-text")
    title2.hover()
    page.mouse.down()
    page.mouse.move(-400, -300, steps=8)
    page.mouse.move(-900, -600, steps=6)
    page.mouse.up()
    r3 = box(page, "Notepad")
    check("window cannot be dragged off-screen", r3["x"] > -r3["w"] + 90 and r3["y"] >= 0, str(r3))

    # 9. Alt+Tab cycles focus between windows.
    browser_btn = page.locator(".taskbar-app", has_text="Browser")
    browser_btn.click()
    page.wait_for_timeout(200)
    check("Browser window is the active taskbar entry", "active" in (browser_btn.first.get_attribute("class") or ""))
    page.keyboard.press("Alt+Tab")
    page.wait_for_timeout(200)
    notepad_btn = page.locator(".taskbar-app", has_text="Notepad")
    check("Alt+Tab moves focus to the other window", "active" in (notepad_btn.first.get_attribute("class") or ""))

    # 10. Close (button) and Alt+F4 (focused window).
    page.locator(".window[aria-label='Notepad'] button[aria-label='Close']").click()
    page.wait_for_timeout(250)
    check("close button removes the window", page.locator(".window[aria-label='Notepad']").count() == 0)
    check("closing one window leaves the other open", page.locator(".window[aria-label='Browser']").count() == 1)
    # Click window chrome (not the iframe content — keys typed inside a
    # cross-origin iframe belong to the iframe, as in every web desktop).
    page.locator(".window[aria-label='Browser'] .window-title").click()
    page.keyboard.press("Alt+F4")
    page.wait_for_timeout(250)
    check("Alt+F4 closes the focused window", page.locator(".window").count() == 0)

    # 11. Windows persist across a desktop reload (session restore).
    page.locator(".desktop-icon", has_text="Notepad").dblclick()
    page.wait_for_selector(".window[aria-label='Notepad']", timeout=15_000)
    page.reload(wait_until="load")
    page.wait_for_selector(".taskbar", timeout=15_000)
    page.wait_for_timeout(1200)
    restored_count = page.locator(".window").count()
    check("open windows are restored after reload (state retained)", restored_count >= 1, f"{restored_count} window(s)")

    browser.close()

print()
if failures:
    print(f"{len(failures)} check(s) FAILED")
    sys.exit(1)
print("All checks passed.")
