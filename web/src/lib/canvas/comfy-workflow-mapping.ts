import { getH3PromptEnhancedReferences, getH3PromptEnhancedSlotMapping, isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { findComfyFrameCountBinding, findComfyFrameRateBinding, findH3ImageSizeBindings } from "@/lib/canvas/comfy-workflow-bindings";
import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping, ComfyWorkflowPreset } from "@/types/comfy-workflow";

type Capability = ComfyWorkflowPreset["capability"];
type Entry = [string, ComfyWorkflow[string]];

export function isMiniMaxH3Workflow(workflow: ComfyWorkflow) {
    return Object.values(workflow).some((node) => /minimax.*h3/i.test(node.class_type || ""));
}

function outputKind(name: string): Capability | undefined {
    if (/save.*(?:video|mp4|webm)|video.*(?:combine|save|output)|preview.*video/i.test(name)) return "video";
    if (/save.*audio|audio.*(?:save|output)|preview.*audio/i.test(name)) return "audio";
    if (/save.*image|image.*(?:save|output)|preview.*image/i.test(name)) return "image";
}

function outputs(workflow: ComfyWorkflow, capability?: Capability) {
    const matches = Object.entries(workflow).filter(([, node]) => {
        const kind = outputKind(node.class_type || "");
        return kind && (!capability || kind === capability);
    });
    const saved = matches.filter(([, node]) => !/preview/i.test(node.class_type || "") && node.inputs.save_output !== false);
    return saved.length ? saved : matches;
}

export function guessWorkflowCapability(workflow: ComfyWorkflow): Capability {
    const kinds = outputs(workflow).map(([, node]) => outputKind(node.class_type || ""));
    if (kinds.includes("video")) return "video";
    if (kinds.includes("audio")) return "audio";
    if (kinds.includes("image")) return "image";
    return Object.values(workflow).some(n => /^MiniMaxH3(?:Audio|Video)?Conditioning/i.test(n.class_type || "")) ? "video" : "image";
}

function linked(value: unknown) {
    return Array.isArray(value) && value.length === 2 && typeof value[1] === "number" ? String(value[0]) : undefined;
}

function checkGraph(workflow: ComfyWorkflow, capability: Capability, outputId: string) {
    const kind = outputKind(workflow[outputId].class_type || "");
    if (kind && kind !== capability) throw new Error(`节点 ${outputId} 的输出类型与当前工作流不一致，请选择对应的成品输出节点。`);
    const downstream = new Map<string, string[]>();
    const inputs = new Map<string, number>();
    for (const [id, node] of Object.entries(workflow)) {
        let degree = 0;
        for (const [key, value] of Object.entries(node.inputs)) {
            const source = linked(value);
            if (!source || !Array.isArray(value) || (typeof value[0] !== "string" && !Object.hasOwn(workflow, source))) continue;
            if (!Object.hasOwn(workflow, source) || !Number.isInteger(value[1]) || value[1] < 0) {
                throw new Error(`节点 ${id} 的 ${key} 连线无效，请检查来源节点 ${source} 和输出端口。`);
            }
            const children = downstream.get(source) ?? [];
            children.push(id);
            downstream.set(source, children);
            degree++;
        }
        inputs.set(id, degree);
    }
    if (!kind && downstream.has(outputId)) throw new Error(`节点 ${outputId} 仍是中间节点，请选择最终保存节点。`);
    const pending = [...inputs].filter(([, count]) => !count).map(([id]) => id);
    while (pending.length) {
        const id = pending.pop()!;
        inputs.delete(id);
        for (const next of downstream.get(id) ?? []) {
            const remaining = inputs.get(next)! - 1;
            inputs.set(next, remaining);
            if (!remaining) pending.push(next);
        }
    }
    if (inputs.size) throw new Error(`检测到循环连线，受影响的节点：${[...inputs.keys()].slice(0, 8).join("、")}。请在 ComfyUI 中断开循环后重新导出。`);
}

