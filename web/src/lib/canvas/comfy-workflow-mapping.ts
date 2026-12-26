import { getH3PromptEnhancedReferences, getH3PromptEnhancedSlotMapping, isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { isComfyFrameCountInput, findComfyFrameRateBinding, findH3ImageSizeBindings } from "@/lib/canvas/comfy-workflow-bindings";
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
    const writers = Object.entries(workflow).flatMap(([nodeId, node]) => {
        if (!/^MiniMaxH3(?:Audio|Video|Image)?Conditioning/i.test(node.class_type || "")) return [];
        const writer = typeof node.inputs.prompt === "string" ? { nodeId, inputName: "prompt" } : traceScalar(workflow, node.inputs.prompt, "prompt");
        if (!writer) throw new Error(`无法追踪 H3 节点 ${nodeId} 的提示词来源，请检查连线。`);
        return [writer];
    });
    if (writers.some(w => w.nodeId !== mapping.prompt?.nodeId || w.inputName !== mapping.prompt?.inputName)) {
        throw new Error("H3 各采样阶段必须共用映射的正向提示词输入，请检查提示词连线和映射。");
    }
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
    if (mapping.width?.inputName === "height" || mapping.height?.inputName === "width") throw new Error("宽度和高度的映射接反了。");
    if (capability === "video") validateH3Stages(workflow, mapping);
    const loaders = new Set<string>();
    for (const binding of [...mapping.imageSlots, ...mapping.videoSlots, ...mapping.audioSlots]) {
        if (loaders.has(binding.nodeId) || typeof check(binding) !== "string") {
            throw new Error(`节点 ${binding.nodeId} 的素材槽位重复或不是文件输入，请重新识别并核对参考槽位。`);
        }
        loaders.add(binding.nodeId);
    }
    const managed = isH3PromptEnhancedWorkflow(workflow) ? getH3PromptEnhancedReferences(workflow) : undefined;
    if (managed?.error) throw new Error(managed.error);
    for (const kind of ["image", "video", "audio"] as const) {
        const bindings = managed?.slots[kind].flatMap(slot => slot.loaders) ?? mapping[`${kind}Slots`];
        const inputs = mediaInputs(workflow, kind, true, !managed);
        for (const [index, { loader, targets }] of inputs.entries()) {
            const position = bindings.findIndex(b => b.nodeId === loader.nodeId && b.inputName === loader.inputName);
            if (position < 0) throw new Error(`节点 ${loader.nodeId} 的 ${loader.inputName} 未映射，可能沿用旧素材。请重新识别参考槽位。`);
            if (managed || !targets.length) continue;
            if (targets.some(t => t.order !== targets[0].order) || inputs.some((s,i) => i !== index && s.targets[0]?.order === targets[0].order)) {
                throw new Error(`节点 ${loader.nodeId} 的参考端口存在歧义，请检查首尾帧或编号连线。`);
            }
            if (position !== index) throw new Error(`参考顺序与 ${targets[0].inputName} 不一致，请重新识别并核对参考槽位。`);
        }
    }
}

