import { buildNodeGenerationInputs } from "@/components/canvas/canvas-node-generation";
import { buildNodeMentionReferences, buildReferenceConnectionLabels } from "@/lib/canvas/canvas-resource-references";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

// One index per immutable graph. Visible elements request only what they render;
// the underlying queries always see the full graph, including offscreen sources.
export function createCanvasRenderIndex(nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const inputs = new Map<string, ReturnType<typeof buildNodeGenerationInputs>>();
    const mentions = new Map<string, ReturnType<typeof buildNodeMentionReferences>>();
    const labels = new Map<string, Map<string, string>>();
    return {
        inputs(nodeId: string) {
            if (!inputs.has(nodeId)) inputs.set(nodeId, buildNodeGenerationInputs(nodeId, nodes, connections));
            return inputs.get(nodeId)!;
        },
        mentions(node: CanvasNodeData) {
            if (!mentions.has(node.id)) mentions.set(node.id, buildNodeMentionReferences(node, nodes, connections));
            return mentions.get(node.id)!;
        },
        label(edge: CanvasConnection) {
            if (!labels.has(edge.toNodeId)) labels.set(edge.toNodeId, buildReferenceConnectionLabels(edge.toNodeId, nodes, connections));
            return labels.get(edge.toNodeId)!.get(edge.id);
        },
    };
}
