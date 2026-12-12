function waitForVideo(video: HTMLVideoElement, event: "loadeddata" | "seeked") {
    return new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
            clearTimeout(timeout);
            video.removeEventListener(event, success);
            video.removeEventListener("error", failure);
            if (error) reject(error);
            else resolve();
        };
        const success = () => finish();
        const failure = () => finish(new Error("VIDEO_FRAME_DECODE"));
        const timeout = window.setTimeout(failure, 10_000);
        video.addEventListener(event, success, { once: true });
        video.addEventListener("error", failure, { once: true });
    });
}

export async function extractVideoFrame(source: string, timestamp: number | "end" | "start") {
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    try {
        const loaded = waitForVideo(video, "loadeddata");
        video.src = source;
        await loaded;
        if (!video.videoWidth || !video.videoHeight || !Number.isFinite(video.duration)) throw new Error("VIDEO_FRAME_DECODE");
        const last = Math.max(0, video.duration - 0.001);
        if (typeof timestamp === "number" && (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > video.duration)) throw new Error("INVALID_TIME");
        const at = timestamp === "end" ? last : timestamp === "start" ? 0 : Math.max(0, Math.min(timestamp, last));
        if (Math.abs(video.currentTime - at) > 0.001) {
            const seeked = waitForVideo(video, "seeked");
            video.currentTime = at;
            await seeked;
        }
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("VIDEO_FRAME_DECODE");
        context.drawImage(video, 0, 0);
        const image = await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("VIDEO_FRAME_ENCODE")), "image/png"));
        return { image, timestamp: video.currentTime };
    } finally {
        video.removeAttribute("src");
        video.load();
    }
}

export async function extractVideoAudio(source: string, durationMs?: number) {
    if (!durationMs || durationMs > 300_000) throw new Error("INVALID_DURATION");
    const blob = await (await fetch(source)).blob();
    if (blob.size > 256 * 1024 * 1024) throw new Error("VIDEO_TOO_LARGE");
    const context = new OfflineAudioContext(2, 1, 48000);
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    if (!audio.length || audio.duration > 301 || audio.numberOfChannels > 2) throw new Error("AUDIO_UNSUPPORTED");
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const stride = channels.length * 2;
    const data = new DataView(new ArrayBuffer(44 + audio.length * stride));
    const tag = (offset: number, text: string) => [...text].forEach((c, i) => data.setUint8(offset + i, c.charCodeAt(0)));
    tag(0, "RIFF");
    data.setUint32(4, data.byteLength - 8, true);
    tag(8, "WAVEfmt ");
    data.setUint32(16, 16, true);
    data.setUint16(20, 1, true);
    data.setUint16(22, channels.length, true);
    data.setUint32(24, audio.sampleRate, true);
    data.setUint32(28, audio.sampleRate * stride, true);
    data.setUint16(32, stride, true);
    data.setUint16(34, 16, true);
    tag(36, "data");
    data.setUint32(40, data.byteLength - 44, true);
    let offset = 44;
    for (let i = 0; i < audio.length; i++) {
        for (const channel of channels) {
            data.setInt16(offset, Math.round(Math.max(-1, Math.min(1, channel[i])) * 32767), true);
            offset += 2;
        }
    }
    return new Blob([data.buffer], { type: "audio/wav" });
}
