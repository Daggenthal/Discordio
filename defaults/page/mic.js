// Discordio microphone bridge (Discord page side).
//
// Discord's page can't open the microphone inside Steam's browser view, so
// getUserMedia is answered with audio captured by the Discordio plugin in
// Steam's own UI, sent over a local WebRTC connection. Signalling goes
// through the bridge (non-trickle: each side waits for its ICE candidates, so
// one offer and one answer are all that's exchanged).
(() => {
    const D = window.DISCORDIO;
    if (!D || D._micInit) return;
    D._micInit = true;
    const md = navigator.mediaDevices;
    const realGetUserMedia = md && md.getUserMedia ? md.getUserMedia.bind(md) : null;
    const answers = {};
    let pc = null, stream = null, pending = null, seq = 0, gen = 0, lastError = null, sinkHandle = null;

    const iceDone = (p) => new Promise((resolve) => {
        if (p.iceGatheringState === "complete") return resolve();
        const t = setTimeout(resolve, 2000);
        p.addEventListener("icegatheringstatechange", () => {
            if (p.iceGatheringState === "complete") { clearTimeout(t); resolve(); }
        });
    });

    const withTimeout = (promise, ms, what) => {
        let t;
        const timer = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(what)), ms); });
        return Promise.race([promise, timer]).finally(() => clearTimeout(t));
    };

    const healthy = () => stream && pc
        && (pc.connectionState === "connected" || pc.connectionState === "connecting" || pc.connectionState === "new")
        && stream.getAudioTracks().some((t) => t.readyState === "live");

    function closeCurrent() {
        if (sinkHandle && sinkHandle.cleanup) { try { sinkHandle.cleanup(); } catch (_) { } }
        sinkHandle = null;
        if (pc) { try { pc.close(); } catch (_) { } pc = null; }
        stream = null;
    }

    function micStream() {
        if (healthy()) return Promise.resolve(stream);
        if (pending) return pending;
        const myGen = ++gen;
        const promise = (async () => {
            const id = ++seq;
            closeCurrent();
            const p = new RTCPeerConnection({ iceServers: [] });
            p.__discordio = "microphone bridge";
            pc = p;
            p.addTransceiver("audio", { direction: "recvonly" });
            const out = new MediaStream();
            const gotTrack = new Promise((resolve) => {
                p.ontrack = (e) => { out.addTrack(e.track); resolve(out); };
            });
            try {
                await p.setLocalDescription(await p.createOffer());
                await iceDone(p);
                if (myGen !== gen) throw new Error("microphone reconnect superseded");
                const answer = new Promise((resolve, reject) => { answers[id] = { resolve, reject }; });
                D.emit("mic", { type: "offer", id, sdp: p.localDescription.sdp });
                let a;
                try {
                    a = await withTimeout(answer, 15000, "Steam didn't answer the microphone request");
                } finally {
                    delete answers[id];
                }
                if (myGen !== gen) throw new Error("microphone reconnect superseded");
                await p.setRemoteDescription({ type: "answer", sdp: a.sdp });
                const s = await withTimeout(gotTrack, 10000, "no audio arrived from Steam");
                if (myGen !== gen) {
                    try { p.close(); } catch (_) { }
                    throw new Error("microphone reconnect superseded");
                }
                stream = s;
                if (D.media) sinkHandle = D.media.keepFlowing(s, "microphone");
                lastError = null;
                D.log("microphone bridge connected");
                return s;
            } catch (e) {
                delete answers[id];
                try { p.close(); } catch (_) { }
                if (pc === p) pc = null;
                throw e;
            }
        })().catch((e) => {
            if (myGen === gen) {
                lastError = String((e && e.message) || e);
                D.emit("mic", { type: "error", error: lastError });
            }
            throw e;
        }).finally(() => { if (pending === promise) pending = null; });
        pending = promise;
        return promise;
    }

    D.onPush("mic", (d) => {
        if (!d || d.id == null) return;
        const w = answers[d.id];
        if (!w) return;
        delete answers[d.id];
        if (d.error) w.reject(new Error(d.error)); else w.resolve(d);
    });

    // A track that arrived over WebRTC rejects applyConstraints and has no
    // audio settings, unlike a real microphone. Discord adjusts its mic
    // (echo cancellation, noise suppression...) through those, and a
    // rejection can stall its audio setup. Steam already processes the
    // microphone, so accept the call and describe a normal mono mic.
    function adaptMic(track) {
        const realApply = track.applyConstraints.bind(track);
        track.applyConstraints = async (c) => {
            try { await realApply(c); } catch (_) { }
        };
        const realSettings = track.getSettings ? track.getSettings.bind(track) : () => ({});
        track.getSettings = () => ({
            ...realSettings(),
            sampleRate: 48000, sampleSize: 16, channelCount: 1,
            echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        });
        return track;
    }

    const discordioUserMedia = async function getUserMedia(constraints) {
        if (constraints && constraints.audio && !constraints.video) {
            const s = await micStream();
            // Clones, so Discord stopping its copy doesn't end the bridge.
            return new MediaStream(s.getAudioTracks().map((t) => adaptMic(t.clone())));
        }
        if (!realGetUserMedia) throw new DOMException("getUserMedia unavailable", "NotSupportedError");
        return realGetUserMedia(constraints);
    };
    if (D.media && D.media.pin) D.media.pin("getUserMedia", discordioUserMedia);
    else if (md) md.getUserMedia = discordioUserMedia;

    D.method("micStatus", () => ({
        connection: pc ? pc.connectionState : "none",
        tracks: stream ? stream.getAudioTracks().map((t) => t.readyState) : [],
        lastError,
    }));
    D.method("micReconnect", async () => {
        gen++;
        pending = null;
        closeCurrent();
        await micStream();
        return { ok: true };
    });
})();
