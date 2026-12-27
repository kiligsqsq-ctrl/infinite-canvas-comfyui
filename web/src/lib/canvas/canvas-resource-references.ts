import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import i18n from "@/i18n";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { imageToDataUrl } from "@/services/image-storage";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type CanvasResourceKind = "image" | "video" | "audio" | "text";

type IndexedEdge = { edge: CanvasConnection; order: number };
const nodeIndexes = new WeakMap<CanvasNodeData[], Map<string, CanvasNodeData>>();
const edgeIndexes = new WeakMap<CanvasConnection[], { incoming: Map<string, IndexedEdge[]>; outgoing: Map<string, IndexedEdge[]> }>();

function indexNodes(nodes: CanvasNodeData[]) {
    let index = nodeIndexes.get(nodes);
    if (!index) {
        index = new Map(nodes.map((node) => [node.id, node]));
        nodeIndexes.set(nodes, index);
    }
    return index;
}

function indexEdges(connections: CanvasConnection[]) {
    const existing = edgeIndexes.get(connections);
    if (existing) return existing;
    const incoming = new Map<string, IndexedEdge[]>(), outgoing = new Map<string, IndexedEdge[]>();
    connections.forEach((edge, order) => {
        const indexed = { edge, order };
        const starts = outgoing.get(edge.fromNodeId);
        if (starts) starts.push(indexed);
        else outgoing.set(edge.fromNodeId, [indexed]);
        const ends = incoming.get(edge.toNodeId);
        if (ends) ends.push(indexed);
        else incoming.set(edge.toNodeId, [indexed]);
    });
    const result = { incoming, outgoing };
    edgeIndexes.set(connections, result);
    return result;
}

export type CanvasResourceReference = {
    id: string;
    nodeId: string;
    kind: CanvasResourceKind;
    label: string;
    title: string;
    previewUrl?: string;
    text?: string;
    active: boolean;
};

export function buildNodeMentionReferences(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    if (node.type === CanvasNodeType.Text) {
        const byId = indexNodes(nodes);
        const targets = indexEdges(connections).outgoing.get(node.id) ?? [];
        const video = targets.find(({ edge }) => hasStableVideoReferences(byId.get(edge.toNodeId)));
        if (video) return labelResourceNodes(getGenerationResourceNodes(video.edge.toNodeId, nodes, connections).filter((item) => item.id !== node.id), true);
    }
    if (node.type === CanvasNodeType.Image || hasStableVideoReferences(node)) return labelResourceNodes(getGenerationResourceNodes(node.id, nodes, connections), true);
    return labelResourceNodes(getMentionResourceNodes(node.id, nodes, connections), true);
}

export function hasStableVideoReferences(node: CanvasNodeData | undefined) {
    return node?.type === CanvasNodeType.Video || (node?.type === CanvasNodeType.Config && node.metadata?.generationMode === "video");
}

export function buildCanvasResourceReferences(nodes: CanvasNodeData[]) {
    return labelResourceNodes(nodes, true);
}

export async function resolveCanvasReferenceImages(references: CanvasResourceReference[], nodes: CanvasNodeData[]) {
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    return Promise.all(references.filter((reference) => reference.kind === "image").map(async (reference) => {
        const node = nodesById.get(reference.nodeId);
        if (!node) throw new Error(i18n.t("canvas.referenceResourceMissing", { title: reference.title }));
        const metadata = node.metadata;
        const dataUrl = await imageToDataUrl({ storageKey: metadata?.storageKey, url: reference.previewUrl });
        if (!dataUrl.startsWith("data:image/")) throw new Error(i18n.t("canvas.referenceImageReadFailed", { title: reference.title }));
        const meta = metadata?.naturalWidth && metadata.naturalHeight
            ? { width: metadata.naturalWidth, height: metadata.naturalHeight, mimeType: metadata.mimeType || dataUrl.match(/^data:([^;]+)/)?.[1] || "image/png" }
            : await readImageMeta(dataUrl);
        return {
            id: `canvas:${node.id}`,
            name: reference.title,
            type: metadata?.mimeType || meta.mimeType,
            size: metadata?.bytes || getDataUrlByteSize(dataUrl),
            width: meta.width,
            height: meta.height,
            url: reference.previewUrl || dataUrl,
            dataUrl,
        };
    }));
}

export function getMentionResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const merged = mergeResourceNodes(getConnectedConfigResourceNodes(nodeId, nodes, connections), getContextResourceNodes(nodeId, nodes, connections));
    if (merged.length) return merged;
    const node = indexNodes(nodes).get(nodeId);
    return node && isResourceNode(node) ? [node] : [];
}