// A later pass may depend on the first through a latent upscale. Validate provenance,
// never force the second pass (or the final VSR output) to equal the first dimensions.
function validateH3Stages(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping) {
    const same = (a: ComfyInputBinding | undefined, b: ComfyInputBinding | undefined) =>
        Boolean(a && b && a.nodeId === b.nodeId && a.inputName === b.inputName);
    function dependsOn(value: unknown, target: string, seen = new Set<string>()): boolean {
        const id = linked(value);
        if (!id || seen.has(id) || !workflow[id]) return false;
        if (id === target) return true;
        seen.add(id);
        return Object.values(workflow[id].inputs).some(input => dependsOn(input, target, seen));
    }
    for (const [nodeId, node] of Object.entries(workflow)) {
        if (!/^MiniMaxH3(?:Audio|Video)?Conditioning/i.test(node.class_type || "")) continue;
        const { inputs } = node;
        const length = ["length", "num_frames", "duration", "seconds"].find(key => Object.hasOwn(inputs, key));
        if (length && mapping.duration) {
            const source = typeof inputs[length] === "number" ? { nodeId, inputName: length } : traceScalar(workflow, inputs[length], "seconds");
            if (!same(source, mapping.duration)) throw new Error(`H3 节点 ${nodeId} 的时长未使用映射的秒数来源。请让各采样阶段共用时长控制。`);
        }
        for (const axis of ["width", "height"] as const) {
            if (!Object.hasOwn(inputs, axis)) continue;
            const input = inputs[axis];
            const sourceId = linked(input);
            if (sourceId && Array.isArray(input)) {
                const source = workflow[sourceId];
                const start = /^ResolutionSelector$/i.test(source.class_type || "") ? 0
                    : /^MiniMaxH3LearnedLatentUpscale/i.test(source.class_type || "") ? 1 : undefined;
                if (start !== undefined) {
                    if (input[1] !== start + Number(axis === "height") || linked(inputs[axis === "width" ? "height" : "width"]) !== sourceId) {
                        throw new Error(`H3 节点 ${nodeId} 的宽高端口不匹配，应接节点 ${sourceId} 的 ${start}、${start + 1} 号输出。`);
                    }
                    if (start === 0 && ((mapping.ratio && mapping.ratio.inputName !== "aspect_ratio" && mapping.ratio.nodeId === sourceId) ||
                        (mapping.resolution && mapping.resolution.inputName !== "megapixels" && mapping.resolution.nodeId === sourceId))) {
                        throw new Error("一采比例或百万像素映射错误，请重新识别尺寸输入。");
                    }
                }
            }
            const controls = mapping[axis] ? [mapping[axis]] : [mapping.ratio, mapping.resolution];
            for (const binding of controls) {
                if (!binding) continue;
                const fixed = same(binding, { nodeId, inputName: axis });
                if (!fixed && !dependsOn(inputs[axis], binding.nodeId)) throw new Error(`H3 节点 ${nodeId} 的 ${axis} 不受一采尺寸或放大链控制，请检查分辨率映射。`);
            }
        }
    }
}

export function validatePictureReferences(prompt: string, count: number) {
    for (const match of prompt.matchAll(/<Picture\s+(\d+)>/gi)) {
        const index = Number(match[1]);
        if (index < 1 || index > count) throw new Error(`提示词引用了 ${match[0]}，本次只提交 ${count} 张图片。请重新确认参考。`);
    }
}

