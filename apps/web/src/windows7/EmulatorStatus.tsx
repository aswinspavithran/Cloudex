/**
 * EmulatorStatus — browser capability report for the Windows 7 section.
 *
 * Reports what the emulator will use, and explains the one deliberate
 * non-feature: this page (and the whole main app) is intentionally NOT
 * cross-origin isolated so that Firebase sign-in popups keep working;
 * isolation is applied only to /emulator.html and the embedded host.
 */
import { useEffect, useState } from "react";
import { type CompatReport, detectCompat } from "../lib/compat";
import { formatBytes } from "../lib/format";

export function EmulatorStatus(): JSX.Element {
  const [report, setReport] = useState<CompatReport | null>(null);

  useEffect(() => {
    let alive = true;
    detectCompat().then((r) => {
      if (alive) setReport(r);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!report) {
    return (
      <section className="panel" aria-busy="true">
        <h2>Environment check</h2>
        <p className="muted">Detecting browser capabilities…</p>
      </section>
    );
  }

  const rows: Array<{ label: string; value: string; state: "ok" | "warn" | "info" }> = [
    {
      label: "Secure context (HTTPS)",
      value: report.secureContext ? "yes" : "no — emulator requires HTTPS",
      state: report.secureContext ? "ok" : "warn",
    },
    {
      label: "OPFS (virtual disk storage)",
      value: report.opfs ? "available" : "missing — disks cannot persist",
      state: report.opfs ? "ok" : "warn",
    },
    {
      label: "WebGPU (accelerated graphics)",
      value: report.webgpu ? "available" : "missing — VGA fallback will be used",
      state: report.webgpu ? "ok" : "info",
    },
    {
      label: "SharedArrayBuffer (this page)",
      value: report.sharedArrayBuffer ? "available" : "not on this page (by design)",
      state: "info",
    },
    {
      label: "Cross-origin isolation (this page)",
      value: report.crossOriginIsolated
        ? "active"
        : "off — enabled only on the emulator page so auth popups work",
      state: "info",
    },
    {
      label: "CPU threads",
      value: String(report.hardwareConcurrency),
      state: "info",
    },
    {
      label: "Approx. device memory",
      value: report.deviceMemoryGb !== null ? `${report.deviceMemoryGb} GiB` : "not reported",
      state: report.deviceMemoryGb !== null && report.deviceMemoryGb >= 4 ? "ok" : "info",
    },
    {
      label: "Browser storage used / quota",
      value:
        report.storageQuotaBytes !== null
          ? `${formatBytes(report.storageUsageBytes)} / ${formatBytes(report.storageQuotaBytes)}`
          : "not reported",
      state: "info",
    },
  ];

  return (
    <section className="panel" aria-label="Environment check">
      <h2>Environment check</h2>
      <table className="status-table">
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td>
                <span className={`state state-${row.state}`} aria-hidden="true" />
                {row.value}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        2 GiB of guest RAM plus the emulator needs roughly 3 GiB of free system memory — more for
        Windows 7. The machine runs entirely in this browser; no server does the work.
      </p>
    </section>
  );
}
