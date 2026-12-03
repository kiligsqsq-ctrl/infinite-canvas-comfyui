import axios from "axios";

import { getH3PromptEnhancedReferences, h3ReferenceKinds, isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { isComfyFrameCountInput } from "@/lib/canvas/comfy-workflow-bindings";
import { isDesktopRuntime } from "@/lib/desktop-runtime";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import type { AiConfig, ModelCapability } from "@/stores/use-config-store";
import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping, ComfyWorkflowPreset } from "@/types/comfy-workflow";
import { bearerAuthHeaders } from "./auth-headers";

export type ComfyWorkflowCompatibility = {
    requiredNodeTypes: string[];
    missingNodeTypes: string[];
};

export type ComfyMediaReference = {
    name: string;
    type: string;
    url: string;
    blob?: Blob;
};

type RunComfyWorkflowArgs = {
    workflowId: string;
    capability: Exclude<ModelCapability, "text">;
    config: AiConfig;
    prompt: string;
    images?: Array<Blob | string>;
    videos?: ComfyMediaReference[];
    audios?: ComfyMediaReference[];
    params?: Record<string, unknown>;
    signal?: AbortSignal;
};

type ComfyOutputFile = {
    filename: string;
    subfolder?: string;
    type?: string;
    format?: string;
};

export async function checkComfyWorkflowCompatibility(baseUrl: string, apiKey: string | undefined, workflow: ComfyWorkflow): Promise<ComfyWorkflowCompatibility> {
    const comfyUrl = normalizeComfyUrl(baseUrl);
    const headers = bearerAuthHeaders(apiKey);
    let installedNodeTypesData: Record<string, unknown> | null = null;
    let lastError: unknown = null;
    // /object_info is the standard endpoint; some proxies only expose /api/object_info.
    for (const path of ["/object_info", "/api/object_info"]) {
        try {
            const response = await axios.get<Record<string, unknown>>(`${comfyUrl}${path}`, { headers, timeout: 8000 });
            installedNodeTypesData = response.data || {};
            break;
        } catch (error) {
            lastError = error;
        }
    }
    if (!installedNodeTypesData) {
        const status = (lastError as { response?: { status?: number } })?.response?.status;
        if (status === 502 || status === 503) {
            throw new Error(`检查失败（HTTP ${status}）：ComfyUI 或网关暂时不可用。此检查只是提示，不影响生成，可以直接保存。`);
        }
        throw new Error(errorDetail(lastError));
    }
    const installedNodeTypes = new Set(Object.keys(installedNodeTypesData));
    const requiredNodeTypes = Array.from(new Set(Object.values(workflow).map((node) => node.class_type?.trim()).filter((value): value is string => Boolean(value)))).sort();
    return { requiredNodeTypes, missingNodeTypes: requiredNodeTypes.filter((nodeType) => !installedNodeTypes.has(nodeType)) };
}

