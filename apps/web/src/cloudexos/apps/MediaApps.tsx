/**
 * Cloudex Video Player — plays browser-decodable video.
 *
 * MP4 (H.264/AAC), WebM and OGV play wherever Chromium ships the codecs;
 * anything the browser cannot decode is reported honestly, never faked.
 * Playlists, seek, volume, playback speed, fullscreen, SRT/VTT subtitles
 * and real file information.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { openFileDialog } from "../fileDialogs";
import { readSharedFile } from "../../shared/storage/sharedStore";
import { notify } from "../notifications";

interface Track { name: string; url: string; kind: "video" | "audio"; size: number; type: string }

export function VideoPlayerApp({ uid, openPath }: AppProps): JSX.Element {
  const [playlist, setPlaylist] = useState<Track[]>([]);
  const [current, setCurrent] = useState(0);
  const [rate, setRate] = useState(1);
  const [info, setInfo] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const addFile = useCallback(async (path: string | null): Promise<Track | null> => {
    if (!path) return null;
    const bytes = await readSharedFile(uid, path);
    const name = path.split("/").pop() ?? path;
    const type = /\.(mp4|m4v)$/i.test(name) ? "video/mp4" : /\.webm$/i.test(name) ? "video/webm" : /\.ogv$/i.test(name) ? "video/ogg" : /\.mov$/i.test(name) ? "video/quicktime" : "video/mp4";
    return { name, url: URL.createObjectURL(new Blob([bytes as BlobPart], { type })), kind: "video", size: bytes.byteLength, type };
  }, [uid]);

  const pickVideos = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Cloudex Video Player — Open", exts: ["mp4", "webm", "ogv", "mov"] });
    const track = await addFile(path);
    if (track) setPlaylist((prev) => [...prev, track]);
  }, [addFile]);

  const loadSubtitles = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Load subtitles", exts: ["srt", "vtt"] });
    if (!path) return;
    const raw = new TextDecoder().decode(await readSharedFile(uid, path));
    const vtt = path.endsWith(".vtt") ? raw : srtToVtt(raw);
    const blob = new Blob([vtt], { type: "text/vtt" });
    const url = URL.createObjectURL(blob);
    const video = videoRef.current;
    if (!video) return;
    // Replace existing text tracks.
    for (const t of [...video.querySelectorAll("track")]) t.remove();
    const trackEl = document.createElement("track");
    trackEl.kind = "subtitles";
    trackEl.label = path.split("/").pop() ?? "Subtitles";
    trackEl.src = url;
    trackEl.default = true;
    video.appendChild(trackEl);
    const added = video.textTracks[video.textTracks.length - 1];
    if (added) added.mode = "showing";
    notify("Cloudex Video Player", `Subtitles loaded (${path.split("/").pop()})`);
  }, [uid]);

  useEffect(() => {
    if (openPath) {
      void (async () => {
        const track = await addFile(openPath);
        if (track) setPlaylist((prev) => [...prev, track]);
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  const active = playlist[current];
  useEffect(() => {
    setInfo(null);
  }, [current]);

  return (
    <div className="mediaplayer">
      <div className="writer-toolbar" role="toolbar" aria-label="Video player">
        <button className="btn btn-sm" type="button" onClick={() => void pickVideos()}>+ Add video</button>
        <button className="btn btn-sm" type="button" onClick={() => void loadSubtitles()} disabled={!active}>CC Subtitles</button>
        <label className="small">
          Speed
          <select value={rate} onChange={(e) => { setRate(Number(e.target.value)); if (videoRef.current) videoRef.current.playbackRate = Number(e.target.value); }} aria-label="Playback speed">
            {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
          </select>
        </label>
        <button className="btn btn-sm" type="button" onClick={() => void videoRef.current?.requestFullscreen?.()} disabled={!active}>⛶ Fullscreen</button>
        {info ? <span className="muted xsmall">{info}</span> : null}
      </div>
      {active ? (
        <video
          ref={videoRef}
          key={active.url}
          className="mediaplayer-video"
          src={active.url}
          controls
          playsInline
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            setInfo(`${v.videoWidth}×${v.videoHeight} · ${v.duration.toFixed(1)}s · ${active.type} · ${(active.size / 1048576).toFixed(1)} MB`);
          }}
          onError={() => notify("Cloudex Video Player", `This browser cannot decode “${active.name}” — try MP4 (H.264/AAC) or WebM.`)}
          onEnded={() => setCurrent((i) => (i + 1 < playlist.length ? i + 1 : i))}
        />
      ) : (
        <div className="pdfreader-empty">
          <p>Add a video from Cloudex Shared storage.</p>
          <p className="muted small">MP4 · WebM · OGV — the browser's own codecs; nothing is transcoded, so unsupported files are reported, not faked.</p>
        </div>
      )}
      {playlist.length > 0 ? (
        <ul className="mediaplayer-playlist">
          {playlist.map((t, i) => (
            <li key={t.url} className={i === current ? "active" : ""}>
              <button type="button" className="link" onClick={() => setCurrent(i)}>{t.name}</button>
              <button type="button" className="link" aria-label={`Remove ${t.name}`} onClick={() => { setPlaylist((prev) => prev.filter((_, j) => j !== i)); setCurrent((c) => Math.max(0, c - (i <= c ? 1 : 0))); }}>✕</button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Convert SubRip (SRT) subtitles to WebVTT for the track element. */
