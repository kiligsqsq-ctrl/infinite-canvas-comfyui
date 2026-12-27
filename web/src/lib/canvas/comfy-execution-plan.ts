import { createWorkflowReview, submissionDetails, type WorkflowReview } from "@/lib/canvas/comfy-submission-review";
import { planWorkflowReferences } from "@/lib/canvas/comfy-reference-plan";
import { validateMediaReferences, validateSubmittedGraph, validateWorkflowMapping, workflowBranch } from "@/lib/canvas/comfy-workflow-mapping";
import { isComfyFrameCountBinding, videoSizePolicy } from "@/lib/canvas/comfy-workflow-bindings";
import { videoPresetSize } from "@/lib/canvas/video-preset-size";
import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping, ComfyWorkflowPreset } from "@/types/comfy-workflow";

type Counts = { image: number; video: number; audio: number };

// Compile before any network I/O. Only upload paths may be substituted afterwards.
export function compileWorkflowPlan(preset: ComfyWorkflowPreset, counts: Counts, prompt: string, params: Record<string, unknown>, seed?: number, videoDurations: (number | undefined)[] = [], review?: WorkflowReview) {
    if ([counts.image, counts.video, counts.audio].some((n) => !Number.isSafeInteger(n) || n < 0)) throw new Error("参考数量无效。");
    const { mapping, capability } = preset;
    const active = workflowBranch(preset.workflow, mapping.outputNodeId);
    validateWorkflowMapping(active, mapping, capability);
    const total = counts.image + counts.video + counts.audio;
    const limits = [mapping.maxTotalReferences, ...Object.values(active).map(n => n.inputs.max_total_references)]
        .filter((limit): limit is number => typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0);
    const maxTotal = limits.length ? Math.min(...limits) : undefined;
    if (maxTotal && total > maxTotal) throw new Error(`参考素材总数为 ${total}，超过此工作流上限 ${maxTotal}。视频自带音轨不重复计算。`);
    const restricted = Object.values(active).some(n => n.inputs.reference_video_policy === "official_2_to_15s");
    const unknownDurations: number[] = [];
    if (restricted) for (let i = 0; i < counts.video; i++) {
        const ms = videoDurations[i];
        if (ms === undefined || !Number.isFinite(ms) || ms <= 0) unknownDurations.push(i + 1);
        else validateReferenceDuration(ms, i + 1);
    }
    let requested = String(params.ratio || params.size || "");
    if (capability === "video") {
        validateMediaReferences(prompt, counts);
        if (params.seconds !== undefined && !mapping.duration && !mapping.fixedDuration) {
            throw new Error("没有找到时长输入，请在高级映射中指定时长，或明确使用工作流固定时长。");
        }
        const policy = videoSizePolicy(mapping, requested);
        // A node may still carry a custom size from its previous workflow.
        // Never bypass an explicitly fixed selector by replacing its width/height links.
        if (policy.ratio === "工作流固定" && policy.resolution === "工作流固定") requested = "";
        else if (/^\d+x\d+$/i.test(requested) && (policy.ratio || policy.resolution)) {
            throw new Error("自定义宽高不能覆盖工作流的固定或未映射尺寸，请重新选择比例或分辨率预设。");
        }
        if (requested && !/^[1-9]\d*[:x][1-9]\d*$/i.test(requested)) throw new Error("视频比例或自定义宽高无效，请重新选择。");
        if (requested && policy.ratio === "未映射") throw new Error("视频比例未映射。请在高级映射中指定比例、宽高，或确认使用工作流固定比例。");
        if (params.resolution !== undefined && policy.resolution === "未映射") throw new Error("视频分辨率未映射。请在高级映射中指定分辨率、宽高，或确认使用工作流固定分辨率。");
        if (params.resolution !== undefined && (!Number.isFinite(Number(params.resolution)) || Number(params.resolution) <= 0)) throw new Error("视频分辨率无效，请重新选择。");
    }
    const { workflow, routes } = planWorkflowReferences(active, mapping, counts);
    setBinding(workflow, mapping.prompt, prompt);
    applyDurationBinding(workflow, mapping, params);
    const resolution = Number.parseFloat(String(params.resolution || ""));
    setBinding(workflow, mapping.resolution, Number.isFinite(resolution) ? resolution : params.resolution);
    if (mapping.width || !applyCustomDimensions(workflow, mapping.ratio, requested)) {
        if (/^\d+x\d+$/i.test(requested) && !mapping.width && (mapping.ratio || capability === "video" || /^\d+x\d+$/i.test(String(params.requestedSize || "")))) {
            throw new Error("当前工作流无法写入自定义宽高，请映射尺寸或改用比例预设。");
        }
        setRatioBinding(workflow, mapping.ratio, requested);
    }
    applyDirectSizeBindings(workflow, mapping, params);
    setBinding(workflow, mapping.seed, seed);
    const controls = [mapping.duration, mapping.width, mapping.height, mapping.ratio, mapping.resolution, mapping.seed]
        .filter((b): b is ComfyInputBinding => !!b && !!workflow[b.nodeId])
        .map((binding) => ({ ...binding, expected: workflow[binding.nodeId].inputs[binding.inputName] }));

    function materialize(paths: string[]) {
        if (paths.length !== routes.length) throw new Error("上传数量与本次参考计划不符。");
        // Never allow a later upload (or an edited preview) to mutate an earlier payload.
        const payload = structuredClone(workflow);
        const uploads = routes.flatMap(({ loaders }, i) =>
            loaders.map((loader) => {
                setBinding(payload, loader, paths[i]);
                return { loader, path: paths[i] };
            }),
        );
        const submitted = validateSubmittedGraph(payload, mapping, capability, prompt, uploads);
        for (const { nodeId, inputName, expected } of controls) {
            if (submitted[nodeId]?.inputs[inputName] !== expected) throw new Error(`提交参数 ${nodeId}.${inputName} 已改变或断开。`);
        }
        return submitted;
    }
    // Prove all slots survive graph pruning before uploading even one file.
    const prepared = materialize(routes.map((_, i) => "canvas:slot:" + i));
    review?.(prepared, mapping);
    return {
        routes, materialize, maxTotal, restricted, unknownDurations,
        async checkMissingDurations(probe: (index: number) => Promise<number | undefined>) {
            for (const ordinal of unknownDurations) {
                const ms = await probe(ordinal - 1);
                if (!ms || !Number.isFinite(ms)) throw new Error(`无法确认第 ${ordinal} 个参考视频的时长。此工作流要求 2～15 秒，请重新导入该视频。`);
                validateReferenceDuration(ms, ordinal);
            }
        },
        review: () => createWorkflowReview(prepared, mapping),
        get details() { return submissionDetails(prepared, mapping); },
    };
}