export function diagnoseWorkflow(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping, capability: Capability) {
    const candidates = outputs(workflow, capability).map(([id]) => id);
    const active = workflowBranch(workflow, mapping.outputNodeId);
    const ignored = Object.keys(workflow).length - Object.keys(active).length;
    const errors: string[] = [];
    if (!mapping.outputNodeId && candidates.length > 1) {
        errors.push(`发现多个输出节点：${candidates.join("、")}。请在高级映射中选择要取回的成品，画布将按该分支重新识别。`);
    } else {
        try {
            validateWorkflowMapping(active, mapping, capability);
        } catch (error) {
            errors.push(error instanceof Error ? error.message : "工作流映射无效");
        }
    }
    const managed = Boolean(mapping.outputNodeId && isH3PromptEnhancedWorkflow(active));
    let corrected = false;
    if (managed) {
        const analysis = getH3PromptEnhancedReferences(active);
        if (analysis.error) errors.push(`${analysis.error}。请检查 ComfyUI 的参考连线后重新导出。`);
        corrected = Object.keys(active).some(id => analysis.workflow[id] !== active[id]);
    }
    return { active, candidates, ignored, errors, corrected, managed };
}

// The mapper and the request builder must reject the same broken or conflicting bindings.
export function validateWorkflowMapping(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping, capability?: Capability) {
    if (!mapping.outputNodeId || !Object.hasOwn(workflow, mapping.outputNodeId)) throw new Error("找不到工作流输出节点，请检查映射。");
    if (capability) checkGraph(workflow, capability, mapping.outputNodeId);
    if (!mapping.prompt) throw new Error("找不到提示词输入，请在高级映射中指定正向提示词。");
    const used = new Set<string>();
    const check = ({ nodeId, inputName }: ComfyInputBinding) => {
        const value = workflow[nodeId]?.inputs[inputName];
        const key = JSON.stringify([nodeId, inputName]);
        if (used.has(key) || !["string", "number"].includes(typeof value) || /api[_-]?key|password|secret|access[_-]?token/i.test(inputName)) {
            throw new Error(`节点 ${nodeId} 的 ${inputName} 重复、不可写或不属于当前输出，请核对映射。`);
        }
        used.add(key);
        return value;
    };
    for (const field of ["prompt", "duration", "seed", "width", "height", "fps", "resolution", "ratio"] as const) {
        const binding = mapping[field];
        if (!binding) continue;
        const value = check(binding);
        if (field === "prompt" && typeof value !== "string") throw new Error("提示词必须映射到可编辑的文本字段。");
    }
    if (Boolean(mapping.width) !== Boolean(mapping.height)) throw new Error("宽度和高度需要成对设置。");
    const loaders = new Set<string>();
    for (const binding of [...mapping.imageSlots, ...mapping.videoSlots, ...mapping.audioSlots]) {
        if (loaders.has(binding.nodeId) || typeof check(binding) !== "string") {
            throw new Error(`节点 ${binding.nodeId} 的素材槽位重复或不是文件输入，请重新识别并核对参考槽位。`);
        }
        loaders.add(binding.nodeId);
    }
}

// Only follow data paths. A text field feeding a key, style or negative prompt is not the user's prompt.
function traceScalar(workflow: ComfyWorkflow, start: unknown, kind: "prompt" | "seconds" | "number", seen = new Set<string>()): ComfyInputBinding | undefined {
    const id = linked(start);
    if (!id || seen.has(id) || !workflow[id]) return;
    seen.add(id);
    const { inputs, class_type } = workflow[id];
    if (/show.*anything|display.*text|show.*text/i.test(class_type || "")) {
        return traceScalar(workflow, inputs.anything ?? inputs.text, kind, seen);
    }
    const fields = kind === "prompt" ? ["prompt", "text", "positive", "value", "string"] : ["seconds", "duration", "value", "number", "float", "int"];
    for (const key of fields) {
        const value = inputs[key];
        if (typeof value === (kind === "prompt" ? "string" : "number")) return { nodeId: id, inputName: key };
        if (linked(value)) return traceScalar(workflow, value, kind, seen);
    }
    const links = Object.entries(inputs).filter(([key, value]) => linked(value) && !/negative|key|token|model|clip|style|config|control_net|image|audio|mask|vae/i.test(key));
    if (links.length === 1) return traceScalar(workflow, links[0][1], kind, seen);
}

function findPrompt(workflow: ComfyWorkflow, entries: Entry[]) {
    const positive: ComfyInputBinding[] = [];
    for (const [nodeId, node] of entries) {
        for (const inputName of ["positive", "prompt"]) {
            const value = node.inputs[inputName];
            const binding = typeof value === "string" ? { nodeId, inputName } : traceScalar(workflow, value, "prompt");
            if (binding && !/negative|负面/i.test(node._meta?.title || "")) positive.push(binding);
        }
    }
    if (positive.length) return positive.every(p => p.nodeId === positive[0].nodeId && p.inputName === positive[0].inputName) ? positive[0] : undefined;
    const text = entries.filter(([, n]) => typeof n.inputs.text === "string" && !/negative|负面/i.test(n._meta?.title || ""));
    return text.length === 1 ? { nodeId: text[0][0], inputName: "text" } : undefined;
}