export function validateSubmittedGraph(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping, capability: Capability, prompt: string, uploads: { loader: ComfyInputBinding; path: string }[]) {
    const branch = workflowBranch(workflow, mapping.outputNodeId);
    if (!branch[mapping.outputNodeId]) throw new Error("成品输出已断开。");
    checkGraph(branch, capability, mapping.outputNodeId);
    if (!mapping.prompt || branch[mapping.prompt.nodeId]?.inputs[mapping.prompt.inputName] !== prompt) throw new Error("最终提交的提示词与画布不一致。");
    for (const { loader, path } of uploads) {
        if (!path || branch[loader.nodeId]?.inputs[loader.inputName] !== path) throw new Error(`节点 ${loader.nodeId} 的素材与画布不一致或已断开。`);
    }
    for (const kind of ["image", "video", "audio"] as const) {
        for (const { loader } of mediaInputs(branch, kind, true, !isH3PromptEnhancedWorkflow(branch))) {
            if (!uploads.some(u => u.loader.nodeId === loader.nodeId && u.loader.inputName === loader.inputName)) {
                throw new Error(`最终提交包含未替换的素材节点 ${loader.nodeId}。`);
            }
        }
    }
    return branch;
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

// Follow a media port through single-source transforms. Do not infer an order from IDs.
export function mediaInputs(workflow: ComfyWorkflow, kind: Capability, strict = false, tracePorts = true) {
    const entries = Object.entries(workflow);
    const loaders = entries.flatMap(([nodeId, node]) => {
        const isLoader = new RegExp("load.*" + kind, "i").test(node.class_type || "");
        const field = typeof node.inputs[kind] === "string" || (isLoader && kind in node.inputs) ? kind :
            isLoader && Object.keys(node.inputs).find(key => /^(file|path|filename|file_path)$/i.test(key) || new RegExp("^" + kind + "_?(file|path|filename|url)$", "i").test(key));
        if (!field) {
            if (strict && new RegExp("^(?:vhs[_-]?)?load[_-]?" + kind + "(?:$|from|file|path|by|batch|[_ (])", "i").test(node.class_type || "")) {
                throw new Error(`无法识别素材加载节点 ${nodeId} 的文件字段，请检查输入映射。`);
            }
            return [];
        }
        const input = node.inputs[field];
        if (typeof input === "string") return [{ id: nodeId, loader: { nodeId, inputName: field } }];
        const source = workflow[linked(input) ?? ""];
        if (source && /^(?:PrimitiveString\w*|String|Text)$/i.test(source.class_type || "")) {
            const keys = ["value", "string", "text"].filter(key => typeof source.inputs[key] === "string");
            if (keys.length === 1) return [{ id: nodeId, loader: { nodeId: linked(input)!, inputName: keys[0] } }];
        }
        if (strict) throw new Error(`无法追踪素材加载节点 ${nodeId} 的文件来源，请检查连线。`);
        return [];
    });
    if (!tracePorts) return loaders.map(({ loader }) => ({ loader, targets: [] }));
    const ids = new Set(loaders.map(item => item.id));
    const ports = new Map<string, Array<ComfyInputBinding & { order: number }>>();
    for (const [nodeId, node] of entries) {
        for (const [inputName, wire] of Object.entries(node.inputs)) {
            const name = inputName.toLowerCase().split(".").pop()!;
            const numbered = name.match(new RegExp("^(?:ref(?:erence)?_?)?" + kind + "_?(\\d+)$"));
            const order = numbered ? Number(numbered[1]) : kind !== "image" ? undefined :
                /^(?:first|start)_?(?:image|frame)$/.test(name) ? 0 : /^(?:last|end)_?(?:image|frame)$/.test(name) ? 1 : undefined;
            if (order === undefined || !linked(wire)) continue;
            let id = linked(wire);
            const visited = new Set<string>();
            while (id && workflow[id] && !ids.has(id) && !visited.has(id)) {
                visited.add(id);
                const wires = Object.entries(workflow[id].inputs).filter(([, value]) => linked(value));
                const sources = wires.length === 1 ? wires : wires.filter(([key]) => /^(image|video|audio|input|pixels|frames|samples|source|images|value|input_1)$/i.test(key));
                id = sources.length === 1 ? linked(sources[0][1]) : undefined;
            }
            if (!id || !ids.has(id)) {
                if (strict && ids.size) throw new Error(`无法唯一追踪 ${nodeId}.${inputName} 的参考来源，请检查预处理连线。`);
                continue;
            }
            const targets = ports.get(id) ?? [];
            targets.push({ nodeId, inputName, order });
            ports.set(id, targets);
        }
    }
    const slots = loaders.map(({ id, loader }) => ({ loader, targets: ports.get(id) ?? [] }));
    return slots.sort((a, b) => (a.targets[0]?.order ?? Infinity) - (b.targets[0]?.order ?? Infinity));
}

// Keep the original API JSON intact. For an explicit save node, reason only about its upstream graph.
export function workflowBranch(workflow: ComfyWorkflow, outputNodeId: string): ComfyWorkflow {
    const output = workflow[outputNodeId];
    if (!output || !Object.hasOwn(workflow, outputNodeId)) return workflow;
    if (!outputKind(output.class_type || "") && Object.values(workflow).some(n => Object.values(n.inputs).some(v => linked(v) === outputNodeId))) return workflow;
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
    const slots = (kind: Capability) => mediaInputs(workflow, kind).map(({ loader }) => loader);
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
    function durationBinding() {
        const sources = new Map<string, ComfyInputBinding>();
        for (const [nodeId, node] of h3 ? [h3] : entries) {
            if (/load|preview/i.test(node.class_type || "")) continue;
            for (const [inputName, value] of Object.entries(node.inputs)) {
                if (!isComfyFrameCountInput(inputName) && !/^(duration|seconds)$/i.test(inputName)) continue;
                const binding = typeof value === "number" ? { nodeId, inputName } : traceScalar(workflow, value, "seconds");
                if (binding) sources.set(JSON.stringify(binding), binding);
            }
        }
        return sources.size === 1 ? [...sources.values()][0] : undefined;
    }
    return {
        prompt: h3Prompt || findPrompt(workflow, entries),
        duration: capability === "video" ? durationBinding() : undefined,
        ratio: scalar(/^(aspect[_\s-]*ratio|ratio)$/i, "string", true),
        resolution: scalar(/^megapixels?$/i, "number", true) || scalar(/^resolution$/i, "number", true),
        seed: scalar(/^(noise_)?seed$/i, "number"),
        ...size,
        fps: capability === "video" ? findComfyFrameRateBinding(workflow, outputNodeId) : undefined,
        imageSlots: slots("image"),
        videoSlots: slots("video"),
        audioSlots: slots("audio"),
        ...getH3PromptEnhancedSlotMapping(workflow),
        outputNodeId,
    };
}
