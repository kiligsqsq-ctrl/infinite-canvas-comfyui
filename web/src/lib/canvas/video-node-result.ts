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
