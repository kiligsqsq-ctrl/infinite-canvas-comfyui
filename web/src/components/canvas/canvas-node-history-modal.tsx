import { Modal } from "antd";
import { useEffect, useState } from "react";
import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import { retainMedia } from "@/services/media-url-cache";
import { useTranslation } from "react-i18next";

import type { CanvasNodeData, CanvasNodeHistoryItem } from "@/types/canvas";
import { useVideoDeliveries, videoDeliveryKey } from "@/stores/canvas/canvas-video-delivery";
import { useParams } from "react-router-dom";

export function CanvasNodeHistoryModal({ node, onRestore, onClose }: { node: CanvasNodeData | null; onRestore: (item: CanvasNodeHistoryItem, url: string) => void; onClose: () => void }) {
    const { t } = useTranslation();
    const items = node?.metadata?.history || [];
    const [urls, setUrls] = useState(new Map<CanvasNodeHistoryItem, string>());
    const history = node?.metadata?.history;
    const video = node?.type === "video";
    const [selected, setSelected] = useState<CanvasNodeHistoryItem>();
    const current = video ? (selected && items.includes(selected) ? selected : items.at(-1)) : undefined;
    useEffect(() => {
        if (!video) setSelected(undefined);
    }, [video, node?.id]);
    useEffect(() => {
        let active = true;
        setUrls(new Map());
        const resolve = video ? resolveMediaUrl : resolveImageUrl;
        // An open gallery owns one historical video at a time, not one decoder per version.
        const requested = video ? (current ? [current] : []) : (history ?? []);
        void Promise.all(requested.map(async item =>
            [item, await resolve(item.storageKey, item.storageKey ? "" : item.content).catch(() => "")] as const
        )).then(entries => { if (active) setUrls(new Map(entries)); });
        return () => { active = false; };
    }, [history, video, current]);
    useEffect(() => retainMedia(() => Array.from(urls.values())), [urls]);
    const { id = "" } = useParams();
    const transfer = useVideoDeliveries((state) => node && state[videoDeliveryKey(id, node.id)]);
    return (
        <Modal title={t("canvas.history.title")} open={Boolean(node)} onCancel={onClose} footer={null} width={720} destroyOnHidden>
            {items.length ? (
                <div className="grid grid-cols-3 gap-3 pt-1">
                    {items.slice().reverse().map((item, index) => node?.type === "video" ? (
                        <div key={item.storageKey || index} className="overflow-hidden rounded-lg border">
                                {item !== current ? (
                                    <button type="button" className="flex aspect-video w-full items-center justify-center bg-black/5 text-sm hover:underline dark:bg-white/5"
                                        onClick={() => setSelected(item)}>{t("canvas.history.loadVideo")}</button>
                                ) : urls.get(item) ? (
                                    <video src={urls.get(item)} controls playsInline preload="metadata" className="aspect-video w-full object-contain" />
                                ) : (
                                    <div className="flex aspect-video items-center justify-center text-sm" role="status">{t(urls.has(item) ? "canvas.history.noPreview" : "canvas.editors.loading")}</div>
                                )}
                            <p className="px-2 pt-2 text-xs">{new Date(item.createdAt).toLocaleString()}</p>
                            <button className="p-2 text-sm underline disabled:opacity-50" type="button" disabled={current !== item || !urls.get(item) || node.metadata?.status === "loading" || transfer?.status === "saving"}
                                onClick={() => { onRestore(item, urls.get(item)!); onClose(); }}>{t("canvas.restoreVideo")}</button>
                        </div>
                    ) : (
                        <button
                            key={`${item.createdAt}-${index}`}
                            type="button"
                            className="group relative overflow-hidden rounded-lg border border-stone-200 text-left transition hover:border-indigo-400 dark:border-stone-700 dark:hover:border-indigo-600"
                            disabled={!urls.get(item)}
                            onClick={() => {
                                onRestore(item, urls.get(item)!);
                                onClose();
                            }}
                        >
                            {urls.get(item) ? (
                                <img src={urls.get(item)} alt="" className="aspect-square w-full object-cover" />
                            ) : (
                                <div className="flex aspect-square items-center justify-center bg-stone-100 text-xs text-stone-500 dark:bg-stone-900">{t("canvas.history.noPreview")}</div>
                            )}
                            <span className="absolute inset-x-0 bottom-0 bg-black/55 px-2 py-1 text-[11px] text-white">{new Date(item.createdAt).toLocaleString()}</span>
                        </button>
                    ))}
                </div>
            ) : (
                <div className="py-10 text-center text-sm text-stone-500">{t("canvas.history.empty")}</div>
            )}
        </Modal>
    );
}
