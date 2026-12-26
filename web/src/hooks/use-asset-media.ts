import { useEffect, useRef, useState } from "react";
import { retainMedia } from "@/services/media-url-cache";
import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import type { Asset } from "@/stores/use-asset-store";

// Mount a preview only while its card is near the viewport. The index never owns a Blob URL.
export function useNearViewport<T extends HTMLElement>() {
    const ref = useRef<T>(null);
    const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
    useEffect(() => {
        if (!ref.current || typeof IntersectionObserver === "undefined") return;
        const observer = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1].isIntersecting), { rootMargin: "240px" });
        observer.observe(ref.current);
        return () => observer.disconnect();
    }, []);
    return { ref, visible };
}

export async function resolveAsset(asset: Asset): Promise<Asset> {
    if (asset.kind === "text" || !asset.data.storageKey) return asset;
    const url = await (asset.kind === "image" ? resolveImageUrl : resolveMediaUrl)(asset.data.storageKey);
    if (!url) throw new Error("Missing asset media");
    if (asset.kind === "image") return { ...asset, coverUrl: asset.coverUrl || url, data: { ...asset.data, dataUrl: url } };
    const resolved = { ...asset };
    resolved.data = { ...asset.data, url };
    return resolved;
}

export function useAssetMedia(source: Asset, enabled = true) {
    const [loaded, setLoaded] = useState<{ source: Asset; asset: Asset | null }>();
    const needsFile = source.kind !== "text" && Boolean(source.data.storageKey);
    useEffect(() => {
        setLoaded(undefined);
        if (!enabled || !needsFile) return;
        let active = true;
        void resolveAsset(source)
            .catch(() => null)
            .then((asset) => {
                if (active) setLoaded({ source, asset });
            });
        return () => {
            active = false;
        };
    }, [enabled, needsFile, source]);
    const asset = enabled && loaded?.source === source ? loaded.asset : undefined;
    useEffect(() => retainMedia(() => asset), [asset]);
    return { asset: asset ?? source, ready: !needsFile || Boolean(asset), missing: asset === null };
}
