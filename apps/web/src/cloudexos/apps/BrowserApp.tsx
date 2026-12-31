/**
 * BrowserApp — a genuinely honest web browser window.
 *
 * An iframe browsing tool with a URL bar. Most public sites send
 * `X-Frame-Options: DENY` / `frame-ancestors` policies and will refuse to
 * render inside any embedded context — that is the web's security model,
 * not a Cloudex limitation. Sites that allow embedding (e.g. Wikipedia)
 * work. The app states this plainly instead of pretending to be a full
 * browser; nothing is proxied or rewritten.
 */
import { useState } from "react";

function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[\w-]+(\.[\w-]+)+/.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

const DEFAULT_URL = "https://en.wikipedia.org/wiki/Windows_7";

export function BrowserApp(): JSX.Element {
  const [address, setAddress] = useState(DEFAULT_URL);
  const [value, setValue] = useState(DEFAULT_URL);

  const go = (raw: string) => {
    const url = normalizeUrl(raw);
    if (!url) return;
    setAddress(url);
    setValue(url);
  };

  return (
    <div className="browserapp">
      <form
        className="browser-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          go(value);
        }}
      >
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Enter a URL — e.g. en.wikipedia.org"
          aria-label="Address"
          spellCheck={false}
        />
        <button className="btn btn-sm" type="submit">Go</button>
      </form>
      <div className="browser-frame">
        <iframe
          key={address}
          src={address}
          title="Browser"
          sandbox="allow-scripts allow-same-origin allow-forms"
          referrerPolicy="no-referrer"
        />
      </div>
      <footer className="browser-foot muted xsmall">
        Real iframe browsing. Many sites (Google, GitHub, Microsoft…) refuse to be embedded by any
        third party — you will see their refusal page instead of the site. That is the web's
        security model, not a broken feature.
      </footer>
    </div>
  );
}
