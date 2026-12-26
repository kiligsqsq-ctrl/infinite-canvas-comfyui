import { nanoid } from "nanoid";
import { saveAs } from "file-saver";

import { createZip, readZip } from "@/lib/zip";
import { getMediaBlob, setMediaBlob } from "@/services/file-storage";
import { getImageBlob, setImageBlob } from "@/services/image-storage";
import type { Asset } from "@/stores/use-asset-store";

type AssetExportFile = {
    app: "infinite-canvas";
    version: 1;
    exportedAt: string;
    assets: Asset[];
    files: AssetExportItem[];
};

type AssetExportItem = {
    storageKey: string;
    path: string;
    mimeType: string;
    bytes: number;
};

export async function exportAssets(assets: Asset[], filename: string) {
    async function* entries() {
        const files: AssetExportItem[] = [];
        const seen = new Set<string>();
        for (const asset of assets) {
            if (asset.kind === "text") continue;
            const storageKey = asset.data.storageKey;
            if (!storageKey) {
                if (asset.kind === "image" && asset.data.dataUrl?.startsWith("data:image/")) continue;
                throw new Error("Missing asset key");
            }
            if (seen.has(storageKey)) continue;
            seen.add(storageKey);
            const blob = asset.kind === "image" ? await getImageBlob(storageKey) : await getMediaBlob(storageKey);
            if (!blob?.size) throw new Error("Missing asset file");
            const path = `files/${safeFileName(storageKey)}.${fileExtension(blob.type, asset.kind)}`;
            files.push({ storageKey, path, mimeType: blob.type || asset.data.mimeType, bytes: blob.size });
            yield { name: path, data: blob };
        }
        const data: AssetExportFile = { app: "infinite-canvas", version: 1, exportedAt: new Date().toISOString(), assets, files };
        yield { name: "assets.json", data: JSON.stringify(data) };
    }
    const zip = await createZip(entries());
    saveAs(zip, filename);
}

export async function readAssetPackage(file: File, existing: Asset[]) {
    const zip = await readZip(file);
    const assetFile = zip.get("assets.json");
    if (!assetFile) throw new Error("missing assets.json");
    const data = JSON.parse(await assetFile.text()) as AssetExportFile;
    if (data.app !== "infinite-canvas" || data.version !== 1 || !Array.isArray(data.assets) || !Array.isArray(data.files)) throw new Error("Invalid asset package");
    const known = new Set(existing.flatMap(asset => [
        "storageKey" in asset.data ? asset.data.storageKey : undefined, asset.metadata?.importedStorageKey,
    ]));
    const files = new Map(data.files.map(item => [item.storageKey, item]));
    const selected = data.assets.filter(asset => {
        if (!asset.data || !Array.isArray(asset.tags) || typeof asset.title !== "string") throw new Error("Invalid asset");
        if (asset.kind === "text") {
            if (typeof asset.data.content !== "string") throw new Error("Invalid text");
            return true;
        }
        const key = asset.data.storageKey;
        if (!key) {
            if (asset.kind === "image" && asset.data.dataUrl?.startsWith("data:image/")) return true;
            throw new Error("Missing asset key");
        }
        if (known.has(key)) return false;
        const file = files.get(key);
        if (!["image", "audio", "video"].includes(asset.kind) || !file || !file.bytes || zip.get(file.path)?.size !== file.bytes) throw new Error("Invalid asset file");
        known.add(key);
        return true;
    });
    // A package key is only a lookup key inside the ZIP, never a destination in the local library.
    for (const asset of selected) {
        if (asset.kind === "text" || !asset.data.storageKey) continue;
        const original = asset.data.storageKey;
        const item = files.get(original)!;
        const blob = zip.get(item.path)!;
        const typed = blob.slice(0, blob.size, item.mimeType);
        const key = `${asset.kind}:${nanoid()}`;
        const url = await (asset.kind === "image" ? setImageBlob(key, typed) : setMediaBlob(key, typed));
        asset.metadata = { ...asset.metadata, importedStorageKey: original };
        asset.data.storageKey = key;
        if (asset.kind === "image") {
            asset.data.dataUrl = url;
            asset.coverUrl = url;
        } else asset.data.url = url;
    }
    return { assets: selected, skipped: data.assets.length - selected.length };
}

function safeFileName(value: string) {
    return value.replace(/[\\/:*?"<>|]/g, "_");
}

function fileExtension(mimeType: string, kind: Asset["kind"]) {
    if (mimeType.includes("png")) return "png";
    if (mimeType.includes("jpeg")) return "jpg";
    if (mimeType.includes("webp")) return "webp";
    if (mimeType.includes("gif")) return "gif";
    if (mimeType.includes("mp4")) return "mp4";
    if (mimeType.includes("webm")) return "webm";
    if (mimeType.includes("mpeg")) return "mp3";
    if (mimeType.includes("wav")) return "wav";
    if (mimeType.includes("ogg")) return "ogg";
    if (mimeType.includes("m4a") || mimeType.includes("mp4a")) return "m4a";
    if (mimeType.includes("aac")) return "aac";
    return kind === "image" ? "png" : "bin";
}