// Keep the original API JSON intact. For an explicit save node, reason only about its upstream graph.
export function workflowBranch(workflow: ComfyWorkflow, outputNodeId: string): ComfyWorkflow {
    const output = workflow[outputNodeId];
    if (!output || !outputKind(output.class_type || "") || /preview/i.test(output.class_type || "")) return workflow;
    const ids = new Set<string>();
    const pending = [outputNodeId];
    while (pending.length) {
        const id = pending.pop()!;
        if (ids.has(id) || !Object.hasOwn(workflow, id)) continue;
        ids.add(id);
        for (const value of Object.values(workflow[id].inputs)) {
            const source = linked(value);
            if (source) pending.push(source);
        }
    }
    return Object.fromEntries(Object.entries(workflow).filter(([id]) => ids.has(id)));
}

export function guessMapping(workflow: ComfyWorkflow, capability: Capability, selectedOutput?: string): ComfyWorkflowMapping {
    const candidates = outputs(workflow, capability);
    const outputNodeId = selectedOutput || (candidates.length === 1 ? candidates[0][0] : "");
    workflow = workflowBranch(workflow, outputNodeId);
    const entries = Object.entries(workflow);
    const h3 = entries.find(([, n]) => /^MiniMaxH3(?:Audio|Video|Image)?Conditioning/i.test(n.class_type || ""));
    const slots = (kind: Capability) => entries.flatMap(([nodeId, node]) => {
        const loader = new RegExp("load.*" + kind, "i").test(node.class_type || "");
        const inputName = typeof node.inputs[kind] === "string" ? kind :
            loader && Object.keys(node.inputs).find(key => /^(file|path|filename|file_path)$/i.test(key) && typeof node.inputs[key] === "string");
        return inputName ? [{ nodeId, inputName }] : [];
    });
    function scalar(pattern: RegExp, type: "number" | "string", skipResize = false) {
        for (const [nodeId, node] of entries) {
            if (skipResize && /upscale|resize|enlarge|super[\s-]*resolution/i.test(node.class_type || "")) continue;
            for (const [inputName, value] of Object.entries(node.inputs)) {
                if (!pattern.test(inputName)) continue;
                if (typeof value === type) return { nodeId, inputName };
                if (type === "number" && linked(value)) {
                    const binding = traceScalar(workflow, value, "number");
                    if (binding) return binding;
                }
            }
        }
    }
    const sizeNode = entries.find(([, n]) => /latent|empty|video|hunyuan|sd3|sdxl/i.test(n.class_type || "") &&
        !/upscale|resize|load/i.test(n.class_type || "") && typeof n.inputs.width === "number" && typeof n.inputs.height === "number");
    const size = (capability === "image" && findH3ImageSizeBindings(workflow)) || (sizeNode && {
        width: { nodeId: sizeNode[0], inputName: "width" }, height: { nodeId: sizeNode[0], inputName: "height" },
    });
    const h3Prompt = h3 && (typeof h3[1].inputs.prompt === "string" ? { nodeId: h3[0], inputName: "prompt" } : traceScalar(workflow, h3[1].inputs.prompt, "prompt"));
    const h3Duration = h3 && traceScalar(workflow, h3[1].inputs.length, "seconds");
    return {
        prompt: h3Prompt || findPrompt(workflow, entries),
        duration: capability === "video" ? h3Duration || findComfyFrameCountBinding(workflow) || scalar(/^(duration|seconds|length)$/i, "number") : undefined,
        ratio: scalar(/^(aspect[_\s-]*ratio|ratio)$/i, "string", true),
        resolution: scalar(/^megapixels?$/i, "number", true) || scalar(/^resolution$/i, "number", true),
        seed: scalar(/^(noise_)?seed$/i, "number"),
        ...size,
        fps: findComfyFrameRateBinding(workflow),
        imageSlots: slots("image"),
        videoSlots: slots("video"),
        audioSlots: slots("audio"),
        ...getH3PromptEnhancedSlotMapping(workflow),
        outputNodeId,
    };
}
