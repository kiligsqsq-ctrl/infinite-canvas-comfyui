import { CanvasNodeType, type CanvasNodeData, type CanvasNodeHistoryItem, type CanvasNodeMetadata } from "@/types/canvas";

export function writesVideoInPlace(source?: CanvasNodeData) {
    return source?.type === CanvasNodeType.Video;
}

// A pending generation is a draft. Leave the playable file, layout, group and
// downstream connections alone until the replacement has been stored.
export function beginVideoNode(current: CanvasNodeData, draft: CanvasNodeData): CanvasNodeData {
    return {
        ...current,
        title: current.metadata?.content ? current.title : draft.title,
        metadata: {
            ...current.metadata, ...draft.metadata, errorDetails: undefined, comfyVideoJob: undefined,
            videoSource: current.metadata?.videoSource ?? (current.metadata?.content && !current.metadata.videoRetry?.taskId ? current.metadata.videoRetry : undefined),
        },
    };
}

export function remapCopiedPromptReferences(metadata: CanvasNodeData["metadata"], idMap: Map<string, string>) {
    if (!metadata) return undefined;
    const remap = (text?: string) => text?.replace(/@\[node:([^\]]+)\]/g, (token, id: string) => idMap.has(id) ? `@[node:${idMap.get(id)}]` : token);
    const nodeId = (id: string) => idMap.get(id) ?? id;
    const versions = <T extends { nodeId: string }>(items: T[]) => items.map(item => ({ ...item, nodeId: nodeId(item.nodeId) }));
    const refs = <T extends { id: string }>(items: T[]) => items.map(item => ({ ...item, id: nodeId(item.id) }));
    const receipt = (record: CanvasNodeMetadata["generationReceipt"]) => record && ({
        ...record, images: versions(record.images), videos: versions(record.videos), audios: versions(record.audios),
    });
    const source = (value: CanvasNodeMetadata["videoSource"]) => value && ({
        ...value, taskId: undefined, deliveryId: undefined, receipt: receipt(value.receipt),
        prompt: remap(value.prompt) ?? "", editorPrompt: remap(value.editorPrompt),
        images: refs(value.images), videos: refs(value.videos), audios: refs(value.audios),
    });
    return {
        ...metadata, content: remap(metadata.content), prompt: remap(metadata.prompt), composerContent: remap(metadata.composerContent),
        generationReceipt: receipt(metadata.generationReceipt), videoSource: source(metadata.videoSource),
        history: metadata.history?.map(item => ({ ...item, videoSource: source(item.videoSource) })),
        groupId: metadata.groupId ? idMap.get(metadata.groupId) : undefined, videoRetry: undefined, comfyVideoJob: undefined,
        ...(metadata.status === "loading" && { status: metadata.content ? "success" as const : "idle" as const, errorDetails: undefined }),
        images: metadata.images?.map(image => image.status === "loading" ? { ...image, status: "idle" as const } : image),
    };
}

export function restoreVideoVersion(node: CanvasNodeData, item: CanvasNodeHistoryItem, content = item.content) {
    const { storageKey, mimeType, naturalWidth, naturalHeight, durationMs, bytes, videoSource } = item;
    const options = videoSource?.options;
    return replaceVideoContent(node, {
        content, storageKey, mimeType, naturalWidth, naturalHeight, durationMs, bytes,
        comfyVideoJob: undefined, videoRetry: videoSource,
        prompt: videoSource?.editorPrompt ?? videoSource?.prompt ?? "", composerContent: undefined,
        model: options?.model, size: options?.size, seconds: options?.videoSeconds,
        vquality: options?.vquality, generateAudio: options?.videoGenerateAudio, watermark: options?.videoWatermark,
        references: videoSource ? [
            ...videoSource.images.map((ref) => ref.storageKey || ref.dataUrl),
            ...videoSource.videos.map((ref) => ref.storageKey || ref.url),
            ...videoSource.audios.map((ref) => ref.storageKey || ref.url),
        ].filter((url): url is string => Boolean(url)) : undefined,
    }, item);
}

export function replaceVideoContent(node: CanvasNodeData, replacement: CanvasNodeMetadata, restored?: CanvasNodeHistoryItem): CanvasNodeData {
    const { content, storageKey, mimeType, naturalWidth, naturalHeight, durationMs, bytes, history = [] } = node.metadata ?? {};
    const previous = history.filter((item) => item !== restored);
    if (content && (storageKey ? storageKey !== replacement.storageKey : content !== replacement.content)) {
        previous.push({ videoSource: node.metadata?.videoSource, content, storageKey, mimeType, naturalWidth, naturalHeight, durationMs, bytes, createdAt: new Date().toISOString() });
    }
    return {
        ...node,
        metadata: {
            ...node.metadata,
            videoSource: restored ? restored.videoSource : node.metadata?.videoRetry,
            ...replacement,
            history: previous.slice(-8),
            status: "success",
            errorDetails: undefined,
            missingMedia: false,
        },
    };
}
