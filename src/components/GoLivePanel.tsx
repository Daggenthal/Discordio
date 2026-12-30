import { ButtonItem, DialogButton, Focusable, PanelSectionRow, ToggleField } from "@decky/ui";
import { ColorButton } from "./ColorButton";
import { ChoiceSlider } from "./ChoiceSlider";
import { logSlider } from "../lib/diag";
import { call, toaster } from "@decky/api";
import { useEffect, useState } from "react";
import { FaVideo, FaStop } from "react-icons/fa";
import { useDeckcordState } from "../hooks/useDeckcordState";

type StreamSettings = { resolution: string; fps: number; encoder?: string; game_audio_only?: boolean };
type StreamStatus = {
  stream?: { running?: boolean; preset?: string; encoder?: string; audio_mode?: string; frames?: number } | null;
  hw_encoders?: string[];
};
type Limits = {
  plan: string;
  max_height: number | null; // null = source / no cap
  max_fps: number;
  reason: string;
  boost_level: number;
  error?: string;
};

const RESOLUTIONS: { data: string; label: string; short: string; height: number | null }[] = [
  { data: "480", label: "480p", short: "480", height: 480 },
  { data: "720", label: "720p", short: "720", height: 720 },
  { data: "1080", label: "1080p", short: "1080", height: 1080 },
  { data: "1440", label: "1440p", short: "1440", height: 1440 },
  { data: "2160", label: "4K (2160p)", short: "4K", height: 2160 },
  { data: "source", label: "Source", short: "Src", height: null },
];

const FRAME_RATES = [5, 10, 15, 24, 30, 45, 60];
const ENCODERS = [
  { value: "auto", short: "Auto", label: "Auto (GPU preferred)" },
  { value: "gpu", short: "GPU", label: "GPU hardware" },
  { value: "cpu", short: "CPU", label: "CPU (VP8 software)" },
];

const overRes = (h: number | null, lim: Limits | null) =>
  !!lim && !lim.error && lim.max_height !== null && (h === null || h > lim.max_height);
const overFps = (fps: number, lim: Limits | null) => !!lim && !lim.error && fps > lim.max_fps;

const describe = (lim: Limits) => {
  const res = lim.max_height === null ? "source resolution" : `${lim.max_height}p`;
  return `${res} at ${lim.max_fps} fps`;
};

// Resolution and frame rate for Go Live, with what your account allows.
// Shown in the Call section and in Settings.
// Discord's Nitro pink, for anything Nitro unlocks.
const NITRO = "linear-gradient(90deg, #ff73fa, #b473f5)";
export const NitroBadge = ({ text = "NITRO" }: { text?: string }) => (
  <span
    style={{
      background: NITRO, color: "#fff", borderRadius: 4, padding: "1px 6px", fontSize: 10,
      fontWeight: 800, letterSpacing: 0.4, whiteSpace: "nowrap",
    }}
  >
    ✦ {text}
  </span>
);

const hasNitro = (lim: Limits | null) => !!lim && !lim.error && lim.max_height === null;