export function getGenerationResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], includeUnavailable = false) {
    // Merge the config-node references with the node's direct incoming references: keeping only one path silently
    // dropped directly connected media (or duplicated it when the same asset was connected twice).
    const byId = indexNodes(nodes);
    const target = byId.get(nodeId);
    // Editing an existing image is a self-edit, not a second invocation of its upstream recipe.
    // Keep textual instructions but don't label the parent image as the file being edited.
    if (target?.type === CanvasNodeType.Image && (target.metadata?.content || target.metadata?.missingMedia)) {
        const upstream = mergeResourceNodes(getConnectedConfigResourceNodes(nodeId, nodes, connections), getContextResourceNodes(nodeId, nodes, connections));
        return [target, ...upstream.filter(node => node.type === CanvasNodeType.Text)];
    }
    const imageTarget = target?.type === CanvasNodeType.Image;
    const stable = imageTarget || hasStableVideoReferences(target);
    if (!stable && !includeUnavailable) return mergeResourceNodes(getConnectedConfigResourceNodes(nodeId, nodes, connections), getContextResourceNodes(nodeId, nodes, connections));
    const incoming = indexEdges(connections).incoming;
    const direct = incoming.get(nodeId) ?? [];
    // Keep image nodes' existing config siblings, but assign ordinals by connection
    // order, never by layout or by which nodes happen to be visible.
    const configId = imageTarget ? configTargetId(nodeId, nodes, connections) : undefined;
    const inherited = imageTarget ? (configId ? incoming.get(configId) ?? [] : []) : direct.flatMap(({ edge }) =>
        byId.get(edge.fromNodeId)?.type === CanvasNodeType.Config ? incoming.get(edge.fromNodeId) ?? [] : []);
    const relevant = inherited.length ? [...direct, ...inherited].sort((a, b) => a.order - b.order) : direct;
    const seen = new Set<string>();
    return relevant.flatMap(({ edge: { fromNodeId } }) => {
        if (fromNodeId === nodeId || seen.has(fromNodeId)) return [];
        const node = byId.get(fromNodeId);
        const missingMedia = node && (!node.metadata?.content || node.metadata.missingMedia) &&
            (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio);
        if (!node || (!(includeUnavailable && missingMedia) && (!isResourceNode(node) || (node.type !== CanvasNodeType.Text && !node.metadata?.content)))) return [];
        seen.add(fromNodeId);
        return [node];
    });
}

function mergeResourceNodes(...groups: CanvasNodeData[][]) {
    const byId = new Map<string, CanvasNodeData>();
    for (const group of groups) {
        for (const node of group) {
            if (!byId.has(node.id)) byId.set(node.id, node);
        }
    }
    return [...byId.values()].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
}

export function buildReferenceConnectionLabels(targetNodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const target = indexNodes(nodes).get(targetNodeId);
    const stable = target?.type === CanvasNodeType.Image || hasStableVideoReferences(target);
    const resources = stable ? getGenerationResourceNodes(targetNodeId, nodes, connections) : getContextResourceNodes(targetNodeId, nodes, connections);
    const labelsByNodeId = new Map(labelResourceNodes(resources, true).map((reference) => [reference.nodeId, reference.label]));
    return new Map((indexEdges(connections).incoming.get(targetNodeId) ?? []).flatMap(({ edge: connection }) => {
        const label = labelsByNodeId.get(connection.fromNodeId);
        return label ? [[connection.id, label] as const] : [];
    }));
}

function getContextResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const byId = new Map<string, CanvasNodeData>();
    const nodeIndex = indexNodes(nodes);
    for (const { edge: connection } of indexEdges(connections).incoming.get(nodeId) ?? []) {
        const source = nodeIndex.get(connection.fromNodeId);
        // Duplicate edges to the same media node must not count as multiple references.
        if (source && isResourceNode(source) && !byId.has(source.id)) byId.set(source.id, source);
    }
    return [...byId.values()].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
}

function getConnectedConfigResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const configId = configTargetId(nodeId, nodes, connections);
    if (!configId) return [];
    return getContextResourceNodes(configId, nodes, connections).filter((node) => node.id !== nodeId);
}

function configTargetId(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const nodeIndex = indexNodes(nodes);
    return indexEdges(connections).outgoing.get(nodeId)?.find(({ edge }) => nodeIndex.get(edge.toNodeId)?.type === CanvasNodeType.Config)?.edge.toNodeId;
}

function labelResourceNodes(nodes: CanvasNodeData[], active: boolean) {
    const counts: Record<CanvasResourceKind, number> = { image: 0, video: 0, audio: 0, text: 0 };
    return nodes.flatMap((node): CanvasResourceReference[] => {
        const kind = resourceKind(node);
        if (!kind) return [];
        const resource = getNodeDefinition(node.type)?.resource?.(node);
        const index = counts[kind]++;
        const label = labelForKind(kind, index);
        return [
            {
                id: node.id,
                nodeId: node.id,
                kind,
                label,
                title: node.title || label,
                previewUrl: node.metadata?.content || resource?.url,
                text: resourceText(node),
                active,
            },
        ];
    });
}

function labelForKind(kind: CanvasResourceKind, index: number) {
    if (kind === "image") return imageReferenceLabel(index);
    if (kind === "video") return seedanceReferenceLabel("video", index);
    if (kind === "audio") return seedanceReferenceLabel("audio", index);
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function isResourceNode(node: CanvasNodeData) {
    return Boolean(resourceKind(node));
}

function resourceText(node: CanvasNodeData): string | undefined {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt;
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    return resource?.kind === "text" ? resource.text : undefined;
}

function resourceKind(node: CanvasNodeData): CanvasResourceKind | null {
    if (node.type === CanvasNodeType.Image && node.metadata?.content) return "image";
    if (node.type === CanvasNodeType.Video && node.metadata?.content) return "video";
    if (node.type === CanvasNodeType.Audio && node.metadata?.content) return "audio";
    if (node.type === CanvasNodeType.Text && (node.metadata?.content || node.metadata?.prompt)) return "text";
    // Plugin nodes declare their input eligibility through definition.resource.
    return getNodeDefinition(node.type)?.resource?.(node)?.kind || null;
}