export async function runComfyWorkflow({ workflowId, capability, config, prompt, images = [], videos = [], audios = [], params = {}, signal }: RunComfyWorkflowArgs): Promise<Blob> {
    const preset = await requireComfyWorkflowPreset(workflowId, capability);
    const workflow = cloneWorkflow(preset.workflow);
    const mapping = preset.mapping;
    const comfyUrl = normalizeComfyUrl(config.baseUrl);
    const headers = bearerAuthHeaders(config.apiKey);

    const h3Uploads = isH3PromptEnhancedWorkflow(workflow) ? prepareH3ReferenceUploads(workflow, { image: images, video: videos, audio: audios }) : undefined;
    try {
        await axios.get(`${comfyUrl}/system_stats`, { headers, signal });
    } catch (error) {
        const hint = isDesktopRuntime() ? "请确认服务已启动且地址可访问。" : "请确认服务已启动并允许跨域访问。";
        throw new Error(`无法连接 ComfyUI（${comfyUrl}）。${hint}${errorDetail(error)}`);
    }

    // Pre-flight check: a workflow with reference slots but zero connected media would otherwise fail inside ComfyUI
    // with an unreadable error after all slot nodes get removed.
    const referenceSlotCount = (mapping.imageSlots?.length || 0) + (mapping.videoSlots?.length || 0) + (mapping.audioSlots?.length || 0);
    if (!h3Uploads && referenceSlotCount > 0 && images.length + videos.length + audios.length === 0) {
        throw new Error(`这个工作流包含 ${referenceSlotCount} 个参考素材槽位，但本次生成没有连接任何参考素材。请先把图片/视频/音频连到生成节点上，再重新生成。`);
    }

    setBinding(workflow, mapping.prompt, prompt);
    applyDurationBinding(workflow, mapping, params);
    // Write the resolution first: custom width/height handling may remove the resolution node afterwards.
    const resolution = Number.parseFloat(String(params.resolution || ""));
    setBinding(workflow, mapping.resolution, Number.isFinite(resolution) ? resolution : params.resolution);
    const requestedSize = String(params.ratio || params.size || "1:1");
    if (!applyCustomDimensions(workflow, mapping.ratio, requestedSize)) setRatioBinding(workflow, mapping.ratio, requestedSize);
    applyDirectSizeBindings(workflow, mapping, params);
    setBinding(workflow, mapping.seed, Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

    if (h3Uploads) {
        await Promise.all(h3Uploads.map(async ({ kind, index, value, loaders }) => {
            const path = await uploadInput(value, kind, index, comfyUrl, headers, signal);
            for (const loader of loaders) setBinding(workflow, loader, path);
        }));
    } else {
        await applySlots(workflow, mapping.imageSlots || [], images, "image", comfyUrl, headers, signal);
        await applySlots(workflow, mapping.videoSlots || [], videos, "video", comfyUrl, headers, signal);
        await applySlots(workflow, mapping.audioSlots || [], audios, "audio", comfyUrl, headers, signal);
    }

    // Submit with one automatic prune: broken output branches in the user's workflow (disconnected save nodes etc.)
    // make ComfyUI ignore the whole prompt, so drop those branch outputs and retry once.
    const outputNodeId = String(mapping.outputNodeId || "");
    const submitOnce = async (candidate: ComfyWorkflow, allowPrune: boolean): Promise<string> => {
        try {
            const response = await axios.post<{ prompt_id?: string }>(
                `${comfyUrl}/prompt`,
                { prompt: candidate, client_id: createUniqueId("canvas") },
                { headers: { ...headers, "Content-Type": "application/json" }, signal },
            );
            if (!response.data?.prompt_id) throw new Error("ComfyUI 没有返回任务 ID");
            return response.data.prompt_id;
        } catch (error) {
            const nodeErrors = extractNodeErrors(error);
            if (nodeErrors) {
                const hasOutputNodeError = nodeErrors.has(outputNodeId);
                const prunable = [...nodeErrors.entries()].filter(([nodeId]) => nodeId !== outputNodeId);
                if (allowPrune && prunable.length && !hasOutputNodeError) {
                    for (const [nodeId] of prunable) delete candidate[nodeId];
                    return submitOnce(candidate, false);
                }
                const summary = [...nodeErrors.entries()].map(([nodeId, info]) => `${nodeId}（${info.class_type || "节点"}）：${info.errors.map((item) => item.message || item.type).join("；")}`).join(" | ");
                throw new Error(`ComfyUI 校验工作流失败：${summary}。${hasOutputNodeError ? "你的保存节点依赖不完整（常见原因：模型/LoRA 文件名与实际文件不一致、节点输入未连接），请到 ComfyUI 里修正后重新导入工作流。" : ""}`);
            }
            throw new Error(`ComfyUI 拒绝了工作流：${errorDetail(error)}`);
        }
    };
    const promptId = await submitOnce(workflow, !h3Uploads);
    const cancelListener = () => void cancelComfyPrompt(comfyUrl, headers, promptId);
    if (signal?.aborted) cancelListener();
    else signal?.addEventListener("abort", cancelListener, { once: true });

    try {
        const outputFile = await waitForComfyOutput(comfyUrl, headers, promptId, mapping.outputNodeId, capability, signal);
        const query = new URLSearchParams({ filename: outputFile.filename, subfolder: outputFile.subfolder || "", type: outputFile.type || "output" });
        try {
            return (
                await axios.get<Blob>(`${comfyUrl}/view?${query.toString()}`, {
                    headers,
                    responseType: "blob",
                    signal,
                })
            ).data;
        } catch (error) {
            throw new Error(`从 ComfyUI 下载生成结果失败：${errorDetail(error)}`);
        }
    } finally {
        signal?.removeEventListener("abort", cancelListener);
    }
}

async function requireComfyWorkflowPreset(workflowId: string, capability: Exclude<ModelCapability, "text">): Promise<ComfyWorkflowPreset> {
    const preset = await getComfyWorkflowPreset(workflowId);
    if (!preset) throw new Error("找不到这个 ComfyUI 工作流，请重新导入并映射");
    if (preset.capability !== capability) throw new Error(`工作流输出类型是${capabilityLabel(preset.capability)}，不能用于${capabilityLabel(capability)}`);
    return preset;
}

function normalizeComfyUrl(baseUrl: string) {
    const comfyUrl = baseUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(comfyUrl)) throw new Error("Base URL 必须是 ComfyUI 地址，例如 http://127.0.0.1:8188");
    return comfyUrl;
}