// Resolution and frame rate for Go Live, with what your account allows.
// Shown in Settings, and when you press Go Live.
export function StreamQualityPanel() {
  const [settings, setSettings] = useState<StreamSettings>({
    resolution: "720", fps: 30, encoder: "auto", game_audio_only: true,
  });
  const [limits, setLimits] = useState<Limits | null>(null);
  useEffect(() => {
    call<[], StreamSettings>("get_stream_settings").then((s) => s && setSettings(s)).catch(() => {});
    call<[], Limits>("get_stream_limits")
      .then(async (lim) => {
        setLimits(lim);
        // With Nitro, start from what Nitro allows (once, and never over a
        // choice you've made yourself).
        if (hasNitro(lim)) {
          const s = await call<[], StreamSettings | null>("apply_nitro_default").catch(() => null);
          if (s) setSettings(s);
        }
      })
      .catch(() => {});
  }, []);
  const save = async (resolution?: string, fps?: number, encoder?: string, gameAudioOnly?: boolean) => {
    setSettings((old) => ({
      ...old,
      ...(resolution ? { resolution } : {}),
      ...(fps ? { fps } : {}),
      ...(encoder ? { encoder } : {}),
      ...(gameAudioOnly !== undefined ? { game_audio_only: gameAudioOnly } : {}),
    }));
    const label = resolution ? "Resolution" : fps ? "Frame rate" : encoder ? "Encoder" : "Game audio only";
    try {
      const s = await call<[string | null, number | null, string | null, boolean | null], StreamSettings>(
        "set_stream_settings",
        resolution ?? null,
        fps ?? null,
        encoder ?? null,
        gameAudioOnly ?? null,
      );
      logSlider(label, `saved; backend now has ${s?.resolution} @ ${s?.fps}, enc=${s?.encoder}, game_only=${s?.game_audio_only}`);
      if (s) setSettings(s);
    } catch (e) {
      logSlider(label, `save failed: ${e}`);
    }
  };
  const selected = RESOLUTIONS.find((r) => r.data === settings.resolution) ?? RESOLUTIONS[1];
  const resLocked = overRes(selected.height, limits);
  const fpsLocked = overFps(settings.fps, limits);
  const nitro = hasNitro(limits);
  const lockedNote = (locked: boolean) =>
    locked ? (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <NitroBadge text="NITRO ONLY" />
        <span style={{ color: "#f0b232" }}>Discord will lower this to {limits ? describe(limits) : "your limit"}</span>
      </span>
    ) : undefined;
  return (
    <>
      {limits && !limits.error && (
        <PanelSectionRow>
          <div style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {nitro ? (
              <>
                <NitroBadge /> <span>Every stream quality unlocked</span>
              </>
            ) : (
              <span style={{ opacity: 0.8 }}>
                {limits.reason}: up to {describe(limits)}. Options marked ✦ need <NitroBadge />
              </span>
            )}
          </div>
        </PanelSectionRow>
      )}
      <PanelSectionRow>
        <ChoiceSlider
          label="Resolution"
          description={lockedNote(resLocked)}
          choices={RESOLUTIONS.map((r) => ({
            value: r.data,
            short: overRes(r.height, limits) ? `${r.short}✦` : r.short,
            label: r.label,
          }))}
          value={settings.resolution}
          onChange={(v) => save(v, undefined)}
        />
      </PanelSectionRow>
      <PanelSectionRow>
        <ChoiceSlider
          label="Frame rate"
          description={lockedNote(fpsLocked)}
          choices={FRAME_RATES.map((f) => ({
            value: f,
            short: overFps(f, limits) ? `${f}✦` : String(f),
            label: `${f} fps`,
          }))}
          value={settings.fps}
          onChange={(v) => save(undefined, v)}
        />
      </PanelSectionRow>
      <PanelSectionRow>
        <ChoiceSlider
          label="Video encoder"
          description="GPU encoding keeps game FPS high and automatically falls back to CPU if unsupported"
          choices={ENCODERS}
          value={settings.encoder ?? "auto"}
          onChange={(v) => save(undefined, undefined, v)}
        />
      </PanelSectionRow>
      <PanelSectionRow>
        <ToggleField
          label="Game Audio Only (No Echo)"
          description="Stream game audio without echoing Discord voices back to people in your call"
          checked={settings.game_audio_only !== false}
          onChange={(v) => save(undefined, undefined, undefined, v)}
        />
      </PanelSectionRow>
    </>
  );
}

