import localforage from "localforage";
import { nanoid } from "nanoid";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "media_files" });
const objectUrls = new Map<string, string>();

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
        objectUrls.set(storageKey, url);
        return { url, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
    } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
    }
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    let blob: Blob | null;
    try {
        blob = await getMediaBlob(storageKey);
    } catch {
        return fallback;
    }
    if (!blob) return fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function getMediaBlob(storageKey: string) {
    return await store.getItem<Blob>(storageKey) ?? await store.getItem<Blob>("trash:" + storageKey);
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function deleteStoredMedia(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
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

function readVideoMeta(url: string, verifySamples: boolean) {
    return new Promise<{ width: number; height: number; durationMs?: number }>((resolve, reject) => {
        const video = document.createElement("video");
        const finish = (decoded: boolean) => {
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
        video.preload = "auto";
        // Sample the middle and tail as well, without delaying playback of the remote preview.
        video.onloadeddata = () => {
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