function cloneWorkflow(workflow: ComfyWorkflow): ComfyWorkflow {
    return typeof structuredClone === "function" ? structuredClone(workflow) : (JSON.parse(JSON.stringify(workflow)) as ComfyWorkflow);
}

function setBinding(workflow: ComfyWorkflow, binding: ComfyInputBinding | undefined, value: unknown) {
    if (!binding || value === undefined) return;
    const node = workflow[binding.nodeId];
    if (!node?.inputs) throw new Error(`映射节点 ${binding.nodeId} 不存在`);
    node.inputs[binding.inputName] = value;
}

function removeNodeAndReferences(workflow: ComfyWorkflow, nodeId: string) {
    delete workflow[nodeId];
    for (const node of Object.values(workflow)) {
        for (const [name, value] of Object.entries(node.inputs || {})) {
            if (Array.isArray(value) && String(value[0]) === String(nodeId)) delete node.inputs[name];
        }
    }
}

function applyCustomDimensions(workflow: ComfyWorkflow, binding: ComfyInputBinding | undefined, value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match || !binding) return false;
    const sourceNodeId = String(binding.nodeId);
    const sourceNode = workflow[sourceNodeId];
    if (!/resolution|size|dimension/i.test(`${sourceNode?.class_type || ""} ${sourceNode?._meta?.title || ""}`)) return false;
    const width = Number(match[1]);
    const height = Number(match[2]);
    let replaced = false;
    for (const node of Object.values(workflow)) {
        for (const [name, input] of Object.entries(node.inputs || {})) {
            if (!Array.isArray(input) || String(input[0]) !== sourceNodeId) continue;
            if (Number(input[1]) === 0) {
                node.inputs[name] = width;
                replaced = true;
            }
            if (Number(input[1]) === 1) {
                node.inputs[name] = height;
                replaced = true;
            }
        }
    }
    if (replaced) delete workflow[sourceNodeId];
    return replaced;
}

