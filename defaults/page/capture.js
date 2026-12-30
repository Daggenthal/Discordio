// Discordio screen capture (Discord page side).
//
// Steam's browser view has no screen picker, so getDisplayMedia is answered
// with the game video and audio from Discordio's capture helper, received
// over a local WebRTC connection. Failures are reported to the plugin so Go
// Live can show why instead of silently doing nothing.
(() => {
    const D = window.DISCORDIO;
    if (!D || D._captureInit) return;
    D._captureInit = true;
    const CFG = window.DISCORDIO_CONFIG || {};
    let active = null, pending = null, lastError = null;

    function report(type, data) {
        try { D.emit("capture", { type, ...data }); } catch (_) { }
    }

    // A track that arrived over WebRTC rejects applyConstraints (Chromium:
    // OverconstrainedError) and reports no size limits, unlike a real screen
    // capture. Discord calls both while starting and adjusting a stream, and
    // a rejection there left the stream black. Resolution and frame rate are
    // already set by Discordio's stream settings, so accept the call, note
    // what Discord asked for, and describe the track like a screen capture.
    const appliedLog = [];
    let format = { width: 1280, height: 720, fps: 30 };
    function adaptTrack(track) {
        const realApply = track.applyConstraints.bind(track);
        track.applyConstraints = async (c) => {
            try {
                await realApply(c);
            } catch (e) {
                appliedLog.push({ kind: track.kind, asked: c || null, error: e && e.name });
                if (appliedLog.length > 10) appliedLog.shift();
                D.log(`Discord asked the ${track.kind} track for ${JSON.stringify(c || {})}; using Discordio's stream settings instead`);
            }
        };
        if (track.kind === "video") {
            const realCaps = track.getCapabilities ? track.getCapabilities.bind(track) : () => ({});
            track.getCapabilities = () => {
                const w = format.width || 1280;
                const h = format.height || 720;
                const fps = format.fps || 30;
                return {
                    ...realCaps(),
                    width: { min: 1, max: w },
                    height: { min: 1, max: h },
                    frameRate: { min: 1, max: fps },
                    displaySurface: "monitor",
                };
            };
            const realSettings = track.getSettings ? track.getSettings.bind(track) : () => ({});
            // A remote track has no size in its settings; Discord sizes its
            // encoder from them, so report the real stream format.
            track.getSettings = () => {
                const w = format.width || 1280;
                const h = format.height || 720;
                const fps = format.fps || 30;
                return {
                    ...realSettings(),
                    displaySurface: "monitor", logicalSurface: true, cursor: "never",
                    width: w, height: h, frameRate: fps, aspectRatio: w / h,
                };
            };
            try { track.contentHint = "motion"; } catch (_) { }
        }
    }

    function getCapture(constraints) {
        D.captureRequests = (D.captureRequests || 0) + 1;
        if (active && active.pc && active.pc.connectionState !== "failed" && active.pc.connectionState !== "closed"
            && active.stream.getVideoTracks().some((t) => t.readyState === "live")) {
            return Promise.resolve(active.stream);
        }
        if (active) {
            try { active.teardown(); } catch (_) { }
            active = null;
        }
        if (pending) return pending;
        pending = new Promise((resolve, reject) => {
            const pc = new RTCPeerConnection({ iceServers: [] });
            pc.__discordio = "capture";
            // Ask the backend to wake capture.py if it's currently in low-power standby.
            report("need", {});
            const stream = new MediaStream();
            let ws = null;
            let settled = false;
            let endedReported = false;
            let audioGrace = null;
            let retryTimer = null;
            let sinkHandle = null;
            let attempts = 0;

            const teardown = (sendStop = false) => {
                clearTimeout(timer);
                clearTimeout(audioGrace);
                clearTimeout(retryTimer);
                if (active && active.ws === ws) active = null;
                if (sendStop && ws && ws.readyState === 1) {
                    try { ws.send(JSON.stringify({ stop: true })); } catch (_) { }
                }
                try { ws && ws.close(); } catch (_) { }
                try { pc.close(); } catch (_) { }
                try { sinkHandle && sinkHandle.cleanup && sinkHandle.cleanup(); } catch (_) { }
                if (settled && !endedReported) {
                    endedReported = true;
                    report("ended", {});
                }
            };

            const fail = (reason) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(audioGrace);
                clearTimeout(retryTimer);
                lastError = String(reason);
                D.captureLastError = lastError;
                D.warn("screen capture failed:", lastError);
                report("error", { error: lastError });
                try { ws && ws.close(); } catch (_) { }
                try { pc.close(); } catch (_) { }
                reject(new DOMException(lastError, "NotReadableError"));
            };
            const timer = setTimeout(() => fail("the capture helper didn't start a stream within 20s"), 20000);

            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(audioGrace);
                clearTimeout(retryTimer);
                active = { stream, ws, pc, teardown };
                if (D.media) sinkHandle = D.media.keepFlowing(stream, "go live");
                lastError = null;
                D.captureLastError = null;
                D.captureStarted = (D.captureStarted || 0) + 1;
                report("started", {});
                resolve(stream);
            };

            pc.onicecandidate = (e) => {
                if (e.candidate && ws && ws.readyState === 1) ws.send(JSON.stringify({ ice: e.candidate }));
            };
            pc.onconnectionstatechange = () => {
                if (pc.connectionState === "failed" || pc.connectionState === "closed") {
                    if (!settled) fail("the local video connection failed");
                    else teardown(false);
                }
            };
            pc.ontrack = (e) => {
                const track = e.track;
                adaptTrack(track);
                const origStop = track.stop.bind(track);
                track.stop = () => {
                    origStop();
                    const allEnded = stream.getTracks().every((t) => t.readyState === "ended");
                    if (track.kind === "video" || allEnded) teardown(true);
                };
                stream.addTrack(track);
                if (!settled && stream.getVideoTracks().length) {
                    // Wait briefly for the audio track so Discord gets both video and game audio.
                    if (stream.getAudioTracks().length) finish();
                    else if (!audioGrace) audioGrace = setTimeout(finish, 600);
                }
            };

            const openSocket = () => {
                if (settled) return;
                const url = (window.DISCORDIO_CONFIG || CFG).captureUrl;
                if (!url) {
                    if (++attempts < 6) {
                        retryTimer = setTimeout(openSocket, 800);
                        return;
                    }
                    fail("capture helper address isn't ready yet");
                    return;
                }
                let opened = false;
                const sock = new WebSocket(url);
                ws = sock;
                sock.onerror = () => {
                    if (!opened && !settled && ++attempts < 6) {
                        if (ws === sock) ws = null;
                        try { sock.close(); } catch (_) { }
                        clearTimeout(retryTimer);
                        retryTimer = setTimeout(openSocket, 800);
                        return;
                    }
                    fail("couldn't reach the capture helper");
                };
                sock.onclose = () => {
                    if (ws !== sock) return;
                    if (!opened && !settled && ++attempts < 6) {
                        ws = null;
                        clearTimeout(retryTimer);
                        retryTimer = setTimeout(openSocket, 800);
                        return;
                    }
                    if (!settled) fail("the capture helper closed the connection");
                    else teardown(false);
                };
                sock.onopen = async () => {
                    opened = true;
                    try {
                        pc.addTransceiver("video", { direction: "recvonly" });
                        pc.addTransceiver("audio", { direction: "recvonly" });
                        const offer = await pc.createOffer();
                        await pc.setLocalDescription(offer);
                        sock.send(JSON.stringify({ offer: { type: offer.type, sdp: offer.sdp }, constraints: constraints || null }));
                    } catch (e) { fail(e); }
                };
                sock.onmessage = async (ev) => {
                    try {
                        const d = JSON.parse(ev.data);
                        if (d.format && d.format.width && d.format.height) format = d.format;
                        if (d.sdp) await pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
                        else if (d.ice) await pc.addIceCandidate(d.ice);
                        else if (d.error) fail(d.error);
                        else if (d.status) report("status", d.status);
                    } catch (e) { D.warn("capture signalling", e); }
                };
            };
            openSocket();
        }).finally(() => { pending = null; });
        return pending;
    }

    const discordioDisplayMedia = function getDisplayMedia(constraints) { return getCapture(constraints); };
    if (D.media && D.media.pin) D.media.pin("getDisplayMedia", discordioDisplayMedia);
    else if (navigator.mediaDevices) navigator.mediaDevices.getDisplayMedia = discordioDisplayMedia;

    D.method("captureStatus", () => ({
        active: !!active,
        connection: active ? active.pc.connectionState : "none",
        tracks: active ? active.stream.getTracks().map((t) => `${t.kind}:${t.readyState}`) : [],
        lastError,
        constraints: appliedLog,
    }));
})();
