/**
 * EmulatorSettings — virtual machine configuration form.
 *
 * Every setting maps 1:1 onto a locked URL override that the embedded Aero
 * host understands (`?mem=`, `?vram=`, `?vm=`, `?webgpu=`, `?log=`, `?disk=`
 * — parsed upstream by apps/web/src/config/aero_config.ts), so what you set
 * here is genuinely what the emulator boots with.
 */
import type { DiskImageInfo } from "./storage/diskStore";
import {
  RAM_PRESETS_MIB,
  VRAM_PRESETS_MIB,
  type LogLevel,
  type Windows7Settings,
} from "./settings";

export interface EmulatorSettingsProps {
  settings: Windows7Settings;
  onChange: (next: Windows7Settings) => void;
  disks: DiskImageInfo[];
}

export function EmulatorSettings({ settings, onChange, disks }: EmulatorSettingsProps): JSX.Element {
  const patch = (part: Partial<Windows7Settings>) => onChange({ ...settings, ...part });

  return (
    <section className="panel" aria-label="Virtual machine settings">
      <h2>Virtual machine settings</h2>

      <div className="form-grid">
        <label>
          Guest RAM
          <select
            value={settings.ramMib}
            onChange={(e) => patch({ ramMib: Number(e.target.value) })}
          >
            {RAM_PRESETS_MIB.map((mib) => (
              <option key={mib} value={mib}>
                {mib >= 1024 ? `${mib / 1024} GiB` : `${mib} MiB`}
                {mib < 2048 ? " (tight for Windows 7)" : mib >= 2048 ? " (recommended)" : ""}
              </option>
            ))}
          </select>
        </label>

        <label>
          Video memory (AeroGPU BAR1)
          <select
            value={settings.vramMib}
            onChange={(e) => patch({ vramMib: Number(e.target.value) })}
          >
            {VRAM_PRESETS_MIB.map((mib) => (
              <option key={mib} value={mib}>
                {mib} MiB
              </option>
            ))}
          </select>
        </label>

        <label>
          Machine runtime
          <select
            value={settings.vmRuntime}
            onChange={(e) => patch({ vmRuntime: e.target.value as Windows7Settings["vmRuntime"] })}
          >
            <option value="machine">
              Canonical machine (full-system — required for Windows 7 storage)
            </option>
            <option value="legacy">Legacy CPU-worker runtime (debug)</option>
          </select>
        </label>

        <label>
          Log level
          <select
            value={settings.logLevel}
            onChange={(e) => patch({ logLevel: e.target.value as LogLevel })}
          >
            {(["error", "warn", "info", "debug", "trace"] as const).map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </select>
        </label>

        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings.enableWebGPU}
            onChange={(e) => patch({ enableWebGPU: e.target.checked })}
          />
          WebGPU graphics path (uncheck for VGA-only)
        </label>

        <label>
          Boot disk (OPFS images/)
          <select
            value={settings.diskName ?? ""}
            onChange={(e) => patch({ diskName: e.target.value || null })}
          >
            <option value="">(none — boot a synthetic sector)</option>
            {disks.map((disk) => (
              <option key={disk.name} value={disk.name}>
                {disk.name} ({(disk.sizeBytes / 1024 / 1024 / 1024).toFixed(1)} GiB)
              </option>
            ))}
          </select>
        </label>
      </div>

      <p className="muted small">
        Settings are stored in your browser and applied to the embedded Aero host through its
        locked URL configuration surface (<code>?mem=</code>, <code>?vram=</code>, <code>?vm=</code>
        , <code>?webgpu=</code>, <code>?log=</code>, <code>?disk=</code>).
      </p>
    </section>
  );
}