function validateReferenceDuration(ms: number, ordinal: number) {
    if (ms < 2000 || ms > 15000) throw new Error(`第 ${ordinal} 个参考视频为 ${ms / 1000} 秒，此工作流要求 2～15 秒。请先裁剪或更换参考视频。`);
}

function setBinding(workflow: ComfyWorkflow, binding: ComfyInputBinding | undefined, value: unknown) {
    if (!binding || value === undefined) return;
    const node = workflow[binding.nodeId];
    if (!node?.inputs) throw new Error(`映射节点 ${binding.nodeId} 不存在`);
    if (!Object.hasOwn(node.inputs, binding.inputName) || Array.isArray(node.inputs[binding.inputName])) {
        throw new Error(`节点 ${binding.nodeId} 的 ${binding.inputName} 不是可直接写入的参数，请重新识别工作流或选择上游参数。`);
    }
    node.inputs[binding.inputName] = value;
}

function applyCustomDimensions(workflow: ComfyWorkflow, binding: ComfyInputBinding | undefined, value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match || !binding) return false;
    const sourceNodeId = String(binding.nodeId);
    const sourceNode = workflow[sourceNodeId];
    if (!/^ResolutionSelector$/i.test(sourceNode?.class_type || "")) return false;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("自定义宽高无效。");
    let replacedWidth = false;
    let replacedHeight = false;
    for (const node of Object.values(workflow)) {
        for (const [name, input] of Object.entries(node.inputs || {})) {
            if (!Array.isArray(input) || String(input[0]) !== sourceNodeId) continue;
            if ((name === "width" && input[1] !== 0) || (name === "height" && input[1] !== 1)) throw new Error("尺寸选择器宽高端口错误。");
            if (input[1] === 0) {
                node.inputs[name] = width;
                replacedWidth = true;
            }
            if (input[1] === 1) {
                node.inputs[name] = height;
                replacedHeight = true;
            }
        }
    }
    if (replacedWidth !== replacedHeight) throw new Error("自定义宽高无法同时写入工作流。");
    const replaced = replacedWidth && replacedHeight;
    if (replaced && !Object.values(workflow).some((node) => Object.values(node.inputs).some((value) => Array.isArray(value) && String(value[0]) === sourceNodeId))) {
        delete workflow[sourceNodeId];
    }
    return replaced;
}

