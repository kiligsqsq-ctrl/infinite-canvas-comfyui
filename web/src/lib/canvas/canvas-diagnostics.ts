import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

// Canvas inspector modelled on T8-penguin-canvas `workflowDoctor` (rule catalog + severity + fixability),
// adapted to this canvas data model.
export type CanvasDiagnosticSeverity = "error" | "warning" | "info";
export type CanvasDiagnosticFixability = "automatic" | "manual" | "none";

export type CanvasDiagnostic = {
    id: string;
    ruleId: string;
    severity: CanvasDiagnosticSeverity;
    title: string;
    detail: string;
    nodeIds: string[];
    edgeIds: string[];
    fixability: CanvasDiagnosticFixability;
};

export type CanvasDiagnosticHighlight = {
    nodeId: string;
    severity: CanvasDiagnosticSeverity;
    issueCount: number;
    ruleIds: string[];
};

const CANVAS_DOCTOR_RULES = [
    { id: "topology.dangling-edge", title: "悬空连线", defaultSeverity: "error", defaultFixability: "automatic" },
    { id: "topology.self-edge", title: "节点连接到自身", defaultSeverity: "error", defaultFixability: "automatic" },
    { id: "topology.duplicate-edge", title: "重复连线", defaultSeverity: "warning", defaultFixability: "automatic" },
    { id: "layout.invalid-position", title: "节点坐标无效", defaultSeverity: "error", defaultFixability: "automatic" },
    { id: "topology.isolated-node", title: "孤立节点", defaultSeverity: "info", defaultFixability: "none" },
] as const satisfies ReadonlyArray<{ id: string; title: string; defaultSeverity: CanvasDiagnosticSeverity; defaultFixability: CanvasDiagnosticFixability }>;

export const CANVAS_DOCTOR_RULE_COUNT = CANVAS_DOCTOR_RULES.length;

const RULE_BY_ID = new Map<string, { id: string; title: string; defaultSeverity: CanvasDiagnosticSeverity; defaultFixability: CanvasDiagnosticFixability }>(CANVAS_DOCTOR_RULES.map((rule) => [rule.id, rule]));

function createDiagnostic(ruleId: string, detail: string, nodeIds: string[] = [], edgeIds: string[] = []): CanvasDiagnostic {
    const rule = RULE_BY_ID.get(ruleId) ?? { id: ruleId, title: ruleId, defaultSeverity: "warning" as const, defaultFixability: "manual" as const };
    return {
        id: `${rule.id}:${edgeIds.join(",") || nodeIds.join(",") || detail}`,
        ruleId: rule.id,
        severity: rule.defaultSeverity,
        title: rule.title,
        detail,
        nodeIds,
        edgeIds,
        fixability: rule.defaultFixability,
    };
}

export function analyzeCanvas(nodes: CanvasNodeData[], connections: CanvasConnection[]): CanvasDiagnostic[] {
    const issues: CanvasDiagnostic[] = [];
    const nodeIds = new Set(nodes.map((node) => node.id));
    const pairCounts = new Map<string, CanvasConnection[]>();
    const connectedNodes = new Set<string>();

    for (const connection of connections) {
        const fromExists = nodeIds.has(connection.fromNodeId);
        const toExists = nodeIds.has(connection.toNodeId);
        if (!fromExists || !toExists) {
            issues.push(createDiagnostic("topology.dangling-edge", `连线连接了不存在的节点（${connection.fromNodeId} → ${connection.toNodeId}）`, [fromExists ? connection.toNodeId : connection.fromNodeId], [connection.id]));
            continue;
        }
        if (connection.fromNodeId === connection.toNodeId) {
            issues.push(createDiagnostic("topology.self-edge", "节点连接到了自身", [connection.fromNodeId], [connection.id]));
            continue;
        }
        const pairKey = [connection.fromNodeId, connection.toNodeId].sort().join("::");
        const bucket = pairCounts.get(pairKey) || [];
        bucket.push(connection);
        pairCounts.set(pairKey, bucket);
        connectedNodes.add(connection.fromNodeId);
        connectedNodes.add(connection.toNodeId);
    }

    for (const bucket of pairCounts.values()) {
        if (bucket.length > 1) {
            const [first, second] = bucket;
            issues.push(createDiagnostic("topology.duplicate-edge", "两个节点之间存在重复连线", [first.fromNodeId, first.toNodeId], bucket.map((connection) => connection.id)));
        }
    }

    for (const node of nodes) {
        if (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) {
            issues.push(createDiagnostic("layout.invalid-position", `节点「${node.title || node.id}」坐标无效`, [node.id]));
        }
        if (nodes.length > 1 && !connectedNodes.has(node.id)) {
            issues.push(createDiagnostic("topology.isolated-node", `节点「${node.title || node.id}」没有任何连线`, [node.id]));
        }
    }

    return issues;
}

// Node badges, mirroring T8's `buildWorkflowDoctorCanvasHighlights`.
export function buildCanvasDiagnosticHighlights(issues: readonly CanvasDiagnostic[]): CanvasDiagnosticHighlight[] {
    const rank: Record<CanvasDiagnosticSeverity, number> = { info: 0, warning: 1, error: 2 };
    const highlights = new Map<string, { severity: CanvasDiagnosticSeverity; issues: Set<string>; ruleIds: Set<string> }>();
    for (const issue of issues) {
        for (const nodeId of issue.nodeIds) {
            const current = highlights.get(nodeId);
            if (!current) {
                highlights.set(nodeId, { severity: issue.severity, issues: new Set([issue.id]), ruleIds: new Set([issue.ruleId]) });
                continue;
            }
            if (rank[issue.severity] > rank[current.severity]) current.severity = issue.severity;
            current.issues.add(issue.id);
            current.ruleIds.add(issue.ruleId);
        }
    }
    return [...highlights.entries()]
        .map(([nodeId, highlight]) => ({ nodeId, severity: highlight.severity, issueCount: highlight.issues.size, ruleIds: [...highlight.ruleIds].sort() }))
        .sort((left, right) => left.nodeId.localeCompare(right.nodeId));
}

// One-click fix for the automatic rules (dangling / self / duplicate edges, invalid positions).
export function fixCanvasDiagnostics(nodes: CanvasNodeData[], connections: CanvasConnection[], issues: readonly CanvasDiagnostic[]) {
    const removableEdgeIds = new Set<string>();
    const fixableNodeIds = new Set<string>();
    for (const issue of issues) {
        if (issue.fixability !== "automatic") continue;
        if (issue.ruleId === "topology.duplicate-edge") {
            issue.edgeIds.slice(1).forEach((edgeId) => removableEdgeIds.add(edgeId));
        } else if (issue.edgeIds.length) {
            issue.edgeIds.forEach((edgeId) => removableEdgeIds.add(edgeId));
        } else if (issue.ruleId === "layout.invalid-position") {
            issue.nodeIds.forEach((nodeId) => fixableNodeIds.add(nodeId));
        }
    }
    const nextConnections = connections.filter((connection) => !removableEdgeIds.has(connection.id));
    const nextNodes = nodes.map((node) => {
        if (!fixableNodeIds.has(node.id)) return node;
        const index = nodes.filter((item) => fixableNodeIds.has(item.id)).indexOf(node);
        return { ...node, position: { x: 80 + (index % 5) * 360, y: 80 + Math.floor(index / 5) * 280 } };
    });
    const fixedCount = removableEdgeIds.size + fixableNodeIds.size;
    return { nodes: nextNodes, connections: nextConnections, fixedCount };
}
