import { CanvasNodeType, type CanvasNodeData, type ConnectionHandle, type Position } from "@/types/canvas";

export function nodeBounds(nodes: CanvasNodeData[]) {
    return nodes.reduce(
        (acc, node) => ({
            left: Math.min(acc.left, node.position.x),
            top: Math.min(acc.top, node.position.y),
            right: Math.max(acc.right, node.position.x + node.width),
            bottom: Math.max(acc.bottom, node.position.y + node.height),
        }),
        { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
}

export function findGroupDropTarget(movedIds: Set<string>, nodes: CanvasNodeData[]) {
    if (nodes.some((node) => movedIds.has(node.id) && node.type === CanvasNodeType.Group)) return null;
    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    if (!movingNodes.length) return null;
    return (
        [...nodes].reverse().find((group) => {
            if (group.type !== CanvasNodeType.Group || movedIds.has(group.id)) return false;
            return movingNodes.some((node) => {
                const centerX = node.position.x + node.width / 2;
                const centerY = node.position.y + node.height / 2;
                return centerX >= group.position.x && centerX <= group.position.x + group.width && centerY >= group.position.y && centerY <= group.position.y + group.height;
            });
        }) || null
    );
}

export function snapNodesIntoGroup(movedIds: Set<string>, nodes: CanvasNodeData[], group: CanvasNodeData) {
    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    if (!movingNodes.length) return nodes;
    const pad = 24;
    const bounds = nodeBounds(movingNodes);
    const left = group.position.x + pad;
    const top = group.position.y + pad;
    const right = group.position.x + group.width - pad;
    const bottom = group.position.y + group.height - pad;
    const dx = bounds.right - bounds.left > right - left ? left - bounds.left : bounds.left < left ? left - bounds.left : bounds.right > right ? right - bounds.right : 0;
    const dy = bounds.bottom - bounds.top > bottom - top ? top - bounds.top : bounds.top < top ? top - bounds.top : bounds.bottom > bottom ? bottom - bounds.bottom : 0;
    return nodes.map((node) => {
        if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
        return { ...node, position: { x: node.position.x + dx, y: node.position.y + dy }, metadata: { ...node.metadata, groupId: group.id } };
    });
}

export function findContainingGroupId(node: CanvasNodeData, nodes: CanvasNodeData[]) {
    const centerX = node.position.x + node.width / 2;
    const centerY = node.position.y + node.height / 2;
    return (
        [...nodes]
            .reverse()
            .find((group) => group.type === CanvasNodeType.Group && group.id !== node.id && centerX >= group.position.x && centerX <= group.position.x + group.width && centerY >= group.position.y && centerY <= group.position.y + group.height)?.id ||
        undefined
    );
}

// Port-kind compatibility, adapted from T8-penguin-canvas `portTypes`: media sources must feed a compatible target.
const CONNECTION_SOURCE_KINDS: Record<string, "image" | "video" | "audio" | "text"> = {
    [CanvasNodeType.Image]: "image",
    [CanvasNodeType.Video]: "video",
    [CanvasNodeType.Audio]: "audio",
    [CanvasNodeType.Text]: "text",
};
const CONNECTION_ACCEPTED_KINDS: Record<string, ReadonlyArray<"image" | "video" | "audio" | "text">> = {
    [CanvasNodeType.Image]: ["image", "text"],
    [CanvasNodeType.Video]: ["image", "video", "audio", "text"],
    [CanvasNodeType.Audio]: ["audio", "text"],
    // Text generation also accepts images as vision input (LLM image questions).
    [CanvasNodeType.Text]: ["text", "image"],
    [CanvasNodeType.Config]: ["image", "video", "audio", "text"],
};

export function isConnectionKindCompatible(fromNode?: CanvasNodeData, toNode?: CanvasNodeData) {
    if (!fromNode || !toNode) return true;
    const accepted = CONNECTION_ACCEPTED_KINDS[String(toNode.type)];
    const sourceKind = CONNECTION_SOURCE_KINDS[String(fromNode.type)];
    // Unknown/plugin nodes and groups are not restricted.
    if (!accepted || !sourceKind) return true;
    return accepted.includes(sourceKind);
}

export function getConnectionTargetAnchor(node: CanvasNodeData, current: ConnectionHandle) {
    return {
        x: current.handleType === "source" ? node.position.x : node.position.x + node.width,
        y: node.position.y + node.height / 2,
    };
}

export function normalizeConnection(firstNodeId: string, secondNodeId: string, nodes: CanvasNodeData[], firstHandleType: "source" | "target") {
    const first = nodes.find((node) => node.id === firstNodeId);
    const second = nodes.find((node) => node.id === secondNodeId);
    return orderedConnection(first, second, firstHandleType);
}

function orderedConnection(first: CanvasNodeData | undefined, second: CanvasNodeData | undefined, firstHandleType: ConnectionHandle["handleType"]) {
    if (!first || !second || first.id === second.id) return null;
    if (first.type === CanvasNodeType.Group || second.type === CanvasNodeType.Group) return null;
    if (first.type === CanvasNodeType.Config && second.type === CanvasNodeType.Config) return null;
    return firstHandleType === "target"
        ? { fromNodeId: second.id, toNodeId: first.id }
        : { fromNodeId: first.id, toNodeId: second.id };
}

const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;

export function findConnectionDropTarget(nodes: CanvasNodeData[], current: ConnectionHandle, world: Position, zoom: number) {
    const first = nodes.find(node => node.id === current.nodeId);
    const scale = Math.max(zoom, 0.05);
    const padding = CONNECTION_NODE_HIT_PADDING / scale;
    const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
    let isNearNode = false;
    let bestNodeId: string | null = null;
    let bestPriority = Number.POSITIVE_INFINITY;
    for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        const anchor = getConnectionTargetAnchor(node, current);
        const dx = world.x - anchor.x;
        const dy = world.y - anchor.y;
        const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
        const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
        const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

        if (!hitsHandle && !hitsInside && !hitsExpanded) continue;
        isNearNode = true;
        if (!orderedConnection(first, node, current.handleType)) continue;
        const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
        if (priority < bestPriority) {
            bestNodeId = node.id;
            bestPriority = priority;
            if (!priority) break;
        }
    }
    return { nodeId: bestNodeId, isNearNode };
}
