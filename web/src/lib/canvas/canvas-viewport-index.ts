import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

type Bounds = { viewLeft: number; viewTop: number; viewRight: number; viewBottom: number };
type Box = { left: number; top: number; right: number; bottom: number };
const CELL = 1024;

// Coordinates stay in canvas space so a pan or zoom only looks up the affected tiles.
// Huge groups and cross-canvas edges go into one overflow list, never millions of buckets.
function cells(box: Box, limit: number, visit: (key: string) => void) {
    const x0 = Math.floor(box.left / CELL), x1 = Math.floor(box.right / CELL);
    const y0 = Math.floor(box.top / CELL), y1 = Math.floor(box.bottom / CELL);
    if (![x0, x1, y0, y1].every(Number.isSafeInteger) || x1 < x0 || y1 < y0 ||
        (x1 - x0 + 1) * (y1 - y0 + 1) > limit) return false;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) visit(x + ":" + y);
    return true;
}

function partition<T>(items: T[], box: (item: T) => Box | undefined, scan: boolean, inclusive = false) {
    const intersects = (item: T, rect: Box) => {
        const b = box(item);
        if (!b) return false;
        return inclusive
            ? b.right >= rect.left && b.left <= rect.right && b.bottom >= rect.top && b.top <= rect.bottom
            : b.right > rect.left && b.left < rect.right && b.bottom > rect.top && b.top < rect.bottom;
    };
    const all = (rect: Box) => items.filter(item => intersects(item, rect));
    // On drag or resize the layout changes each frame; avoid rebuilding an index just to query it once.
    if (scan || items.length < 240) return all;
    const buckets = new Map<string, number[]>();
    const overflow: number[] = [];
    items.forEach((item, index) => {
        const bounds = box(item);
        if (!bounds) return;
        if (!cells(bounds, 32, key => {
            const bucket = buckets.get(key);
            if (bucket) bucket.push(index);
            else buckets.set(key, [index]);
        })) overflow.push(index);
    });
    return (rect: Box) => {
        const candidates = new Set(overflow);
        if (!cells(rect, 512, key => buckets.get(key)?.forEach(i => candidates.add(i))) || candidates.size > items.length / 2) return all(rect);
        // Restore paint order. Never use tile order to pick or renumber references.
        return [...candidates].sort((a, b) => a - b).map(i => items[i]).filter(item => intersects(item, rect));
    };
}

export function buildCanvasViewportIndex(
    nodes: CanvasNodeData[], connections: CanvasConnection[], nodeById: ReadonlyMap<string, CanvasNodeData>,
    collapsedGroups: ReadonlySet<string>, liveLayout = false,
) {
    const visibleNodes = partition(nodes, node => {
        if (node.metadata?.groupId && collapsedGroups.has(node.metadata.groupId)) return;
        const { x, y } = node.position;
        return { left: x, top: y, right: x + node.width, bottom: y + node.height };
    }, liveLayout);
    const visibleEdges = partition(connections, edge => {
        const from = nodeById.get(edge.fromNodeId), to = nodeById.get(edge.toNodeId);
        if (!from || !to) return;
        const x = from.position.x + from.width, end = to.position.x;
        const y = from.position.y + from.height / 2, endY = to.position.y + to.height / 2;
        // A visible Bezier can have both endpoints outside the view.
        const bend = Math.max(Math.abs(x - end) / 2, 50);
        return { left: Math.min(x, end - bend), right: Math.max(x + bend, end), top: Math.min(y, endY), bottom: Math.max(y, endY) };
    }, liveLayout, true);
    return ({ viewLeft, viewRight, viewTop, viewBottom }: Bounds) => {
        const rect = { left: viewLeft, right: viewRight, top: viewTop, bottom: viewBottom };
        return { visibleNodes: visibleNodes(rect), visibleConnections: visibleEdges(rect) };
    };
}
