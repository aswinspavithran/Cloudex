/**
 * Cloudex App Store — the honest catalog.
 *
 * Every Cloudex application, its category and description, with real
 * Launch and Pin actions. All apps here are built-in and already available
 * (the store says so instead of pretending to download); "pin" manages the
 * Start menu, a real preference.
 */
import { useMemo, useState } from "react";
import { APPS } from "../appRegistry";
import type { DesktopAppId } from "../fileFormats";
import { launchApp } from "../shellApi";
import { startPinPrefs, toggleStartPin } from "./startPins";

const CATEGORIES = ["All", "Productivity", "Media", "Tools", "System", "Internet"] as const;

export function AppStoreApp(): JSX.Element {
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>("All");
  const [query, setQuery] = useState("");
  const [pins, setPins] = useState<DesktopAppId[]>(() => startPinPrefs());

  const apps = useMemo(() => {
    return APPS.filter(
      (a) =>
        (category === "All" || a.category === category) &&
        (!query.trim() ||
          a.name.toLowerCase().includes(query.toLowerCase()) ||
          a.description.toLowerCase().includes(query.toLowerCase()) ||
          a.keywords.some((k) => k.includes(query.toLowerCase()))),
    );
  }, [category, query]);

  const flip = (id: DesktopAppId): void => {
    toggleStartPin(id);
    setPins(startPinPrefs());
  };

  return (
    <div className="appstore">
      <header className="appstore-head">
        <h2>Cloudex App Store</h2>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search apps…" aria-label="Search apps" />
      </header>
      <nav className="appstore-cats" aria-label="Categories">
        {CATEGORIES.map((c) => (
          <button key={c} type="button" className={`btn btn-sm ${category === c ? "btn-primary" : ""}`} onClick={() => setCategory(c)} aria-pressed={category === c}>
            {c}
          </button>
        ))}
      </nav>
      <div className="appstore-grid">
        {apps.map((app) => (
          <article key={app.id} className="appstore-card">
            <h3>{app.name}</h3>
            <p className="muted small">{app.description}</p>
            <p className="xsmall muted">Built-in · {app.category}</p>
            <div>
              <button className="btn btn-sm btn-primary" type="button" onClick={() => launchApp(app.id)}>Open</button>
              <button className="btn btn-sm" type="button" onClick={() => flip(app.id)}>
                {pins.includes(app.id) ? "Unpin from Start" : "Pin to Start"}
              </button>
            </div>
          </article>
        ))}
        {!apps.length ? <p className="muted small">No apps match that search.</p> : null}
      </div>
      <p className="muted xsmall appstore-note">
        Every Cloudex app is built in and already installed — the store shows the real catalog instead of fake download buttons.
        Pinning changes your Start menu (a real, saved preference). Third-party app installation is not implemented.
      </p>
    </div>
  );
}