function applyDurationBinding(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping, params: Record<string, unknown>) {
    if (params.seconds === undefined || !mapping.duration) return;
    const seconds = Number(params.seconds);
    if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error("视频时长必须为正整数。");
    // Frame-count inputs need seconds × fps; second-based inputs take the seconds directly.
    if (isComfyFrameCountBinding(workflow, mapping.duration)) {
        const fpsBinding = mapping.fps;
        const fpsValue = fpsBinding ? Number(workflow[fpsBinding.nodeId]?.inputs?.[fpsBinding.inputName]) : NaN;
        if (!Number.isFinite(fpsValue) || fpsValue <= 0) throw new Error("时长输入为帧数，请在高级映射中指定成片帧率，避免秒数错误。");
        setBinding(workflow, mapping.duration, Math.max(1, Math.round(seconds * fpsValue)));
        return;
    }
    setBinding(workflow, mapping.duration, seconds);
}

function directSizeFromParams(params: Record<string, unknown>) {
    const requested = String(params.ratio || params.size || "");
    const megapixels = Number.parseFloat(String(params.resolution || ""));
    const custom = requested.match(/^(\d+)x(\d+)$/i);
    if (custom) return { width: Number(custom[1]), height: Number(custom[2]) };
    const ratio = requested.match(/^(\d+):(\d+)$/);
    if (!ratio) return null;
    const rw = Number(ratio[1]);
    const rh = Number(ratio[2]);
    if (!rw || !rh) return null;
    const exact = params.seconds !== undefined && videoPresetSize(requested, megapixels);
    if (exact) return exact;
    const pixels = Number.isFinite(megapixels) && megapixels > 0 ? megapixels * 1_000_000 : 1_000_000;
    return {
        width: Math.ceil(Math.sqrt(pixels * (rw / rh)) / 32) * 32,
        height: Math.ceil(Math.sqrt(pixels / (rw / rh)) / 32) * 32,
    };
}

function applyDirectSizeBindings(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping, params: Record<string, unknown>) {
    if (!mapping.width && !mapping.height) return;
    const size = directSizeFromParams(params);
    if (!size) return;
    if (![size.width, size.height].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("自定义宽高无效。");
    setBinding(workflow, mapping.width, size.width);
    setBinding(workflow, mapping.height, size.height);
}

function setRatioBinding(workflow: ComfyWorkflow, binding: ComfyInputBinding | undefined, value: string) {
    if (!binding) return;
    // Only ratio-shaped values belong in aspect_ratio inputs; custom sizes must go through applyCustomDimensions.
    if (!/^\d+:\d+$/.test(value)) return;
    const labels: Record<string, string> = {
        "1:1": "1:1 (Square)",
        "2:3": "2:3 (Portrait Photo)",
        "3:2": "3:2 (Photo)",
        "3:4": "3:4 (Portrait Standard)",
        "4:3": "4:3 (Standard)",
        "9:16": "9:16 (Portrait Widescreen)",
        "16:9": "16:9 (Widescreen)",
        "21:9": "21:9 (Ultrawide)",
    };
    const node = workflow[binding.nodeId];
    const current = node?.inputs?.[binding.inputName];
    const mapped = labels[value];
    setBinding(workflow, binding, mapped && (/resolutionselector/i.test(node?.class_type || "") || /^\d+:\d+\s*\(/.test(String(current || ""))) ? mapped : value);
}
