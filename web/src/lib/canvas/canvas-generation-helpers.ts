import { decodeChannelModel, defaultConfig, encodeChannelModel, resolveModelForCapability, type AiConfig } from "@/stores/use-config-store";
import i18n from "@/i18n";
import { imageToDataUrl, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import { imageMetadata, referenceUrl } from "@/lib/canvas/canvas-node-factory";
import { selectImageVersion } from "@/lib/canvas/image-node-version";
import type { NodeGenerationInput } from "@/lib/canvas/canvas-node-generation";
import type { CanvasGenerationMode as CanvasNodeGenerationMode } from "@/types/canvas";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { ReferenceImage } from "@/types/image";
import { CanvasNodeType, type CanvasAssistantSession, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

export function imageExtension(dataUrl: string) {
    return dataUrl.match(/^data:image[/]([^;]+)/)?.[1] || dataUrl.match(/image[/]([^;]+)/)?.[1] || "png";
}

export function audioExtension(mimeType?: string) {
    if (mimeType?.includes("wav")) return "wav";
    if (mimeType?.includes("opus")) return "opus";
    if (mimeType?.includes("aac")) return "aac";
    if (mimeType?.includes("flac")) return "flac";
    if (mimeType?.includes("pcm")) return "pcm";
    return "mp3";
}

export function generationReferenceUrls(context: { referenceImages: ReferenceImage[]; referenceVideos: Array<{ storageKey?: string; url?: string }>; referenceAudios?: Array<{ storageKey?: string; url?: string }> }) {
    return [
        ...context.referenceImages.map(referenceUrl).filter((url): url is string => Boolean(url)),
        ...context.referenceVideos.map((video) => video.storageKey || video.url).filter((url): url is string => Boolean(url)),
        ...(context.referenceAudios || []).map((audio) => audio.storageKey || audio.url).filter((url): url is string => Boolean(url)),
    ];
}

export async function resolveEditMask(metadata?: CanvasNodeMetadata): Promise<ReferenceImage | undefined> {
    if (!metadata?.editMask) return;
    const dataUrl = await imageToDataUrl(metadata.editMask);
    if (!dataUrl || metadata.generationType !== "edit") throw new Error("原蒙版已丢失或编辑记录不匹配，请重新选择编辑区域。");
    return { id: "retry-mask", name: "mask.png", type: "image/png", dataUrl };
}

export async function resolveMetadataReferences(metadata: CanvasNodeMetadata) {
    if (metadata.generationType !== "edit") return [];
    if (!metadata.references?.length) return null;
    const references = await Promise.all(
        metadata.references.map(async (url, index) => {
            const dataUrl = url.startsWith("image:") ? await resolveImageUrl(url, "") : url;
            return dataUrl ? { id: `${index}`, name: `reference-${index}.png`, type: "image/png", dataUrl, storageKey: url.startsWith("image:") ? url : undefined } : null;
        }),
    );
    return references.every(Boolean) ? (references as ReferenceImage[]) : null;
}

export async function hydrateCanvasImages(nodes: CanvasNodeData[], onMigrated?: () => void) {
    // Cap concurrent IndexedDB reads even when many image variants share one node.
    const waiting: Array<() => void> = [];
    let busy = 0;
    const resolve = async (read: (key: string, fallback: string) => Promise<string>, key: string) => {
        if (busy === 8) await new Promise<void>(resume => waiting.push(resume));
        else busy++;
        try { return await read(key, ""); }
        finally {
            const next = waiting.shift();
            if (next) next();
            else busy--;
        }
    };
    return Promise.all(
        nodes.map(async (node) => {
            const content = node.metadata?.content;
            if ((node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) && (node.metadata?.storageKey || node.metadata?.history?.length)) {
                const resolved = node.metadata.storageKey ? await resolve(resolveMediaUrl, node.metadata.storageKey) : node.metadata.content;
                // Resolve historical versions only when their preview is opened.
                return { ...node, metadata: { ...node.metadata, content: resolved, missingMedia: !resolved } };
            }
            if (node.type !== CanvasNodeType.Image) return node;
            const images = await Promise.all((node.metadata?.images || []).map(async (image) => {
                if (!image.storageKey) return image;
                const resolved = await resolve(resolveImageUrl, image.storageKey);
                return { ...image, content: resolved, missingMedia: !resolved };
            }));
            const primary = images.find(image => image.id === node.metadata?.primaryImageId) || images[0];
            const key = node.metadata?.storageKey;
            if (key) {
                const resolved = await resolve(resolveImageUrl, key);
                // Legacy records may contain a different primary slot after a history restore.
                // Keep both assets; never silently replace the stored version with another slot.
                const selected = images.find(image => image.storageKey === key);
                if (!selected && primary && resolved) {
                    images.unshift({ id: "restored:" + key, status: "success", content: resolved, storageKey: key,
                        naturalWidth: node.metadata?.naturalWidth || 0, naturalHeight: node.metadata?.naturalHeight || 0,
                        bytes: node.metadata?.bytes || 0, mimeType: node.metadata?.mimeType || "" });
                }
                return { ...node, metadata: { ...node.metadata, content: resolved, images, missingMedia: !resolved,
                    primaryImageId: selected?.id ?? images[0]?.id, ...(!selected && primary && resolved ? { count: images.length } : {}) } };
            }
            if (!content && primary?.content) return { ...node, metadata: selectImageVersion({ ...node.metadata, images }, primary) };
            if (!content) return node;
            if (!content.startsWith("data:image/")) return node;
            const image = await uploadImage(content);
            onMigrated?.();
            return { ...node, metadata: { ...node.metadata, ...imageMetadata(image) } };
        }),
    );
}

export async function hydrateAssistantImages(sessions: CanvasAssistantSession[], onMigrated?: () => void) {
    const hydrateItem = async <T extends { dataUrl?: string; storageKey?: string }>(item: T) => {
        if (item.storageKey) return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        if (item.dataUrl?.startsWith("data:image/")) {
            const image = await uploadImage(item.dataUrl);
            onMigrated?.();
            return { ...item, dataUrl: image.url, storageKey: image.storageKey };
        }
        return item;
    };
    return Promise.all(
        sessions.map(async (session) => ({
            ...session,
            messages: await Promise.all(
                session.messages.map(async (message) => ({
                    ...message,
                    references: await Promise.all((message.references || []).map(hydrateItem)),
                })),
            ),
        })),
    );
}

export function getGenerationCount(count: string) {
    return Math.max(1, Math.min(15, Math.floor(Math.abs(Number(count)) || 1)));
}

export function getInputSummary(inputs: NodeGenerationInput[]) {
    return {
        textCount: inputs.filter((input) => input.type === "text").length,
        imageCount: inputs.filter((input) => input.type === "image").length,
        videoCount: inputs.filter((input) => input.type === "video").length,
        audioCount: inputs.filter((input) => input.type === "audio").length,
    };
}

// A legacy name may already have changed owners before workflow aliases were introduced.
// Only use a receipt for its own selection. An explicit new picker value always wins.
function savedModel(metadata?: CanvasNodeMetadata) {
    const current = metadata?.model;
    if (!current) return current;
    const retry = metadata.videoRetry;
    const receipt = retry?.receipt ?? metadata.generationReceipt;
    const workflowId = (receipt?.model === current && receipt.workflowId) ||
        (retry?.options?.model === current && retry.workflowId);
    if (!workflowId) return current;
    const decoded = decodeChannelModel(current);
    if (decoded?.workflowId) return current;
    const channelId = receipt?.model === current && receipt.channelId || decoded?.channelId;
    return channelId ? encodeChannelModel(channelId, current, workflowId) : current;
}

export function buildGenerationConfig(config: AiConfig, node: CanvasNodeData | undefined, mode: CanvasNodeGenerationMode): AiConfig {
    const model = savedModel(node?.metadata);
    return {
        ...config,
        // A saved media node owns its model, even if a channel was later reclassified.
        // A config node switching between modes can still pick that mode's default.
        model: node?.type === mode && model ? model : resolveModelForCapability(config, model, mode),
        reasoningEffort: node?.metadata?.reasoningEffort || config.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node?.metadata?.quality || config.quality || defaultConfig.quality,
        size: node?.metadata?.size || config.size || defaultConfig.size,
        background: node?.metadata?.background ?? config.background ?? defaultConfig.background,
        videoSeconds: node?.metadata?.seconds || config.videoSeconds || defaultConfig.videoSeconds,
        vquality: node?.metadata?.vquality || config.vquality || defaultConfig.vquality,
        videoGenerateAudio: node?.metadata?.generateAudio || config.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node?.metadata?.watermark || config.videoWatermark || defaultConfig.videoWatermark,
        audioVoice: node?.metadata?.audioVoice || config.audioVoice || defaultConfig.audioVoice,
        audioFormat: node?.metadata?.audioFormat || config.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node?.metadata?.audioSpeed || config.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node?.metadata?.audioInstructions || config.audioInstructions || defaultConfig.audioInstructions,
        count: String(node?.metadata?.count || (mode === "image" ? config.canvasImageCount || config.count : config.count) || defaultConfig.count),
    };
}

export function resetInterruptedGeneration(nodes: CanvasNodeData[]) {
    return nodes.map((node) =>
        node.metadata?.status === "loading"
            ? {
                  ...node,
                  metadata: {
                      ...node.metadata,
                      status: "error" as const,
                      errorDetails: i18n.t(node.metadata.comfyVideoJob ? "canvas.generation.recoverVideo" : "canvas.generation.interrupted"),
                      images: node.metadata.images?.map((image) => (image.status === "loading" ? { ...image, status: "error" as const, errorDetails: i18n.t("canvas.generation.interrupted") } : image)),
                  },
              }
            : node,
    );
}

export function isGenerationCanceled(error: unknown) {
    return error instanceof Error && (error.message === i18n.t("common.requestCanceled") || error.name === "AbortError");
}

export function findRetrySourceNode(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const queue = connections.filter((connection) => connection.toNodeId === nodeId).map((connection) => connection.fromNodeId);
    const visited = new Set<string>();
    while (queue.length) {
        const id = queue.shift()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const node = nodes.find((item) => item.id === id);
        if (node?.type === CanvasNodeType.Config) return node;
        connections.filter((connection) => connection.toNodeId === id).forEach((connection) => queue.push(connection.fromNodeId));
    }
    return null;
}

export function sourceNodeReferenceImages(node: CanvasNodeData | null) {
    if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) return [];
    return [
        {
            id: node.id,
            name: `${node.title || node.id}.png`,
            type: node.metadata.mimeType || "image/png",
            dataUrl: node.metadata.content,
            storageKey: node.metadata.storageKey,
        },
    ];
}

export function isAudioFile(file: File) {
    return file.type.startsWith("audio/") || /\.(mp3|wav)$/i.test(file.name);
}

export function buildAngleLabel(params: CanvasImageAngleParams) {
    const horizontal = params.horizontalAngle === 0 ? i18n.t("canvas.generation.front") : params.horizontalAngle > 0 ? i18n.t("canvas.generation.rotateRight", { angle: params.horizontalAngle }) : i18n.t("canvas.generation.rotateLeft", { angle: Math.abs(params.horizontalAngle) });
    const pitch = params.pitchAngle === 0 ? i18n.t("canvas.generation.level") : params.pitchAngle > 0 ? i18n.t("canvas.generation.topDown", { angle: params.pitchAngle }) : i18n.t("canvas.generation.lowAngle", { angle: Math.abs(params.pitchAngle) });
    return i18n.t("canvas.generation.angleLabel", { horizontal, pitch, distance: params.cameraDistance.toFixed(1), lens: i18n.t(params.wideAngle ? "canvas.editors.wide" : "canvas.editors.standard") });
}

export function buildAnglePrompt(params: CanvasImageAngleParams) {
    return i18n.t("canvas.generation.anglePrompt", { angle: buildAngleLabel(params) });
}
