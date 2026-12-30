import { Link } from "react-router-dom";

export function HomePage(): JSX.Element {
  return (
    <div className="home">
      <section className="hero">
        <p className="eyebrow">Cloudex-OS</p>
        <h1>
          A genuine Windows 7 desktop,
          <br />
          running in your browser.
        </h1>
        <p className="lead">
          No remote servers. No software on your computer. A real x86-64 emulator — Rust compiled
          to WebAssembly, executing real firmware, real boot sectors, real operating systems — with
          your browser supplying the CPU, the memory and the disk.
        </p>
        <div className="hero-actions">
          <Link className="btn btn-primary btn-lg" to="/windows7">
            Open the Windows 7 section
          </Link>
          <a
            className="btn btn-lg"
            href="https://github.com/wilsonzlin/aero"
            target="_blank"
            rel="noreferrer"
          >
            The emulator behind this (Aero) ↗
          </a>
        </div>
      </section>

      <section className="card-grid">
        <div className="card">
          <h2>Genuine emulation</h2>
          <p>
            The machine is Aero: a full-system x86-64 emulator in Rust→WASM with BIOS, ACPI, PCI,
            IDE/AHCI, VGA/VBE and a WebGPU-accelerated graphics path. Its authors have booted a
            real Windows 7 SP1 x64 guest to an interactive desktop natively.
          </p>
        </div>
        <div className="card">
          <h2>Your browser is the computer</h2>
          <p>
            Guest RAM, virtual CPUs and virtual disks all live in this tab. Disks persist in your
            browser's private storage (OPFS), exportable at any time. Nothing is uploaded.
          </p>
        </div>
        <div className="card">
          <h2>Bring your own Windows</h2>
          <p>
            Cloudex-OS ships no Microsoft files. You select a legally obtained Windows 7 SP1 ISO;
            it is validated locally (ISO 9660 + El Torito + installer payload) before use.
          </p>
        </div>
        <div className="card">
          <h2>Honest status</h2>
          <p>
            Browser boot of the Windows 7 desktop is the goal and is not there yet. What works, what
            is proven, and what remains is documented in full — no mock desktops, no screenshots.
          </p>
        </div>
      </section>

      <section className="panel">
        <h2>How it works</h2>
        <ol className="steps">
          <li>Sign in (or run in local mode without a Firebase project).</li>
          <li>Open the Windows 7 section and configure RAM and disks.</li>
          <li>
            Press <strong>Start Windows 7</strong> — the isolated emulator page opens with your
            settings applied to the real machine.
          </li>
          <li>Interact through keyboard and mouse; scanout renders to canvas.</li>
          <li>Your virtual disk persists in browser storage — export it to back it up.</li>
        </ol>
      </section>
    </div>
  );
}
