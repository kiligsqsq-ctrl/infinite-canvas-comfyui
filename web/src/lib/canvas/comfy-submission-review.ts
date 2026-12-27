import { analyzeWorkflowUpscale } from "@/lib/canvas/comfy-workflow-upscale";
import { isComfyFrameCountBinding } from "@/lib/canvas/comfy-workflow-bindings";
import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping } from "@/types/comfy-workflow";

// This guard lives only in the open confirmation dialog. Do not copy graph values to a receipt or a log.
// Both passes use slot placeholders. Only the deliberately randomized field may differ on the next run.
export type WorkflowReview = (candidate: ComfyWorkflow, mapping: ComfyWorkflowMapping) => void;

function comparable(graph: ComfyWorkflow, mapping: ComfyWorkflowMapping) {
    const seed = mapping.seed;
    if (!seed) return JSON.stringify([mapping, graph]);
    const node = graph[seed.nodeId];
    return JSON.stringify([mapping, { ...graph, [seed.nodeId]: {
        ...node, inputs: { ...node.inputs, [seed.inputName]: null },
    } }]);
}

export function createWorkflowReview(graph: ComfyWorkflow, mapping: ComfyWorkflowMapping): WorkflowReview {
    const expected = comparable(graph, mapping);
    return (next, bindings) => {
        if (comparable(next, bindings) !== expected) throw new Error("工作流、参考位置或生成参数已变化，请重新核对后生成。");
    };
}

// Expose only values that can be proven from the pruned graph; never arbitrary workflow text or filenames.
export function submissionDetails(graph: ComfyWorkflow, mapping: ComfyWorkflowMapping) {
    const read = (binding?: ComfyInputBinding) => binding && graph[binding.nodeId]?.inputs[binding.inputName];
    const numeric = (binding: ComfyInputBinding | undefined, unit: string) => {
        const value = read(binding);
        if (!binding || (typeof value !== "number" && typeof value !== "string") || !Number.isFinite(Number(value)) || Number(value) <= 0) return;
        return `${Number(value)} ${unit} · #${binding.nodeId}`;
    };
    const output = graph[mapping.outputNodeId];
    const format = String(output.inputs.format ?? output.inputs.codec ?? "");
    const codec = /(?:h\.?264|avc|x264)/i.test(format) ? "H.264" : /(?:h\.?265|hevc|x265)/i.test(format) ? "H.265" : /av1/i.test(format) ? "AV1" : /vp9/i.test(format) ? "VP9" : "";
    const frameCount = mapping.duration && isComfyFrameCountBinding(graph, mapping.duration);
    const direct = Object.values(graph).find(n => /^MiniMaxH3.*Conditioning/i.test(n.class_type || "") && typeof n.inputs.width === "number" && typeof n.inputs.height === "number");
    const width = read(mapping.width) ?? direct?.inputs.width;
    const height = read(mapping.height) ?? direct?.inputs.height;
    return {
        output: "#" + mapping.outputNodeId + (codec ? " · " + codec : ""),
        duration: numeric(mapping.duration, frameCount ? "frames" : "s"),
        resolution: numeric(mapping.resolution, "MP") ?? (Number.isSafeInteger(width) && Number.isSafeInteger(height) ? width + " × " + height : undefined),
        seed: mapping.seed ? "#" + mapping.seed.nodeId : undefined,
        prompt: mapping.prompt ? "#" + mapping.prompt.nodeId : undefined,
        upscale: analyzeWorkflowUpscale(graph, mapping.outputNodeId),
    };
}
