import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { canvasTransaction } from "@/services/canvas-project-storage";
import { nanoid } from "nanoid";
import { primaryLocalForageStorage } from "@/lib/localforage-storage";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";

export type AssetKind = "text" | "image" | "video" | "audio";
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type VideoAsset = AssetBase<"video"> & { data: { url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type AudioAsset = AssetBase<"audio"> & { data: { url: string; storageKey?: string; bytes: number; mimeType: string; durationMs?: number } };
export type Asset = TextAsset | ImageAsset | VideoAsset | AudioAsset;

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    tags: string[];
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
};

type AssetStore = {
    hydrated: boolean;
    storageError: boolean;
    assets: Asset[];
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt">) => string;
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>) => void;
    removeAsset: (id: string) => void;
    replaceAssets: (assets: Asset[]) => void;
};

const ASSET_STORE_KEY = "infinite-canvas:asset_store";

// Write only the local delta. A stale window must neither remove a new asset nor resurrect a deleted one.
export function mergeAssetChanges(previous: Asset[], current: Asset[], incoming: Asset[]) {
    const before = new Map(previous.map(a => [a.id, a]));
    const latest = new Map(current.map(a => [a.id, a]));
    const after = new Map(incoming.map(a => [a.id, a]));
    if (before.size !== previous.length || latest.size !== current.length || after.size !== incoming.length) throw new Error("DUPLICATE_ASSET");
    const changed = new Set<string>();
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const old = JSON.stringify(before.get(id));
        const next = JSON.stringify(after.get(id));
        if (old === next) continue;
        const disk = JSON.stringify(latest.get(id));
        if (disk !== old && disk !== next) throw new Error("ASSET_CONFLICT");
        changed.add(id);
    }
    return [
        ...incoming.filter(a => !latest.has(a.id) && changed.has(a.id)),
        ...current.flatMap(a => !changed.has(a.id) ? [a] : after.has(a.id) ? [after.get(a.id)!] : []),
    ];
}

function persistable(assets: Asset[]): Asset[] {
    return assets.map(a => {
        if (a.kind === "text" || !a.data.storageKey) return a;
        const data = a.kind === "image" ? { ...a.data, dataUrl: "" } : { ...a.data, url: "" };
        return { ...a, data, coverUrl: a.coverUrl?.startsWith("blob:") ? "" : a.coverUrl } as Asset;
    });
}

let writable = false;
let previous: Asset[] = [];
let pending = Promise.resolve();
const assetStorage: PersistStorage<AssetStore> = {
    getItem: async (name) => {
        writable = false;
        await pending;
        previous = [];
        const value = (await primaryLocalForageStorage.getItem(name)) ?? window.localStorage.getItem(name);
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<AssetStore>;
        previous = persistable(parsed.state.assets);
        parsed.state.assets = await Promise.all(
            parsed.state.assets.map(async (asset) => {
                if (asset.kind === "video" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
                if (asset.kind === "audio" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
                if (asset.kind !== "image") return asset;
                if (asset.data.storageKey)
                    return {
                        ...asset,
                        coverUrl: !asset.coverUrl || asset.coverUrl.startsWith("blob:") ? await resolveImageUrl(asset.data.storageKey) : asset.coverUrl,
                        data: { ...asset.data, dataUrl: await resolveImageUrl(asset.data.storageKey, asset.data.dataUrl) },
                    };
                if (!asset.data.dataUrl.startsWith("data:image/")) return asset;
                const image = await uploadImage(asset.data.dataUrl);
                return { ...asset, coverUrl: asset.coverUrl.startsWith("data:image/") ? image.url : asset.coverUrl, data: { ...asset.data, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes, mimeType: image.mimeType } };
            }),
        );
        return parsed;
    },
    async setItem(name, value) {
        if (!writable) return;
        try {
            const assets = persistable(value.state.assets);
            pending = pending.then(async () => {
                if (!writable) return;
                await canvasTransaction(["app_state"], tx => {
                    const store = tx.objectStore("app_state");
                    const read = store.get(name);
                    read.onsuccess = () => {
                        try {
                            const raw = read.result ?? window.localStorage.getItem(name);
                            const disk = raw ? persistable(JSON.parse(raw).state.assets) : [];
                            const merged = mergeAssetChanges(previous, disk, assets);
                            const next = JSON.stringify({ ...value, state: { assets: merged } });
                            if (next !== read.result) store.put(next, name);
                        } catch { tx.abort(); }
                    };
                });
                previous = assets;
            });
            await pending;
        } catch {
            writable = false;
            useAssetStore.setState({ storageError: true });
        }
    },
    removeItem: (name) => primaryLocalForageStorage.removeItem(name),
};

export const useAssetStore = create<AssetStore>()(
    persist(
        (set) => ({
            hydrated: false,
            storageError: false,
            assets: [],
            addAsset: (asset) => {
                const now = new Date().toISOString();
                const id = nanoid();
                set((state) => ({ assets: [{ ...asset, id, createdAt: now, updatedAt: now } as Asset, ...state.assets] }));
                return id;
            },
            updateAsset: (id, patch) =>
                set((state) => ({
                    assets: state.assets.map((asset) => (asset.id === id ? ({ ...asset, ...patch, updatedAt: new Date().toISOString() } as Asset) : asset)),
                })),
            // Removing a library entry must not delete media that other canvases or versions may share.
            removeAsset: (id) => set((state) => ({ assets: state.assets.filter((asset) => asset.id !== id) })),
            replaceAssets: (assets) => set({ assets }),
        }),
        {
            name: ASSET_STORE_KEY,
            storage: assetStorage,
            partialize: (state) => ({ assets: state.assets }) as StorageValue<AssetStore>["state"],
            onRehydrateStorage: () => (_state, error) => {
                writable = !error;
                useAssetStore.setState({ hydrated: true, storageError: Boolean(error) });
            },
        },
    ),
);
