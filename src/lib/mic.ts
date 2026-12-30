import { addEventListener, removeEventListener, call } from "@decky/api";
import { openMic, getMicId, listMics, setMicConnection } from "./audio";
import { note } from "./diag";

// QAM side of the microphone bridge.
//
// When Discord (in its browser view) asks for the microphone, the plugin
// backend relays the request here. This side opens the real microphone in
// Steam's UI, where that works, and answers with a local WebRTC connection
// carrying the audio. Non-trickle: wait for ICE gathering, then send one answer.

let pc: RTCPeerConnection | null = null;
let currentStream: MediaStream | null = null;
let offerGen = 0;

export const micConnection = () => pc;

function stopStream(s: MediaStream | null) {
  if (!s) return;
  try {
    s.getTracks().forEach((t) => t.stop());
  } catch (_) {}
}

function closeConnection() {
  if (pc) {
    try {
      pc.getSenders().forEach((s) => s.track?.stop());
    } catch (_) {}
    try {
      pc.close();
    } catch (_) {}
    pc = null;
  }
  stopStream(currentStream);
  currentStream = null;
  setMicConnection(null);
}

const iceDone = (p: RTCPeerConnection) =>
  new Promise<void>((resolve) => {
    if (p.iceGatheringState === "complete") return resolve();
    const t = setTimeout(resolve, 2000);
    p.addEventListener("icegatheringstatechange", () => {
      if (p.iceGatheringState === "complete") {
        clearTimeout(t);
        resolve();
      }
    });
  });

const deviceName = async () => {
  const id = getMicId();
  try {
    const m = (await listMics()).find((d) => d.id === id);
    return m?.label || "default microphone";
  } catch (_) {
    return "default microphone";
  }
};

async function answer(offer: { id: number; sdp: string }) {
  const myGen = ++offerGen;
  let stream: MediaStream | null = null;
  try {
    closeConnection();
    const p = new RTCPeerConnection({ iceServers: [] });
    pc = p;
    setMicConnection(p);
    p.onconnectionstatechange = () => {
      if (p !== pc) return;
      call("mic_report", p.connectionState, "").catch(() => {});
      note("Microphone bridge", p.connectionState !== "failed", p.connectionState);
    };
    try {
      stream = await openMic();
    } catch (e) {
      if (myGen !== offerGen) return;
      note("Saved microphone unavailable, using default", false, String(e));
      stream = await openMic("default");
    }
    if (myGen !== offerGen || pc !== p) {
      stopStream(stream);
      return;
    }
    currentStream = stream;
    stream.getTracks().forEach((t) => p.addTrack(t, stream!));
    await p.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    if (myGen !== offerGen || pc !== p) return;
    await p.setLocalDescription(await p.createAnswer());
    await iceDone(p);
    if (myGen !== offerGen || pc !== p) return;
    await call("mic_answer", { id: offer.id, sdp: p.localDescription!.sdp, device: await deviceName() });
  } catch (e) {
    if (myGen !== offerGen) {
      stopStream(stream);
      return;
    }
    closeConnection();
    const msg = e instanceof Error ? e.message : String(e);
    note("Microphone bridge", false, msg);
    await call("mic_answer", { id: offer.id, error: `Steam couldn't open the microphone: ${msg}` }).catch(() => {});
  }
}

export function startMicBridge() {
  const listener = (data: any) => {
    if (data?.type === "offer") answer(data);
  };
  addEventListener("mic", listener);
  return () => {
    offerGen++;
    removeEventListener("mic", listener);
    closeConnection();
  };
}

export const micStatus = () => ({
  connection: pc?.connectionState ?? "none",
  tracks: pc ? pc.getSenders().map((s) => s.track?.readyState ?? "none") : [],
});
