import type { CanvasNodeData, CanvasNodeHistoryItem, CanvasNodeImage, CanvasNodeMetadata } from "@/types/canvas";

type Version = Pick<CanvasNodeMetadata, "content" | "storageKey" | "mimeType" | "naturalWidth" | "naturalHeight" | "bytes">;

function versionOf({ content, storageKey, mimeType, naturalWidth, naturalHeight, bytes }: Version): Version {
    return { content, storageKey, mimeType, naturalWidth, naturalHeight, bytes };
}

// The node's version is the single source for the renderer, @, export and upload.
// Batch slots are alternative versions, never an independent display override.
export function selectImageVersion(meta: CanvasNodeMetadata, image: CanvasNodeImage): CanvasNodeMetadata {
    return { ...meta, ...versionOf(image), primaryImageId: image.id, status: image.status, missingMedia: image.missingMedia, errorDetails: image.errorDetails };
}

export function restoreImageVersion(node: CanvasNodeData, item: CanvasNodeHistoryItem, content: string): CanvasNodeData {
    const meta = node.metadata;
    if (!meta || !content || meta.status === "loading" || !meta.history?.includes(item)) return node;
    const previous = meta.content ? [{ ...versionOf(meta), content: meta.content, createdAt: new Date().toISOString() }] : [];
    const primaryImageId = meta.primaryImageId ?? meta.images?.[0]?.id;
    const version = { ...versionOf(item), content, missingMedia: false, status: "success" as const, errorDetails: undefined };
    const images = meta.images?.map((image) =>
        image.id !== primaryImageId
            ? image
            : {
                  ...image,
                  ...version,
                  storageKey: item.storageKey || "",
                  mimeType: item.mimeType || "",
                  naturalWidth: item.naturalWidth || 0,
                  naturalHeight: item.naturalHeight || 0,
                  bytes: item.bytes || 0,
              },
    );
    const history = [...meta.history.filter((entry) => entry !== item), ...previous].slice(-8);
    return { ...node, metadata: { ...meta, ...version, primaryImageId, images, history } };
}

export function removeBatchVersion(meta: CanvasNodeMetadata, id: string): CanvasNodeMetadata {
    const images = meta.images?.filter((image) => image.id !== id) || [];
    const next = { ...meta, images, count: images.length };
    if ((meta.primaryImageId ?? meta.images?.[0]?.id) !== id) return next;
    const replacement = images.find((image) => image.content && !image.missingMedia) ?? images[0];
    if (replacement) return selectImageVersion(next, replacement);
    return { ...next, ...versionOf({}), primaryImageId: undefined, status: "idle", missingMedia: false, errorDetails: undefined };
}
