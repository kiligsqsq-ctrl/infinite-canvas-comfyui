import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { findContainingGroupId, findGroupDropTarget, nodeBounds, snapNodesIntoGroup } from "@/lib/canvas/canvas-node-geometry";

type PositionDelta = { dx: number; dy: number };
type Pointer = { clientX: number; clientY: number; altKey: boolean };

// Capture immutable starting positions once. Dragging a group moves its children together.
export function startNodeDrag(nodes: CanvasNodeData[], selected: Set<string>, start: Pointer, scale: number) {
    const groups = new Set(nodes.filter(node => node.type === CanvasNodeType.Group && selected.has(node.id)).map(node => node.id));
    const moved = nodes.filter(node => selected.has(node.id) || (node.metadata?.groupId && groups.has(node.metadata.groupId)));
    const positions = new Map(moved.map(node => [node.id, node.position]));
    const ids = new Set(positions.keys());
    const bounds = nodeBounds(moved);
    const xs: number[] = [], ys: number[] = [];
    for (const node of nodes) {
        if (ids.has(node.id)) continue;
        const { x, y } = node.position;
        xs.push(x, x + node.width / 2, x + node.width);
        ys.push(y, y + node.height / 2, y + node.height);
    }
    return { positions, ids, bounds, xs, ys, scale, x: start.clientX, y: start.clientY, hasMoved: false };
}

type Drag = ReturnType<typeof startNodeDrag>;

function snapAxis(min: number, max: number, delta: number, targets: number[], tolerance: number) {
    const candidates = [min + delta, (min + max) / 2 + delta, max + delta];
    let adjustment = Infinity;
    for (const target of targets) {
        for (const candidate of candidates) {
            const diff = target - candidate;
            if (Math.abs(diff) < Math.abs(adjustment)) adjustment = diff;
        }
    }
    if (Math.abs(adjustment) > tolerance) return { delta, guides: [] };
    const guides = new Set<number>();
    for (const target of targets) {
        for (const candidate of candidates) if (Math.abs(candidate + adjustment - target) < 0.5) guides.add(target);
    }
    return { delta: delta + adjustment, guides: [...guides] };
}

export function dragOffset(drag: Drag, event: Pointer) {
    const dx = (event.clientX - drag.x) / drag.scale;
    const dy = (event.clientY - drag.y) / drag.scale;
    if (event.altKey) return { dx, dy, guides: { x: [], y: [] } };
    const { left, right, top, bottom } = drag.bounds;
    const x = snapAxis(left, right, dx, drag.xs, 6 / drag.scale);
    const y = snapAxis(top, bottom, dy, drag.ys, 6 / drag.scale);
    return { dx: x.delta, dy: y.delta, guides: { x: x.guides, y: y.guides } };
}

export function moveDraggedNodes(nodes: CanvasNodeData[], drag: Drag, { dx, dy }: PositionDelta) {
    return nodes.map(node => {
        const initial = drag.positions.get(node.id);
        if (!initial) return node;
        const position = { x: initial.x + dx, y: initial.y + dy };
        return node.position.x === position.x && node.position.y === position.y ? node : { ...node, position };
    });
}

export function finishDraggedNodes(nodes: CanvasNodeData[], drag: Drag, offset: PositionDelta) {
    const moved = moveDraggedNodes(nodes, drag, offset);
    const target = findGroupDropTarget(drag.ids, moved);
    if (target) return snapNodesIntoGroup(drag.ids, moved, target);
    const groups = moved.filter(node => node.type === CanvasNodeType.Group);
    return moved.map(node => {
        if (!drag.ids.has(node.id) || node.type === CanvasNodeType.Group) return node;
        const groupId = findContainingGroupId(node, groups);
        if (node.metadata?.groupId === groupId) return node;
        return { ...node, metadata: { ...node.metadata, groupId } };
    });
}
