import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping } from "@/types/comfy-workflow";

// A pair of writable dimensions controls both fields. Otherwise each omitted
// control needs independent consent; an absent binding is not a fixed value.
export function videoSizePolicy(mapping: ComfyWorkflowMapping, size = "") {
    const direct = mapping.width && mapping.height;
    const custom = /^\d+x\d+$/i.test(size);
    return {
        ratio: direct || mapping.ratio ? undefined : mapping.fixedRatio ? "工作流固定" : "未映射",
        resolution: direct || mapping.resolution || (custom && mapping.ratio && !mapping.fixedResolution) ? undefined : mapping.fixedResolution ? "工作流固定" : "未映射",
    };
}

export function findH3ImageSizeBindings(workflow: ComfyWorkflow) {
    const entry = Object.entries(workflow).find(([, node]) =>
        /^MiniMaxH3ImageConditioning/i.test(node.class_type || "") && typeof node.inputs.width === "number" && typeof node.inputs.height === "number",
    );
    return entry ? { width: { nodeId: entry[0], inputName: "width" }, height: { nodeId: entry[0], inputName: "height" } } : undefined;
}

export function isComfyFrameCountInput(inputName: string) {
    return /^(?:length|num_frames|frame_count|frames|video_length)$/i.test(inputName);
}

export function isComfyFrameCountBinding(workflow: ComfyWorkflow, binding: ComfyInputBinding) {
    if (isComfyFrameCountInput(binding.inputName)) return true;
    // A numeric primitive feeding num_frames directly takes frames. When a math
    // node converts seconds to frames (e.g. H3 two-pass), leave its input in seconds.
    if (!/^(value|number|int|float)$/i.test(binding.inputName)) return false;
    return Object.values(workflow).some(node => Object.entries(node.inputs).some(([name, value]) =>
        isComfyFrameCountInput(name) && Array.isArray(value) && String(value[0]) === binding.nodeId && value[1] === 0));
}

export function findComfyFrameRateBinding(workflow: ComfyWorkflow, outputNodeId?: string): ComfyInputBinding | undefined {
    const choices: ComfyInputBinding[] = [];
    for (const [nodeId, node] of Object.entries(workflow)) {
        if (/load|preview/i.test(node.class_type || "")) continue;
        for (const [inputName, value] of Object.entries(node.inputs)) {
            if (!/^(fps|frame_rate)$/i.test(inputName)) continue;
            const upstream = Array.isArray(value) ? String(value[0]) : "";
            const source = workflow[upstream];
            const binding = typeof value === "number" ? { nodeId, inputName }
                : source && typeof source.inputs.value === "number" ? { nodeId: upstream, inputName: "value" } : undefined;
            if (!binding) continue;
            if (nodeId === outputNodeId) return binding;
            choices.push(binding);
        }
    }
    return choices.length === 1 ? choices[0] : undefined;
}