export function srtToVtt(srt: string): string {
  const body = srt
    .replace(/\r/g, "")
    .replace(/^(\d+)\s*$/gm, "") // indexes
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT\n\n${body.trim()}\n`;
}

// ---------------------------------------------------------------------------
// Cloudex Music Player
// ---------------------------------------------------------------------------

/**
 * Cloudex Music Player — browser-decodable audio with a real playlist,
 * volume, shuffle and repeat. MP3/WAV/OGG/AAC decode in Chromium; FLAC and
 * others play only when the browser supports them (reported, not faked).
 */
export function MusicPlayerApp({ uid }: AppProps): JSX.Element {
  const [playlist, setPlaylist] = useState<Track[]>([]);
  const [current, setCurrent] = useState(0);
  const [volume, setVolume] = useState(1);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<"off" | "one" | "all">("off");
  const [info, setInfo] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const addFiles = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Cloudex Music Player — Open", exts: ["mp3", "wav", "ogg", "oga", "aac", "m4a", "flac"] });
    if (!path) return;
    const bytes = await readSharedFile(uid, path);
    const name = path.split("/").pop() ?? path;
    const type = /\.mp3$/i.test(name) ? "audio/mpeg" : /\.wav$/i.test(name) ? "audio/wav" : /\.o(ga|gg)$/i.test(name) ? "audio/ogg" : /\.aac$/i.test(name) ? "audio/aac" : /\.m4a$/i.test(name) ? "audio/mp4" : /\.flac$/i.test(name) ? "audio/flac" : "audio/mpeg";
    setPlaylist((prev) => [...prev, { name, url: URL.createObjectURL(new Blob([bytes as BlobPart], { type })), kind: "audio", size: bytes.byteLength, type }]);
  }, [uid]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume, current]);

  const next = useCallback(() => {
    if (!playlist.length) return;
    if (repeat === "one") {
      audioRef.current?.play();
      return;
    }
    if (shuffle) {
      setCurrent(Math.floor(Math.random() * playlist.length));
      return;
    }
    setCurrent((i) => {
      if (i + 1 < playlist.length) return i + 1;
      if (repeat === "all") return 0;
      return i;
    });
  }, [playlist.length, repeat, shuffle]);

  const active = playlist[current];

  return (
    <div className="mediaplayer music">
      <div className="writer-toolbar" role="toolbar" aria-label="Music player">
        <button className="btn btn-sm" type="button" onClick={() => void addFiles()}>+ Add audio</button>
        <button className="btn btn-sm" type="button" onClick={() => { const a = audioRef.current; if (!a) return; if (a.paused) void a.play(); else a.pause(); }} disabled={!active}>⏯ Play/Pause</button>
        <button className="btn btn-sm" type="button" onClick={() => { setCurrent((i) => (i > 0 ? i - 1 : playlist.length - 1)); }} disabled={!active}>⏮</button>
        <button className="btn btn-sm" type="button" onClick={() => void next()} disabled={!active}>⏭</button>
        <label className="small">Vol <input type="range" min={0} max={1} step={0.05} value={volume} onChange={(e) => { setVolume(Number(e.target.value)); if (audioRef.current) audioRef.current.volume = Number(e.target.value); }} aria-label="Volume" /></label>
        <button className={`btn btn-sm ${shuffle ? "btn-primary" : ""}`} type="button" onClick={() => setShuffle((s) => !s)} aria-pressed={shuffle}>🔀 Shuffle</button>
        <label className="small">
          Repeat
          <select value={repeat} onChange={(e) => setRepeat(e.target.value as "off" | "one" | "all")} aria-label="Repeat mode">
            <option value="off">Off</option>
            <option value="one">One</option>
            <option value="all">All</option>
          </select>
        </label>
      </div>
      {active ? (
        <>
          <div className="music-now">
            <div className="music-disc" aria-hidden="true">♪</div>
            <div>
              <strong>{active.name}</strong>
              <p className="muted xsmall">{active.type} · {(active.size / 1048576).toFixed(2)} MB{info ? ` · ${info}` : ""}</p>
            </div>
          </div>
          <audio
            ref={audioRef}
            key={active.url}
            src={active.url}
            controls
            onLoadedMetadata={(e) => setInfo(`${e.currentTarget.duration.toFixed(1)}s`)}
            onEnded={next}
            onError={() => notify("Cloudex Music Player", `This browser cannot decode “${active.name}”.`)}
          />
        </>
      ) : (
        <div className="pdfreader-empty">
          <p>Add audio files from Cloudex Shared storage.</p>
          <p className="muted small">MP3 · WAV · OGG · AAC play in Chromium; FLAC when the browser supports it. Nothing is transcoded.</p>
        </div>
      )}
      {playlist.length > 0 ? (
        <ul className="mediaplayer-playlist">
          {playlist.map((t, i) => (
            <li key={t.url} className={i === current ? "active" : ""}>
              <button type="button" className="link" onClick={() => setCurrent(i)}>{t.name}</button>
              <button type="button" className="link" aria-label={`Remove ${t.name}`} onClick={() => { setPlaylist((prev) => prev.filter((_, j) => j !== i)); setCurrent((c) => Math.max(0, c - (i <= c ? 1 : 0))); }}>✕</button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
