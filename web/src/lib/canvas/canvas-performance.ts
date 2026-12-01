// Performance mode, adapted from T8-penguin-canvas `utils/canvasPerformance.ts`.
export type CanvasPerformanceMode = "auto" | "balanced" | "performance";
export type EffectiveCanvasPerformanceMode = Exclude<CanvasPerformanceMode, "auto">;

export type CanvasPerformanceMetrics = {
    nodeCount: number;
    edgeCount: number;
    heavyMediaCount: number;
    hardwareConcurrency?: number;
    deviceMemoryGb?: number;
    prefersReducedMotion?: boolean;
};

export type CanvasPerformanceDecision = {
    requested: CanvasPerformanceMode;
    effective: EffectiveCanvasPerformanceMode;
    reason: "manual-balanced" | "manual-performance" | "very-large-graph" | "media-heavy" | "low-power-device" | "reduced-motion" | "normal-load";
    reasonLabel: string;
};

export function normalizeCanvasPerformanceMode(value: unknown): CanvasPerformanceMode {
    return value === "balanced" || value === "performance" ? value : "auto";
}

export function resolveCanvasPerformanceDecision(requestedValue: unknown, metrics: CanvasPerformanceMetrics): CanvasPerformanceDecision {
    const requested = normalizeCanvasPerformanceMode(requestedValue);
    if (requested === "balanced") {
        return { requested, effective: "balanced", reason: "manual-balanced", reasonLabel: "手动选择均衡模式" };
    }
    if (requested === "performance") {
        return { requested, effective: "performance", reason: "manual-performance", reasonLabel: "手动选择高性能模式" };
    }

    const nodeCount = Math.max(0, Math.trunc(metrics.nodeCount || 0));
    const edgeCount = Math.max(0, Math.trunc(metrics.edgeCount || 0));
    const heavyMediaCount = Math.max(0, Math.trunc(metrics.heavyMediaCount || 0));
    const hardwareConcurrency = Number(metrics.hardwareConcurrency || 0);
    const deviceMemoryGb = Number(metrics.deviceMemoryGb || 0);

    if (nodeCount >= 500 || edgeCount >= 700) {
        return { requested, effective: "performance", reason: "very-large-graph", reasonLabel: `超大画布：${nodeCount} 节点 / ${edgeCount} 连线` };
    }
    if (heavyMediaCount >= 30 || (nodeCount >= 180 && heavyMediaCount >= 12)) {
        return { requested, effective: "performance", reason: "media-heavy", reasonLabel: `重媒体负载：约 ${heavyMediaCount} 项媒体` };
    }
    if ((hardwareConcurrency > 0 && hardwareConcurrency <= 4 && nodeCount >= 96) || (deviceMemoryGb > 0 && deviceMemoryGb <= 4 && nodeCount >= 72)) {
        return { requested, effective: "performance", reason: "low-power-device", reasonLabel: "设备资源较紧张且画布较大" };
    }
    if (metrics.prefersReducedMotion) {
        return { requested, effective: "balanced", reason: "reduced-motion", reasonLabel: "系统偏好减少动画" };
    }
    return { requested, effective: "balanced", reason: "normal-load", reasonLabel: "常规负载" };
}
