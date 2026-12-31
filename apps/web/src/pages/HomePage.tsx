import { Link } from "react-router-dom";
import { useAuth } from "../lib/firebase";

export function HomePage(): JSX.Element {
  const { user, configured } = useAuth();
  const signedIn = !!user || !configured;

  return (
    <div className="home">
      <section className="hero">
        <p className="eyebrow">Cloudex-OS</p>
        <h1>
          Two operating systems,
          <br />
          one browser, one shared folder.
        </h1>
        <p className="lead">
          No remote servers. No software on your computer. A real x86-64 emulator — Rust compiled
          to WebAssembly, executing real firmware, real boot sectors, real operating systems — with
          your browser supplying the CPU, the memory and the disk. Sign in, pick an OS from the
          Boot Center, and your files follow you between them.
        </p>
        <div className="hero-actions">
          {signedIn ? (
            <Link className="btn btn-primary btn-lg" to="/boot-center">
              Open the Boot Center
            </Link>
          ) : (
            <Link className="btn btn-primary btn-lg" to="/login">
              Sign in to get started
            </Link>
          )}
          <a
            className="btn btn-lg"
            href="https://github.com/aswinspavithran/Cloudex"
            target="_blank"
            rel="noreferrer"
          >
            Source on GitHub ↗
          </a>
        </div>
      </section>

      <section className="card-grid">
        <div className="card">
          <h2>Cloudex OS</h2>
          <p>
            A fast, browser-native desktop: file manager, notepad, browser and settings over your
            personal <strong>Cloudex Shared</strong> folder — the exact same files you see inside
            Windows 7, on a real second hard disk in the emulator.
          </p>
        </div>
        <div className="card">
          <h2>Windows 7, genuinely emulated</h2>
          <p>
            The machine is Aero: a full-system x86-64 emulator in Rust→WASM with BIOS, ACPI, PCI,
            IDE/AHCI, VGA/VBE and a WebGPU-accelerated graphics path. Bring your own legally
            obtained Windows 7 SP1 ISO — it is validated locally before use; Cloudex-OS ships no
            Microsoft files.
          </p>
        </div>
        <div className="card">
          <h2>Your browser is the computer</h2>
          <p>
            Guest RAM, virtual CPUs and virtual disks all live in this tab. Disks persist in your
            browser's private storage (OPFS) per account, exportable at any time. Nothing is
            uploaded, and accounts never share disks.
          </p>
        </div>
        <div className="card">
          <h2>Honest status</h2>
          <p>
            What works, what is proven, and what remains is documented in full — no mock desktops,
            no fake progress bars, no screenshots of things that do not run.
          </p>
        </div>
      </section>

      <section className="panel">
        <h2>How it works</h2>
        <ol className="steps">
          <li>Sign in (or run in local mode without a Firebase project).</li>
          <li>The Boot Center opens — pick Cloudex OS, or set up Windows 7 with your ISO.</li>
          <li>
            Windows setup runs inside the emulator, on a per-account virtual disk that keeps every
            write across refreshes.
          </li>
          <li>
            Your Cloudex Shared folder appears inside Windows as a second hard disk — create, edit
            and delete files on either side.
          </li>
          <li>Switch operating systems from the start menu without signing out; sessions persist.</li>
        </ol>
      </section>
    </div>
  );
}
