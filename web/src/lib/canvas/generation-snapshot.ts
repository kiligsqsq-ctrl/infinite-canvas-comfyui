import type { NodeGenerationContext } from "@/lib/canvas/canvas-node-generation";
import type { AiConfig } from "@/stores/use-config-store";
import { resolveModelChannel, resolveModelWorkflowId } from "@/stores/use-config-store";
import type { ComfyWorkflowPreset } from "@/types/comfy-workflow";
import { videoSizePolicy } from "@/lib/canvas/comfy-workflow-bindings";

function destination(config: AiConfig) {
    const channel = resolveModelChannel(config, config.model);
    const url = new URL(channel.baseUrl.includes("://") ? channel.baseUrl : "http://" + channel.baseUrl);
    // Never persist headers, credentials, query strings or the full channel config.
    return {
        channelId: channel.id,
        model: config.model,
        origin: url.origin,
        servicePath: channel.serviceType === "comfyui" ? url.pathname.replace(/\/+$/, "") || "/" : undefined,
        service: channel.serviceType || "api",
        format: channel.apiFormat,
        workflowId: resolveModelWorkflowId(config, config.model),
    };
}

export function generationReceipt(config: AiConfig, preset: ComfyWorkflowPreset | null | undefined, context: NodeGenerationContext) {
    const policy = preset?.capability === "video" ? videoSizePolicy(preset.mapping, config.size) : undefined;
    const versions = (items: { id: string; storageKey?: string }[]) => items.map((item) => ({ nodeId: item.id, storageKey: item.storageKey }));
    return {
        ...destination(config),
        workflowUpdatedAt: preset?.updatedAt,
        workflowName: preset?.name,
        outputNodeId: preset?.mapping.outputNodeId,
        prompt: context.prompt.trim(),
        size: policy?.ratio ?? config.size,
        resolution: policy?.resolution ?? config.vquality,
        seconds: preset?.mapping.fixedDuration && !preset.mapping.duration ? "工作流固定" : config.videoSeconds,
        images: versions(context.referenceImages),
        videos: versions(context.referenceVideos),
        audios: versions(context.referenceAudios),
    };
}
export type GenerationReceipt = ReturnType<typeof generationReceipt>;

export function assertReceiptTarget(receipt: GenerationReceipt, config: AiConfig) {
    const next = destination(config);
    if ((Object.keys(next) as (keyof typeof next)[]).some((key) => receipt[key] !== next[key])) {
        throw new Error("原任务的渠道、服务地址或工作流已经改变。已阻止重试，请重新选择并确认生成。");
    }
}

export function assertReceiptReferences(
    receipt: GenerationReceipt,
    references: {
        images: { storageKey?: string }[];
        videos: { storageKey?: string }[];
        audios: { storageKey?: string }[];
    },
) {
    for (const kind of ["images", "videos", "audios"] as const) {
        const expected = receipt[kind];
        const saved = references[kind];
        if (!Array.isArray(expected) || !Array.isArray(saved) || expected.length !== saved.length || expected.some((ref, i) => !ref || !saved[i] || ref.storageKey !== saved[i].storageKey)) {
            throw new Error("重试素材和原生成记录不一致，已阻止提交。请重新检查参考并点击生成。");
        }
    }
}

// Capture independent values before the first async operation. Never retain a live node object.
export function snapshotReferences(context: NodeGenerationContext): NodeGenerationContext {
    const copy = <T extends object>(items: T[]) => {
        const captured = items.map((item) => Object.freeze({ ...item }));
        Object.freeze(captured);
        return captured;
    };
    return Object.freeze({
        ...context,
        referenceImages: copy(context.referenceImages),
        referenceVideos: copy(context.referenceVideos),
        referenceAudios: copy(context.referenceAudios),
    });
}
