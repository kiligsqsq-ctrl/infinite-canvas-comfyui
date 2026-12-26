import localforage from "localforage";
import { nanoid } from "nanoid";
import { canvasTransaction } from "./canvas-project-storage";

import { getH3PromptEnhancedSlotMapping, getH3PromptEnhancedReferences, isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { findComfyFrameRateBinding, findH3ImageSizeBindings } from "@/lib/canvas/comfy-workflow-bindings";
import { guessMapping, validateWorkflowMapping, workflowBranch } from "@/lib/canvas/comfy-workflow-mapping";
import type { ComfyWorkflow, ComfyWorkflowPreset } from "@/types/comfy-workflow";

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "comfy_workflows" });

export function prepareWorkflowPreset(input: Omit<ComfyWorkflowPreset, "id" | "updatedAt"> & { id?: string }) {
    parseComfyWorkflow(input.workflow);
    const preset = withWorkflowBindings({ ...input, id: input.id || `workflow:${nanoid()}`, updatedAt: new Date().toISOString() });
    const active = workflowBranch(preset.workflow, preset.mapping.outputNodeId);
    validateWorkflowMapping(active, preset.mapping, preset.capability);
    if (isH3PromptEnhancedWorkflow(active)) {
        const { error } = getH3PromptEnhancedReferences(active);
        if (error) throw new Error(error);
    }
    return preset;
}

// Drafts are immutable once referenced. Save them together; never replace an old workflow on Cancel.
export async function insertWorkflowPresets(presets: ComfyWorkflowPreset[]) {
    if (!presets.length) return;
    await store.ready();
    await canvasTransaction(["comfy_workflows"], tx => {
        const workflows = tx.objectStore("comfy_workflows");
        for (const preset of presets) workflows.add(preset, preset.id);
    });
}

export async function saveComfyWorkflowPreset(input: Omit<ComfyWorkflowPreset, "id" | "updatedAt"> & { id?: string }) {
    const preset = prepareWorkflowPreset(input);
    await store.setItem(preset.id, preset);
    return preset;
}

export async function getComfyWorkflowPreset(id: string, fullGraph = false) {
    const preset = await store.getItem<ComfyWorkflowPreset>(id);
    return preset && withWorkflowBindings(preset, fullGraph);
}

function withWorkflowBindings(preset: ComfyWorkflowPreset, fullGraph = true): ComfyWorkflowPreset {
    const mapping = { ...preset.mapping };
    const branch = workflowBranch(preset.workflow, mapping.outputNodeId);
    const slots = getH3PromptEnhancedSlotMapping(branch);
    if (slots) Object.assign(mapping, slots);
    // Repair a legacy guess only when it targets a wire, not a user-selected scalar.
    for (const field of ["prompt", "resolution", "duration", "seed"] as const) {
        const binding = mapping[field];
        if (!binding || !Array.isArray(preset.workflow[binding.nodeId]?.inputs[binding.inputName])) continue;
        const replacement = guessMapping(branch, preset.capability, mapping.outputNodeId)[field];
        if (replacement) mapping[field] = replacement;
    }
    if (preset.capability === "image" && (!mapping.width || !mapping.height)) {
        const size = findH3ImageSizeBindings(branch);
        mapping.width ??= size?.width;
        mapping.height ??= size?.height;
    }
    if (preset.capability === "video" && !mapping.duration && !mapping.fixedDuration) {
        mapping.duration = guessMapping(branch, "video", mapping.outputNodeId).duration;
    }
    if (preset.capability === "video" && mapping.duration) mapping.fps ??= findComfyFrameRateBinding(branch, mapping.outputNodeId);
    return { ...preset, workflow: fullGraph ? preset.workflow : branch, mapping };
}

export async function deleteComfyWorkflowPreset(id: string) {
    await store.removeItem(id);
}

export function parseComfyWorkflow(value: unknown): ComfyWorkflow {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("工作流 JSON 根节点必须是对象");
    const workflow = value as Record<string, unknown>;
    // ComfyUI's front-end "save" format (nodes/links arrays) is not the API format this app runs.
    if (Array.isArray(workflow.nodes) && (Array.isArray(workflow.links) || (workflow.links && typeof workflow.links === "object"))) {
        throw new Error("这是 ComfyUI 前端保存的工作流（UI 格式），不是 API 格式。请在 ComfyUI 里用「工作流 → 导出（API）」重新导出 JSON，再导入到这里。");
    }
    const entries = Object.entries(workflow);
    if (!entries.length) throw new Error("工作流中没有节点");
    for (const [nodeId, node] of entries) {
        if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error(`节点 ${nodeId} 格式不正确`);
        const candidate = node as { class_type?: unknown; inputs?: unknown };
        if (typeof candidate.class_type !== "string" || !candidate.class_type.trim()) throw new Error(`节点 ${nodeId} 缺少 class_type；请确认导出的是 API 格式工作流`);
        const inputs = candidate.inputs;
        if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new Error(`节点 ${nodeId} 缺少 inputs；请从 ComfyUI 导出 API 格式工作流`);
    }
    const nodeIds = new Set(entries.map(([nodeId]) => nodeId));
    for (const [nodeId, node] of entries) {
        for (const [inputName, input] of Object.entries((node as { inputs: Record<string, unknown> }).inputs)) {
            // API-format links normally serialize their source node ID as a string.
            // Numeric pairs can also be legitimate literal values (for example dimensions),
            // so only treat a numeric first item as a link when it names an existing node.
            if (!Array.isArray(input) || input.length !== 2 || typeof input[1] !== "number" || (typeof input[0] !== "string" && !(typeof input[0] === "number" && nodeIds.has(String(input[0]))))) continue;
            if (!nodeIds.has(String(input[0]))) throw new Error(`节点 ${nodeId} 的输入 ${inputName} 引用了不存在的节点 ${input[0]}`);
        }
    }
    return workflow as ComfyWorkflow;
}