export function GoLivePanel({ inCall }: { inCall?: boolean } = {}) {
  const state = useDeckcordState();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [liveInfo, setLiveInfo] = useState<StreamStatus | null>(null);

  const inVoice = inCall ?? (state?.vc && Object.keys(state.vc).length > 0);
  const live = !!state?.me?.is_live;

  useEffect(() => {
    if (!live) {
      setLiveInfo(null);
      return;
    }
    let alive = true;
    const poll = () => {
      call<[], StreamStatus>("get_stream_status").then((r) => alive && setLiveInfo(r)).catch(() => {});
    };
    poll();
    const id = setInterval(poll, 4000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [live]);

  const toggle = async () => {
    setBusy(true);
    setStatus({ text: live ? "Stopping stream..." : "Starting stream... (can take up to 20 seconds)" });
    try {
      const res: any = await call(live ? "stop_go_live" : "go_live");
      if (res && res.ok === false) {
        const msg = res.error || "Could not start the stream";
        setStatus({ text: msg, error: true });
        toaster.toast({ title: "Discordio", body: msg });
      } else {
        setStatus({
          text: live
            ? "Stream stopped"
            : res?.warning
              ? `Live (${res.warning})`
              : `Live (started via ${res?.method ?? "Discord"})`,
        });
      }
    } catch (e) {
      setStatus({ text: String(e), error: true });
    } finally {
      setBusy(false);
    }
  };

  // Go Live first opens the quality choice; Start Streaming goes live.
  const [choosing, setChoosing] = useState(false);
  const start = async () => {
    setChoosing(false);
    await toggle();
  };

  return (
    <>
      {inVoice && <StreamPreview />}
      {choosing && !live && (
        <>
          <PanelSectionRow>
            <div style={{ fontWeight: 700, fontSize: 13 }}>Stream quality</div>
          </PanelSectionRow>
          <StreamQualityPanel />
          <PanelSectionRow>
            <Focusable style={{ display: "flex", gap: "8px" }}>
              <DialogButton style={{ flex: 1, minWidth: 0 }} onClick={() => setChoosing(false)}>
                Cancel
              </DialogButton>
              <ColorButton color="#5865f2" disabled={busy} onClick={start}>
                <FaVideo /> Start Streaming
              </ColorButton>
            </Focusable>
          </PanelSectionRow>
        </>
      )}
      {!(choosing && !live) && (
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            disabled={!inVoice || busy}
            onClick={() => (live ? toggle() : setChoosing(true))}
            description={inVoice ? undefined : "Join a voice channel or call first"}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              {live ? <FaStop /> : <FaVideo />}
              {busy ? (live ? "Stopping..." : "Starting...") : live ? "Stop streaming" : "Go Live"}
            </span>
          </ButtonItem>
        </PanelSectionRow>
      )}
      {live && liveInfo?.stream?.running && (
        <PanelSectionRow>
          <div style={{ fontSize: "11px", opacity: 0.78, wordBreak: "break-word" }}>
            {liveInfo.stream.preset || "Live"}
            {liveInfo.stream.encoder && (
              <> · {liveInfo.stream.encoder === "vp8enc" ? "CPU" : "GPU"}</>
            )}
            {liveInfo.stream.audio_mode && (
              <> · {liveInfo.stream.audio_mode === "game-only" ? "Game audio only" : liveInfo.stream.audio_mode === "silence" ? "No audio" : "All system audio"}</>
            )}
          </div>
        </PanelSectionRow>
      )}
      {status && (
        <PanelSectionRow>
          <div style={{ fontSize: "12px", color: status.error ? "#ff6b6b" : undefined, opacity: status.error ? 1 : 0.8, wordBreak: "break-word" }}>
            {status.text}
          </div>
        </PanelSectionRow>
      )}
    </>
  );
}

// A snapshot of exactly what Go Live will send, taken from the same capture
// source the stream uses. Refreshes every few seconds while visible.
export function StreamPreview() {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const poll = () => {
      if (!alive) return;
      const timeout = new Promise<{ error: string }>((r) => {
        timeoutTimer = setTimeout(() => r({ error: "the capture helper didn't answer within 12s" }), 12000);
      });
      Promise.race([call<[], { image?: string; error?: string; pending?: string }>("get_stream_preview"), timeout])
        .then((res: { image?: string; error?: string; pending?: string }) => {
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (!alive) return;
          if (res?.image) {
            setUrl(res.image);
            setError(null);
            setPending(null);
          } else if (res?.pending) {
            setPending(res.pending);
            setError(null);
          } else {
            setError(res?.error || "no image");
            setPending(null);
          }
        })
        .catch((e) => {
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (alive) setError(String(e));
        })
        .finally(() => {
          if (alive) nextTimer = setTimeout(poll, 4000);
        });
    };

    poll();
    return () => {
      alive = false;
      if (nextTimer !== null) clearTimeout(nextTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    };
  }, []);

  return (
    <PanelSectionRow>
      <div style={{ width: "100%" }}>
        <div style={{ fontSize: "12px", opacity: 0.75, marginBottom: "4px" }}>Stream preview (what viewers will see)</div>
        {url && !error && !pending ? (
          <img src={url} style={{ width: "100%", borderRadius: "6px", display: "block", background: "#000" }} />
        ) : (
          <div
            style={{
              width: "100%", aspectRatio: "16 / 9", borderRadius: "6px", background: "#0e0f11",
              display: "flex", alignItems: "center", justifyContent: "center",
              fontSize: "11px", padding: "8px", boxSizing: "border-box", textAlign: "center",
              color: error ? "#ff6b6b" : "#9aa0a6", wordBreak: "break-word",
            }}
          >
            {error ? `No preview: ${error}` : pending ?? "Loading preview..."}
          </div>
        )}
      </div>
    </PanelSectionRow>
  );
}
