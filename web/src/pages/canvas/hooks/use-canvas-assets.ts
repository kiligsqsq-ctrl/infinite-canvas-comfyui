import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Video } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useVideoDeliveries, videoDeliveryKey } from "@/stores/canvas/canvas-video-delivery";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { assetContentHash, hashBlob } from "@/lib/file-hash";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { resolveAsset } from "@/hooks/use-asset-media";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { App } from "antd";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { audioMetadata, createCanvasNode, imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { CanvasNodeType, type CanvasAssistantImage, type CanvasNodeData, type Position } from "@/types/canvas";
import { useCanvasDocument } from "./use-canvas-document";

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
const NODE_STATUS_SUCCESS = "success" as const;

export function useCanvasAssets(
    projectId: string, canvas: ReturnType<typeof useCanvasDocument>, getCanvasCenter: () => Position,
    setDialogNodeId: (id: string | null) => void,
) {
    const { setNodes, setSelectedNodeIds, setSelectedConnectionId, projectLoaded } = canvas;
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [searchParams] = useSearchParams();
    const navigate = useNavigate();
    const handledAssetIdRef = useRef("");
    const addAsset = useAssetStore(state => state.addAsset);
    const ready = useAssetStore(state => state.hydrated && !state.storageError);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (useVideoDeliveries.getState()[videoDeliveryKey(projectId, node.id)]) return void message.warning(t("canvas.videoNotSaved"));
            if (useAssetStore.getState().storageError || !useAssetStore.getState().hydrated) return void message.error(t("assets.storageError"));
            const storageKey = node.metadata?.storageKey;
            if (storageKey && useAssetStore.getState().assets.some((item) => "storageKey" in item.data && item.data.storageKey === storageKey)) {
                message.info(t("canvas.projectPage.assetExists"));
                return;
            }
            if (node.type === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error(t("canvas.projectPage.noTextToSave"));
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasText"), coverUrl: "", tags: [], source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id, projectId } });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Audio) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noAudioToSave"));
                addAsset({
                    kind: "audio",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasAudio"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "audio/mpeg", durationMs: node.metadata.durationMs },
                    metadata: { source: "canvas", nodeId: node.id, projectId, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noVideoToSave"));
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasVideo"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, projectId, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (!node.metadata?.content) return message.error(t("canvas.projectPage.noImageToSave"));
            const dataUrl = node.metadata.content;
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasImage"),
                coverUrl: node.metadata.content,
                tags: [],
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: node.metadata.storageKey,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    bytes: node.metadata.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: node.metadata.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, projectId, prompt: node.metadata?.prompt },
            });
            message.success(t("common.addedToAssets"));
        },
        [addAsset, message, t, projectId],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage) => {
            const url = image.storageKey ? await resolveImageUrl(image.storageKey) : image.dataUrl;
            if (!url) return void message.error(t("canvas.projectPage.referenceMissing"));
            const storedImage = image.storageKey ? { url, storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" } : await uploadImage(image.dataUrl);
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const center = getCanvasCenter();
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: center.x - config.width / 2, y: center.y - config.height / 2 },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
        },
        [getCanvasCenter, message, t],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string) => {
            const center = getCanvasCenter();
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, center, { content: text, status: NODE_STATUS_SUCCESS }),
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
        },
        [getCanvasCenter],
    );

    const handleAssetInsert = useCallback(
        (payload: InsertAssetPayload) => {
            if (payload.kind === "text") {
                insertAssistantText(payload.content, payload.title);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const center = getCanvasCenter();
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Video,
                        title: payload.title,
                        position: { x: center.x - nextSize.width / 2, y: center.y - nextSize.height / 2 },
                        width: nextSize.width,
                        height: nextSize.height,
                        metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "audio") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                const center = getCanvasCenter();
                const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Audio,
                        title: payload.title,
                        position: { x: center.x - spec.width / 2, y: center.y - spec.height / 2 },
                        width: spec.width,
                        height: spec.height,
                        metadata: audioMetadata({ url: payload.url, storageKey: payload.storageKey || "", bytes: 0, mimeType: "audio/mpeg" }),
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else {
                insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey });
            }
            setAssetPickerOpen(false);
        },
        [insertAssistantImage, insertAssistantText, getCanvasCenter],
    );

    // Insert an asset chosen from "My Assets" after the project finishes loading (?assetId=...).
    useEffect(() => {
        if (!ready || !projectLoaded) return;
        const assetId = searchParams.get("assetId");
        if (!assetId) { handledAssetIdRef.current = ""; return; }
        if (handledAssetIdRef.current === assetId) return;
        const asset = useAssetStore.getState().assets.find((item) => item.id === assetId);
        if (!asset) return;
        let active = true;
        void resolveAsset(asset).then(resolved => {
            if (!active) return;
            handledAssetIdRef.current = assetId;
            handleAssetInsert(assetToInsertPayload(resolved));
            navigate(`/canvas/${projectId}`, { replace: true });
        }).catch(() => { if (active) message.error(t("assets.storageError")); });
        return () => { active = false; };
    }, [handleAssetInsert, navigate, projectId, projectLoaded, ready, searchParams, message, t]);

    return { handleAssetInsert, saveNodeAsset, assetPickerOpen, setAssetPickerOpen };
}

type AssetPayload = Omit<Asset, "id" | "createdAt" | "updatedAt">;

// Archive media uploaded onto the canvas into My Assets, skipping files that are already stored.
export async function archiveCanvasUpload(file: File, asset: AssetPayload) {
    const hash = await hashBlob(file);
    const store = useAssetStore.getState();
    if (!store.hydrated || store.storageError) return;
    if (hash && store.assets.some((item) => assetContentHash(item) === hash)) return;
    store.addAsset({ ...asset, metadata: { ...(asset.metadata || {}), source: "canvas-upload", contentHash: hash } } as AssetPayload);
}

function assetToInsertPayload(asset: Asset): InsertAssetPayload {
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title };
    if (asset.kind === "video") return { kind: "video", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, width: asset.data.width, height: asset.data.height };
    if (asset.kind === "audio") return { kind: "audio", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title };
    return { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title };
}