function applyDurationBinding(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping, params: Record<string, unknown>) {
    if (!mapping.duration) return;
    const seconds = Math.max(1, Number(params.seconds) || 1);
    // Frame-count inputs need seconds × fps; second-based inputs take the seconds directly.
    if (isComfyFrameCountInput(mapping.duration.inputName)) {
        const fpsBinding = mapping.fps;
        const fpsValue = fpsBinding ? Number(workflow[fpsBinding.nodeId]?.inputs?.[fpsBinding.inputName]) : NaN;
        const fps = Number.isFinite(fpsValue) && fpsValue > 0 ? fpsValue : 16;
        setBinding(workflow, mapping.duration, Math.max(1, Math.round(seconds * fps)));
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

type ComfyNodeErrors = Map<string, { class_type?: string; errors: Array<{ message?: string; type?: string }> }>;

function prepareH3ReferenceUploads(workflow: ComfyWorkflow, references: Record<(typeof h3ReferenceKinds)[number], Array<Blob | string | ComfyMediaReference>>) {
    const { slots, error, workflow: normalizedWorkflow } = getH3PromptEnhancedReferences(workflow);
    if (error) throw new Error(`MiniMax-H3 提示词强化工作流的参考映射有误：${error}。请在 ComfyUI 中检查参考连线后重新导出 API 工作流。`);
    if (h3ReferenceKinds.some((kind) => slots[kind].length) && !h3ReferenceKinds.some((kind) => references[kind].length)) {
        throw new Error("当前 MiniMax-H3 提示词强化工作流需要参考素材。请把要用的素材连到生成节点后再生成。");
    }
    Object.assign(workflow, normalizedWorkflow);
    const unusedLoaders = new Set<string>();
    const uploads = h3ReferenceKinds.flatMap((kind) => {
        const values = references[kind];
        if (values.length > slots[kind].length) {
            throw new Error(`当前工作流最多支持 ${slots[kind].length} 个${kindLabel(kind)}参考，实际收到 ${values.length} 个`);
        }
        for (const slot of slots[kind].slice(values.length)) {
            for (const binding of slot.inputs) delete workflow[binding.nodeId].inputs[binding.inputName];
            for (const loader of slot.loaders) unusedLoaders.add(loader.nodeId);
        }
        return values.map((value, index) => ({ kind, index, value, loaders: slots[kind][index].loaders }));
    });
    for (const [nodeId, node] of Object.entries(workflow)) {
        if (unusedLoaders.has(nodeId)) continue;
        for (const [inputName, value] of Object.entries(node.inputs)) {
            if (Array.isArray(value) && value.length === 2 && typeof value[1] === "number" && unusedLoaders.has(String(value[0]))) {
                throw new Error(`未使用的参考素材还连接到节点 ${nodeId} 的 ${inputName}。请检查工作流连线，避免沿用旧素材。`);
            }
        }
    }
    for (const nodeId of unusedLoaders) delete workflow[nodeId];
    return uploads;
}

function extractNodeErrors(error: unknown): ComfyNodeErrors | null {
    const data = (error as { response?: { data?: unknown } })?.response?.data;
    if (!data || typeof data !== "object") return null;
    const nodeErrors = (data as { node_errors?: unknown }).node_errors;
    if (!nodeErrors || typeof nodeErrors !== "object") return null;
    const map: ComfyNodeErrors = new Map();
    for (const [nodeId, value] of Object.entries(nodeErrors as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const record = value as { class_type?: unknown; errors?: unknown };
        const errors = Array.isArray(record.errors)
            ? record.errors.filter((item): item is { message?: string; type?: string } => Boolean(item && typeof item === "object"))
            : [];
        map.set(nodeId, { class_type: typeof record.class_type === "string" ? record.class_type : undefined, errors });
    }
    return map.size ? map : null;
}

async function applySlots(
    workflow: ComfyWorkflow,
    bindings: ComfyInputBinding[],
    values: Array<Blob | string | ComfyMediaReference>,
    kind: "image" | "video" | "audio",
    comfyUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
) {
    if (values.length > bindings.length) throw new Error(`当前工作流最多支持 ${bindings.length} 个${kindLabel(kind)}参考，实际收到 ${values.length} 个`);
    const paths = await Promise.all(values.map((value, index) => uploadInput(value, kind, index, comfyUrl, headers, signal)));
    bindings.forEach((binding, index) => {
        if (paths[index]) setBinding(workflow, binding, paths[index]);
    });
    // Remove unused slot loaders together with nodes that only live off them (e.g. the resize chain in front of
    // each reference input); removing loaders alone leaves dangling resizers that fail ComfyUI validation.
    const unusedNodeIds = new Set(bindings.filter((_, index) => !paths[index]).map((binding) => String(binding.nodeId)));
    if (unusedNodeIds.size) removeSlotNodesWithDependents(workflow, unusedNodeIds);
}

function removeSlotNodesWithDependents(workflow: ComfyWorkflow, loaderIds: Set<string>) {
    const toRemove = new Set(loaderIds);
    let changed = true;
    while (changed) {
        changed = false;
        for (const [nodeId, node] of Object.entries(workflow)) {
            if (toRemove.has(nodeId)) continue;
            const linkInputs = Object.values(node.inputs || {}).filter((input): input is unknown[] => Array.isArray(input) && input.length === 2 && typeof input[1] === "number");
            if (!linkInputs.length) continue;
            const onlyFromRemoving = linkInputs.every((input) => toRemove.has(String(input[0])));
            if (onlyFromRemoving) {
                toRemove.add(nodeId);
                changed = true;
            }
        }
    }
    for (const nodeId of toRemove) removeNodeAndReferences(workflow, nodeId);
}

async function uploadInput(value: Blob | string | ComfyMediaReference, kind: "image" | "video" | "audio", index: number, comfyUrl: string, headers: Record<string, string>, signal?: AbortSignal) {
    // Pass image blobs directly: converting large images to data: URLs exceeds the browser data-URL limit and
    // makes fetch fail with a misleading network error.
    const media = value instanceof Blob ? { url: "", blob: value, name: `reference_${index + 1}` } : typeof value === "string" ? { url: value, name: `reference_${index + 1}` } : value;
    const blob = await mediaBlob(media, `第 ${index + 1} 个${kindLabel(kind)}`, signal);
    const suffix = extensionFor(media.name, blob.type, kind === "image" ? ".png" : kind === "video" ? ".mp4" : ".wav");
    const form = new FormData();
    form.append("image", blob, `${createUniqueId(`canvas_${kind}_${index + 1}`)}${suffix}`);
    form.append("type", "input");
    form.append("subfolder", "infinite-canvas");
    form.append("overwrite", "true");
    let uploaded: { name?: string; subfolder?: string };
    try {
        uploaded = (
            await axios.post<{ name?: string; subfolder?: string }>(`${comfyUrl}/upload/image`, form, {
                headers,
                signal,
            })
        ).data;
    } catch (error) {
        throw new Error(`上传第 ${index + 1} 个${kindLabel(kind)}素材到 ComfyUI 失败：${errorDetail(error)}`);
    }
    if (!uploaded.name) throw new Error("ComfyUI 上传接口没有返回文件名");
    return [uploaded.subfolder, uploaded.name].filter(Boolean).join("/");
}

async function mediaBlob(media: { url: string; blob?: Blob }, label: string, signal?: AbortSignal) {
    if (media.blob instanceof Blob) return media.blob;
    if (!media.url) throw new Error(`${label}没有可读取的文件`);
    let response: Response;
    try {
        response = await fetch(media.url, { signal });
    } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(`读取${label}失败：${describeNetworkError(error instanceof Error ? error.message : String(error))}。如果素材来自旧画布，可能是文件引用已失效，请重新导入或重新生成该素材。`);
    }
    if (!response.ok) throw new Error(`读取${label}失败（HTTP ${response.status}）`);
    return response.blob();
}

async function waitForComfyOutput(comfyUrl: string, headers: Record<string, string>, promptId: string, outputNodeId: string, capability: Exclude<ModelCapability, "text">, signal?: AbortSignal) {
    const startedAt = Date.now();
    const deadline = startedAt + 3_600_000;
    for (;;) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let history: Record<string, unknown>;
        try {
            history = (await axios.get<Record<string, unknown>>(`${comfyUrl}/history/${encodeURIComponent(promptId)}`, { headers, signal })).data;
        } catch (error) {
            if (signal?.aborted) throw error;
            throw new Error(`查询 ComfyUI 任务进度失败：${errorDetail(error)}`);
        }
        const entry = history[promptId] as Record<string, unknown> | undefined;
        if (entry) {
            const status = entry.status as { status_str?: string; completed?: boolean; messages?: unknown[] } | undefined;
            if (status?.status_str === "error") throw new Error(`ComfyUI 执行失败：${historyError(status.messages)}`);
            const outputs = entry.outputs as Record<string, unknown> | undefined;
            const output = outputs?.[outputNodeId];
            const files = collectOutputFiles(output);
            const file = findOutputFile(files, capability);
            if (file) return file;
            // The mapped output node may be disabled/bypassed; fall back to any output file the job produced.
            const fallbackFile = findOutputFile(collectOutputFiles(outputs), capability);
            if (fallbackFile) return fallbackFile;
            if (status?.completed === true || status?.status_str === "success") {
                const summary = Object.entries(outputs || {})
                    .map(([nodeId, value]) => {
                        const names = collectOutputFiles(value).flatMap((item) => ((item as { filename?: string }).filename ? [(item as { filename: string }).filename] : []));
                        return `${nodeId}: ${names.length ? names.slice(0, 2).join("、") : "空"}`;
                    })
                    .slice(0, 6)
                    .join("；");
                throw new Error(`输出节点 ${outputNodeId} 没有返回${capabilityLabel(capability)}文件（ComfyUI 实际输出：${summary || "无"}）。请确认工作流里的保存节点没有被禁用，或到 ComfyUI 里查看该任务。`);
            }
        }
        // A task missing from both history and the queue will never appear (ComfyUI restarted or queue cleared).
        // Only judge loss when the queue format is recognizable; unknown formats keep waiting on history.
        if (Date.now() - startedAt > 30_000) {
            try {
                const queue = (await axios.get<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(`${comfyUrl}/queue`, { headers, signal })).data;
                const entries = [...(queue.queue_running || []), ...(queue.queue_pending || [])];
                const recognized = entries.filter((item): item is unknown[] => Array.isArray(item) && item.length > 1);
                const unknownFormat = entries.length > 0 && recognized.length === 0;
                if (!unknownFormat) {
                    const inQueue = recognized.some((item) => String(item[1]) === String(promptId));
                    if (!inQueue) throw new Error("ComfyUI 任务已丢失（可能 ComfyUI 重启或队列被清空），请重新生成");
                }
            } catch (error) {
                if (error instanceof Error && error.message.includes("任务已丢失")) throw error;
                // A failed queue check is non-fatal; keep waiting on history.
            }
        }
        if (Date.now() >= deadline) throw new Error("ComfyUI 工作流等待超时");
        await delay(2500, signal);
    }
}

function collectOutputFiles(output: unknown): unknown[] {
    const files: unknown[] = [];
    const visit = (value: unknown) => {
        if (Array.isArray(value)) {
            value.forEach(visit);
            return;
        }
        if (!value || typeof value !== "object") return;
        const record = value as Record<string, unknown>;
        if (typeof record.filename === "string") {
            files.push(record);
            return;
        }
        Object.values(record).forEach(visit);
    };
    visit(output);
    return files;
}

function findOutputFile(files: unknown[], capability: Exclude<ModelCapability, "text">): ComfyOutputFile | null {
    const candidates = files.filter((file): file is ComfyOutputFile => Boolean(file && typeof file === "object" && "filename" in file && typeof (file as ComfyOutputFile).filename === "string"));
    if (capability === "image") {
        return candidates.find((file) => /\.(png|jpe?g|bmp|webp|gif|avif|tiff?)(\?.*)?$/i.test(file.filename)) ?? candidates[0] ?? null;
    }
    const pattern = capability === "audio"
        ? /\.(mp3|wav|flac|ogg|opus|m4a|aac|aiff?|wma)(\?.*)?$/i
        : /\.(mp4|mov|webm|mkv|m4v|avi|mpg|mpeg|gif)(\?.*)?$/i;
    return candidates.find((file) => pattern.test(file.filename))
        ?? candidates.find((file) => typeof file.format === "string" && file.format.toLowerCase().startsWith(`${capability}/`))
        ?? null;
}

function historyError(messages: unknown[] | undefined) {
    const failure = messages?.find((item) => Array.isArray(item) && item[0] === "execution_error") as [string, { exception_message?: string; exception_type?: string }] | undefined;
    return failure?.[1]?.exception_message || failure?.[1]?.exception_type || "未知错误";
}

async function cancelComfyPrompt(comfyUrl: string, headers: Record<string, string>, promptId: string) {
    try {
        const response = await fetch(`${comfyUrl}/api/jobs/${encodeURIComponent(promptId)}/cancel`, { method: "POST", headers });
        if (response.ok) return;
    } catch {
        // Fall through to the standard ComfyUI queue endpoints.
    }
    try {
        await fetch(`${comfyUrl}/queue`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ delete: [promptId] }) });
        const queueResponse = await fetch(`${comfyUrl}/queue`, { headers });
        if (!queueResponse.ok) return;
        const queue = (await queueResponse.json()) as { queue_running?: unknown[] };
        const isRunning = (queue.queue_running || []).some((item) => Array.isArray(item) && String(item[1]) === String(promptId));
        if (isRunning) await fetch(`${comfyUrl}/interrupt`, { method: "POST", headers });
    } catch {
        // Cancellation is best effort because ComfyUI variants expose different endpoints.
    }
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function extensionFor(name: string, type: string, fallback: string) {
    const existing = name.match(/\.([a-z0-9]{1,8})$/i);
    if (existing) return `.${existing[1].toLowerCase()}`;
    const byMime: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/flac": ".flac", "audio/ogg": ".ogg" };
    return byMime[type.toLowerCase()] || fallback;
}

function createUniqueId(prefix: string) {
    const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    return `${prefix}_${id}`;
}

function errorDetail(error: unknown) {
    if (axios.isAxiosError(error)) {
        const data = error.response?.data;
        if (typeof data === "string") return describeNetworkError(data);
        if (data) {
            try {
                return JSON.stringify(data);
            } catch {
                return describeNetworkError(error.message);
            }
        }
        return describeNetworkError(error.message);
    }
    return describeNetworkError(error instanceof Error ? error.message : String(error));
}

// Turn browser fetch failures into something actionable for the canvas user.
function describeNetworkError(message: string) {
    if (/failed to fetch|network error|fetch failed|load failed/i.test(message)) {
        return "网络请求失败，无法连接 ComfyUI。请确认 ComfyUI 正在运行、接口地址正确，稍后重试。";
    }
    return message;
}

function capabilityLabel(capability: string) {
    return capability === "image" ? "图片" : capability === "audio" ? "音频" : capability === "video" ? "视频" : "文本";
}

function kindLabel(kind: "image" | "video" | "audio") {
    return kind === "image" ? "图片" : kind === "video" ? "视频" : "音频";
}
