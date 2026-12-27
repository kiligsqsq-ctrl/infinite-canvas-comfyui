import localforage from "localforage";
import { cacheMediaUrl, forgetMediaUrl, readMediaUrl } from "./media-url-cache";
import { nanoid } from "nanoid";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "media_files" });

export async function readMediaStorageUsage() {
    const usage = { video: { files: 0, bytes: 0 }, audio: { files: 0, bytes: 0 }, other: { files: 0, bytes: 0 } };
    await store.iterate<Blob, void>((blob, key) => {
        if (key.startsWith("trash:")) return;
        const kind = key.startsWith("video:") ? "video" : key.startsWith("audio:") ? "audio" : "other";
        usage[kind].files++;
        usage[kind].bytes += blob.size;
    });
    return usage;
}

export async function uploadMediaFile(input: string | Blob, prefix = "file", verifySamples = false): Promise<UploadedFile> {
    let blob: Blob;
    if (typeof input === "string") {
        const response = await fetch(input);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        blob = await response.blob();
    } else blob = input;
    if (!blob.size || (prefix === "video" && /^(text\/|application\/(?:.*\+)?(?:json|xml|xhtml))/i.test(blob.type))) {
        throw new Error("下载的媒体文件为空或格式不正确");
    }
    const storageKey = `${prefix}:${nanoid()}`;
    const url = URL.createObjectURL(blob);
    try {
        const meta = prefix === "video" || blob.type.startsWith("video/") ? await readVideoMeta(url, verifySamples) : blob.type.startsWith("audio/") ? await readAudioMeta(url) : {};
        await store.setItem(storageKey, blob);
        cacheMediaUrl(storageKey, url);
        return { url, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
    } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
    }
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    return readMediaUrl(storageKey, getMediaBlob, fallback);
}

export async function getMediaBlob(storageKey: string) {
    return await store.getItem<Blob>(storageKey) ?? await store.getItem<Blob>("trash:" + storageKey);
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    return cacheMediaUrl(storageKey, URL.createObjectURL(blob));
}

export async function deleteStoredMedia(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            forgetMediaUrl(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupUnusedMedia(usedData: unknown) {
    const usedKeys = collectMediaStorageKeys(usedData);
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (!usedKeys.has(key)) unused.push(key);
    });
    await deleteStoredMedia(unused);
}

export function collectMediaStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.includes(":")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectMediaStorageKeys(child, keys)) : collectMediaStorageKeys(item, keys)));
    return keys;
}

// Older projects may have a storage key but no duration. Probe local metadata only: a
// preflight must not fetch a remote URL, upload a file or require decoding the entire video.
export async function probeVideoDuration(
    media: { storageKey?: string; url: string; blob?: Blob }, signal?: AbortSignal,
): Promise<number | undefined> {
    signal?.throwIfAborted();
    const blob = media.blob ?? (media.storageKey ? await getMediaBlob(media.storageKey) : undefined);
    signal?.throwIfAborted();
    if (!blob && (media.storageKey || !/^(?:blob:|data:)/i.test(media.url))) return;
    const url = blob ? URL.createObjectURL(blob) : media.url;
    try {
        return (await readVideoMeta(url, false, true, signal)).durationMs;
    } catch {
        signal?.throwIfAborted();
        return;
    } finally {
        if (blob) URL.revokeObjectURL(url);
    }
}

function readVideoMeta(url: string, verifySamples: boolean, metadataOnly = false, signal?: AbortSignal) {
    return new Promise<{ width: number; height: number; durationMs?: number }>((resolve, reject) => {
        const video = document.createElement("video");
        const abort = () => finish(false);
        const finish = (decoded: boolean) => {
            signal?.removeEventListener("abort", abort);
            video.onloadedmetadata = null;
            clearTimeout(timer);
            video.onloadeddata = video.onseeked = video.onerror = null;
            const { videoWidth: width, videoHeight: height, duration } = video;
            video.removeAttribute("src");
            video.load();
            if (!decoded || !width || !height || !(duration > 0)) {
                reject(new Error("视频无法解码或文件已损坏，未保存。请检查视频编码或重新下载。"));
                return;
            }
            resolve({ width, height, durationMs: Number.isFinite(duration) ? Math.round(duration * 1000) : undefined });
        };
        const timer = setTimeout(() => finish(false), 15000);
        video.muted = true;
        signal?.addEventListener("abort", abort, { once: true });
        video.preload = metadataOnly ? "metadata" : "auto";
        if (metadataOnly) video.onloadedmetadata = () => finish(true);
        // Sample the middle and tail as well, without delaying playback of the remote preview.
        if (!metadataOnly) video.onloadeddata = () => {
            video.onloadeddata = null;
            const { duration } = video;
            if (!verifySamples || !Number.isFinite(duration) || duration < 0.1) return finish(true);
            const samples = [duration / 2, duration - Math.min(0.05, duration / 4)];
            const next = () => {
                const target = samples.shift();
                if (target === undefined) return finish(true);
                video.onseeked = () => {
                    if (video.readyState < 2 || Math.abs(video.currentTime - target) > 0.1) return finish(false);
                    next();
                };
                video.currentTime = target;
            };
            next();
        };
        video.onerror = () => finish(false);
        video.src = url;
    });
}

function readAudioMeta(url: string) {
    return new Promise<{ durationMs?: number }>((resolve) => {
        const audio = document.createElement("audio");
        const done = () => resolve({ durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined });
        audio.onloadedmetadata = done;
        audio.onerror = done;
        audio.src = url;
    });
}
