import axios from "axios";

import { compileWorkflowPlan } from "@/lib/canvas/comfy-execution-plan";
import { isDesktopRuntime, isLocalMediaTarget, localMediaPlaybackUrl } from "@/lib/desktop-runtime";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import type { AiConfig, ModelCapability } from "@/stores/use-config-store";
import type { ComfyWorkflow, ComfyWorkflowPreset } from "@/types/comfy-workflow";
import { bearerAuthHeaders } from "./auth-headers";
import { createQueueReader, type QueueState } from "./comfy-queue";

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

export type ComfyVideoJob = { promptId: string; pendingClientId?: string; origin: string; servicePath?: string; outputNodeId?: string; outputReady?: boolean };

function unconfirmed(message: string) {
    const error = new Error(message);
    error.name = "ComfyJobUnconfirmed";
    return error;
}

// Lost POST response: only an exact, unique match for our per-submission client ID is safe.
async function findSubmittedId(base: string, headers: Record<string, string>, clientId: string) {
    const matches = new Set<string>();
    const inspect = (row: unknown) => {
        if (Array.isArray(row) && row[3]?.client_id === clientId && typeof row[1] === "string" && row[1]) matches.add(row[1]);
    };
    const options = { headers, timeout: 8000 };
    const queue = await axios.get<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(base + "/queue", options).catch(() => null);
    for (const list of [queue?.data?.queue_running, queue?.data?.queue_pending]) if (Array.isArray(list)) list.forEach(inspect);
    if (!matches.size) {
        const history = await axios.get<Record<string, { prompt?: unknown }>>(base + "/history?max_items=32", options).catch(() => null);
        for (const item of Object.values(history?.data || {})) inspect(item?.prompt);
    }
    return matches.size === 1 ? [...matches][0] : undefined;
}

type RunComfyWorkflowArgs = {
    workflowUpdatedAt?: string;
    workflowId: string;
    capability: Exclude<ModelCapability, "text">;
    config: AiConfig;
    prompt: string;
    images?: Array<Blob | string>;
    videos?: ComfyMediaReference[];
    audios?: ComfyMediaReference[];
    params?: Record<string, unknown>;
    signal?: AbortSignal;
    onVideoOutput?: (output: ComfyVideoOutput) => void;
    onVideoJob?: (job: ComfyVideoJob) => void;
    onJobState?: (state: QueueState) => void;
    onCancelUnconfirmed?: (promptId: string) => void;
};

export type ComfyVideoOutput = { playbackUrl?: string; download: (signal?: AbortSignal) => Promise<Blob> };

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

export async function runComfyWorkflow({ workflowId, workflowUpdatedAt, capability, config, prompt, images = [], videos = [], audios = [], params = {}, signal, onVideoOutput, onVideoJob, onJobState, onCancelUnconfirmed }: RunComfyWorkflowArgs): Promise<Blob> {
    const preset = await requireComfyWorkflowPreset(workflowId, capability);
    if (workflowUpdatedAt && workflowUpdatedAt !== preset.updatedAt) throw new Error("工作流已更改，请重新确认映射与参考素材。");
    const mapping = preset.mapping;
    const references = { image: images, video: videos, audio: audios };
    const plan = compileWorkflowPlan(preset, { image: images.length, video: videos.length, audio: audios.length }, prompt, params, Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
    const comfyUrl = normalizeComfyUrl(config.baseUrl);
    const headers = bearerAuthHeaders(config.apiKey);

    try {
        await axios.get(`${comfyUrl}/system_stats`, { headers, signal, timeout: 15_000 });
    } catch (error) {
        const hint = isDesktopRuntime() ? "请确认服务已启动且地址可访问。" : "请确认服务已启动并允许跨域访问。";
        throw new Error(`无法连接 ComfyUI（${comfyUrl}）。${hint}${errorDetail(error)}`);
    }

    const paths = await Promise.all(plan.routes.map(({ kind, index }) =>
        uploadInput(references[kind][index], kind, index, comfyUrl, headers, signal)));
    const submitted = plan.materialize(paths);

    // The output branch was selected before upload. Never delete invalid inputs and resubmit a different graph.
    const outputNodeId = String(mapping.outputNodeId || "");
    const clientId = createUniqueId("canvas");
    const submitOnce = async (): Promise<string> => {
        try {
            const response = await axios.post<{ prompt_id?: string }>(
                `${comfyUrl}/prompt`,
                { prompt: submitted, client_id: clientId },
                // Let an in-flight submission return its ID so a stop can cancel exactly this job.
                { headers: { ...headers, "Content-Type": "application/json" }, timeout: 30000 },
            );
            if (!response.data?.prompt_id) throw new Error("ComfyUI 没有返回任务 ID");
            return response.data.prompt_id;
        } catch (error) {
            const nodeErrors = extractNodeErrors(error);
            if (nodeErrors) {
                const hasOutputNodeError = nodeErrors.has(outputNodeId);

                const summary = [...nodeErrors.entries()].map(([nodeId, info]) => `${nodeId}（${info.class_type || "节点"}）：${info.errors.map((item) => item.message || item.type).join("；")}`).join(" | ");
                throw new Error(`ComfyUI 校验工作流失败：${summary}。${hasOutputNodeError ? "你的保存节点依赖不完整（常见原因：模型/LoRA 文件名与实际文件不一致、节点输入未连接），请到 ComfyUI 里修正后重新导入工作流。" : ""}`);
            }
            const status = (error as { response?: { status?: number } })?.response?.status;
            if (status && status >= 400 && status < 500 && status !== 408) throw new Error(`ComfyUI 拒绝了工作流：${errorDetail(error)}`);
            const found = await findSubmittedId(comfyUrl, headers, clientId);
            if (found) return found;
            if (capability === "video") {
                const service = new URL(comfyUrl);
                onVideoJob?.({ promptId: "client:" + clientId, pendingClientId: clientId, origin: service.origin, servicePath: service.pathname, outputNodeId });
            }
            throw unconfirmed("未收到 ComfyUI 的任务编号，后端可能已接单。请先核对队列或找回结果，不要重复提交。");
        }
    };
    signal?.throwIfAborted();
    const completion = capability === "video" && !config.apiKey ? listenForComfyCompletion(comfyUrl, clientId) : undefined;
    let promptId: string;
    try { promptId = await submitOnce(); }
    catch (error) {
        completion?.close();
        if (signal?.aborted) { onCancelUnconfirmed?.(""); signal.throwIfAborted(); }
        throw error;
    }
    const service = new URL(comfyUrl);
    const job = { promptId, origin: service.origin, servicePath: service.pathname, outputNodeId };
    if (capability === "video") onVideoJob?.({ ...job, outputReady: false });
    let canceling: Promise<boolean> | undefined;
    const cancelListener = () => { canceling ??= cancelComfyPrompt(comfyUrl, headers, promptId); };
    if (signal?.aborted) cancelListener();
    else signal?.addEventListener("abort", cancelListener, { once: true });

    try {
        const outputFile = await waitForComfyOutput(comfyUrl, headers, promptId, mapping.outputNodeId, capability, signal, completion, onJobState);
        // Persist the hand-off before the first byte: transfer failures are not generation failures.
        if (capability === "video") onVideoJob?.({ ...job, outputReady: true });
        const query = new URLSearchParams({ filename: outputFile.filename, subfolder: outputFile.subfolder || "", type: outputFile.type || "output" });
        const viewUrl = `${comfyUrl}/view?${query.toString()}`;
        const download = (downloadSignal?: AbortSignal) => downloadOutput(viewUrl, headers, downloadSignal);
        signal?.removeEventListener("abort", cancelListener);
        if (capability === "video" && onVideoOutput) onVideoOutput({ playbackUrl: config.apiKey ? undefined : localMediaPlaybackUrl(viewUrl), download });
        try {
            return await download(signal);
        } catch (error) {
            throw new Error(`从 ComfyUI 下载生成结果失败：${errorDetail(error)}`);
        }
    } finally {
        signal?.removeEventListener("abort", cancelListener);
        completion?.close();
        if (canceling && !await canceling) onCancelUnconfirmed?.(promptId);
    }
}

export async function recoverComfyVideo(config: AiConfig, workflowId: string, job: ComfyVideoJob, workflowUpdatedAt?: string) {
    const comfyUrl = normalizeComfyUrl(config.baseUrl);
    const service = new URL(comfyUrl);
    if (service.origin !== job.origin || service.pathname !== (job.servicePath ?? "/")) throw new Error("ComfyUI 服务地址已改变，无法在此服务找回原成片。");
    let outputNodeId = job.outputNodeId;
    if (!outputNodeId) {
        const preset = await requireComfyWorkflowPreset(workflowId, "video");
        if (!workflowUpdatedAt || workflowUpdatedAt !== preset.updatedAt) throw new Error("原工作流已更改，无法确认原任务的输出节点。");
        outputNodeId = preset.mapping.outputNodeId;
    }
    const headers = bearerAuthHeaders(config.apiKey);
    const id = job.pendingClientId ? await findSubmittedId(comfyUrl, headers, job.pendingClientId) : job.promptId;
    if (!id) throw unconfirmed("尚未匹配到原任务，未重新提交。请检查 ComfyUI 队列或历史。");
    const history = (await axios.get<Record<string, HistoryEntry>>(`${comfyUrl}/history/${encodeURIComponent(id)}`, { headers, timeout: 10000 })).data;
    const file = selectComfyOutput(history[id], outputNodeId, "video");
    if (!file) throw new Error("没有找到可确认的成片，请检查任务状态和原输出节点。");
    const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || "", type: file.type || "output" });
    const viewUrl = `${comfyUrl}/view?${query.toString()}`;
    const download = (signal?: AbortSignal) => downloadOutput(viewUrl, headers, signal);
    return { playbackUrl: config.apiKey ? undefined : localMediaPlaybackUrl(viewUrl), download };
}

// A healthy large file can take many minutes. Bound inactivity, not generation or total transfer time.
async function downloadOutput(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Blob> {
    signal?.throwIfAborted();
    const request = new AbortController();
    const stop = () => request.abort(signal?.reason);
    signal?.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    let last = -1;
    let finished = false;
    const progress = ({ loaded }: { loaded: number }) => {
        if (finished || loaded <= last) return;
        last = loaded;
        clearTimeout(timer);
        timer = setTimeout(() => request.abort(new Error("成片下载超时，90 秒没有新数据。请检查连接后找回原结果。")), 90_000);
    };
    const stopped = new Promise<never>((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
    });
    progress({ loaded: 0 });
    try {
        const response = await Promise.race([
            axios.get<Blob>(url, { headers, responseType: "blob", signal: request.signal, onDownloadProgress: progress }),
            stopped,
        ]);
        if (!response.data?.size) throw new Error("下载的成片为空，请检查原任务。");
        return response.data;
    } finally {
        finished = true;
        clearTimeout(timer!);
        signal?.removeEventListener("abort", stop);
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

type ComfyNodeErrors = Map<string, { class_type?: string; errors: Array<{ message?: string; type?: string }> }>;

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

const inputCache = new Map<string, { name: string; subfolder?: string }>();
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

async function inputFingerprint(blob: Blob) {
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function uploadInput(value: Blob | string | ComfyMediaReference, kind: "image" | "video" | "audio", index: number, comfyUrl: string, headers: Record<string, string>, signal?: AbortSignal) {
    // Pass image blobs directly: converting large images to data: URLs exceeds the browser data-URL limit and
    // makes fetch fail with a misleading network error.
    const media = value instanceof Blob ? { url: "", blob: value, name: `reference_${index + 1}` } : typeof value === "string" ? { url: value, name: `reference_${index + 1}` } : value;
    const blob = await mediaBlob(media, `第 ${index + 1} 个${kindLabel(kind)}`, signal);
    const suffix = extensionFor(media.name, blob.type, kind === "image" ? ".png" : kind === "video" ? ".mp4" : ".wav");
    const fingerprint = blob.size <= MAX_CACHE_BYTES && typeof crypto !== "undefined" && crypto.subtle && isLocalMediaTarget(comfyUrl)
        ? await inputFingerprint(blob).catch(() => "") : "";
    const cacheKey = fingerprint ? JSON.stringify([comfyUrl, kind, suffix, fingerprint]) : "";
    const cached = cacheKey ? inputCache.get(cacheKey) : undefined;
    if (cached) {
        const query = new URLSearchParams({ filename: cached.name, subfolder: cached.subfolder || "", type: "input" });
        try {
            const remote = (await axios.get<Blob>(`${comfyUrl}/view?${query}`, { headers, signal, responseType: "blob", timeout: 5000 })).data;
            // A path alone is not identity: the server's file could have been replaced since upload.
            if (remote.size === blob.size && await inputFingerprint(remote) === fingerprint) return [cached.subfolder, cached.name].filter(Boolean).join("/");
        } catch (error) {
            if (signal?.aborted) throw error;
        }
        inputCache.delete(cacheKey);
    }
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
    if (cacheKey) {
        if (inputCache.size >= 128) inputCache.delete(inputCache.keys().next().value!);
        inputCache.set(cacheKey, { name: uploaded.name, subfolder: uploaded.subfolder });
    }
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

function listenForComfyCompletion(comfyUrl: string, clientId: string) {
    if (typeof window === "undefined" || typeof WebSocket === "undefined" || !isLocalMediaTarget(comfyUrl)) return undefined;
    const url = new URL(`${comfyUrl}/ws`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("clientId", clientId);
    let socket: WebSocket;
    try { socket = new WebSocket(url); } catch { return undefined; }
    const pending = new Set<string>();
    let listener: { promptId: string; wake: () => void } | undefined;
    socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        try {
            const { type, data } = JSON.parse(event.data);
            const id = data?.prompt_id;
            if (typeof id !== "string" || !(type === "execution_success" || type === "execution_error" || type === "execution_interrupted" || (type === "executing" && data.node === null))) return;
            if (listener?.promptId === id) listener.wake();
            else if (pending.size < 32) pending.add(id);
        } catch { /* HTTP polling remains authoritative. */ }
    };
    return {
        subscribe(promptId: string, wake: () => void) {
            if (pending.delete(promptId)) queueMicrotask(wake);
            else listener = { promptId, wake };
            return () => { if (listener?.wake === wake) listener = undefined; };
        },
        close() { socket.close(); },
    };
}

const readQueue = createQueueReader(axios);

async function waitForComfyOutput(comfyUrl: string, headers: Record<string, string>, promptId: string, outputNodeId: string, capability: Exclude<ModelCapability, "text">, signal?: AbortSignal, completion?: ReturnType<typeof listenForComfyCompletion>, onJobState?: (state: QueueState) => void) {
    const startedAt = Date.now();
    // Only time out an unverifiable job. Time spent queued or running is not a failure.
    let lastConfirmed = startedAt;
    const localVideo = capability === "video" && localMediaPlaybackUrl(comfyUrl);
    let lastQueueCheck = onJobState ? -Infinity : startedAt;
    let previousState: QueueState | undefined;
    let consecutiveMissing = 0;
    let disconnectedAt: number | undefined;
    let retryDelay = 1000;
    for (;;) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let history: Record<string, unknown>;
        try {
            history = (await axios.get<Record<string, unknown>>(`${comfyUrl}/history/${encodeURIComponent(promptId)}`, { headers, signal, timeout: 15_000 })).data;
            disconnectedAt = undefined;
            retryDelay = 1000;
        } catch (error) {
            if (signal?.aborted) throw error;
            consecutiveMissing = 0;
            const status = axios.isAxiosError(error) ? error.response?.status : undefined;
            if (status === 401 || status === 403) throw unconfirmed(`无权查询 ComfyUI 任务 ${promptId}，请检查渠道配置。`);
            // Reconnect to this prompt only. Retrying /prompt here would create a second job.
            disconnectedAt ??= Date.now();
            if (Date.now() - disconnectedAt >= 300_000) {
                throw unconfirmed(`已持续 5 分钟无法查询 ComfyUI 任务 ${promptId}，任务可能仍在运行。请恢复连接后找回成片，不要重复提交。${errorDetail(error)}`);
            }
            await delay(retryDelay, signal);
            retryDelay = Math.min(retryDelay * 2, 10_000);
            continue;
        }
        const entry = history[promptId] as Record<string, unknown> | undefined;
        if (entry) {
            lastConfirmed = Date.now();
            const status = entry.status as { status_str?: string; completed?: boolean; messages?: unknown[] } | undefined;
            const outputs = entry.outputs as Record<string, unknown> | undefined;
            const file = selectComfyOutput({ status, outputs }, outputNodeId, capability);
            if (file) return file;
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
        // Only a valid queue snapshot counts as evidence. Give a newly submitted job time to appear.
        const interval = consecutiveMissing || previousState === "queued" ? 2500 : 15000;
        if (!entry && (onJobState || Date.now() - startedAt > 30_000) && Date.now() - lastQueueCheck >= interval) {
            lastQueueCheck = Date.now();
            try {
                const queue = await readQueue(comfyUrl, headers, signal);
                const state = queue?.get(promptId);
                if (state) {
                    lastConfirmed = Date.now();
                    if (state !== previousState && !signal?.aborted) onJobState?.(state);
                    previousState = state;
                }
                consecutiveMissing = queue && !state && Date.now() - startedAt > 30_000 ? consecutiveMissing + 1 : 0;
            } catch {
                consecutiveMissing = 0;
            }
            if (consecutiveMissing >= 3) throw unconfirmed(`ComfyUI 未找到任务 ${promptId}，请先在 ComfyUI 历史中确认是否已出片。`);
        } else if (entry) {
            consecutiveMissing = 0;
        }
        if (Date.now() - lastConfirmed >= 3_600_000) throw unconfirmed(`一小时内无法确认 ComfyUI 任务 ${promptId} 的状态，请先检查后端队列和历史，不要重复提交。`);
        // Local socket completion wakes immediately. Bound HTTP fallback latency even with silent sockets.
        const pollInterval = localVideo && Date.now() - startedAt < 5000 ? 750 : 2500;
        await delay(pollInterval, signal, completion ? (wake) => completion.subscribe(promptId, wake) : undefined);
    }
}

type HistoryEntry = {
    status?: { completed?: boolean; status_str?: string; messages?: unknown[] };
    outputs?: Record<string, unknown>;
};

export function selectComfyOutput(entry: HistoryEntry | undefined, outputNodeId: string, capability: Exclude<ModelCapability, "text">) {
    const status = entry?.status;
    if (/^(cancelled|canceled|interrupted|failed|failure)$/i.test(status?.status_str || "")) throw new Error("ComfyUI 任务已取消、中断或失败。");
    if (status?.status_str === "error") throw new Error(`ComfyUI 执行失败：${historyError(status.messages)}`);
    if (!entry?.outputs || status?.completed === false || (status?.status_str && status.status_str !== "success")) return null;
    const mapped = collectOutputFiles(entry.outputs[outputNodeId]);
    const selected = capability === "video" ? selectFinalVideo(mapped, outputNodeId) : selectMappedMedia(mapped, outputNodeId, capability);
    if (selected) return selected;
    // A mapped PNG preview can accompany a single final video. Never guess between branches.
    if (!(status?.completed || status?.status_str === "success")) return null;
    if (capability === "video") return selectFinalVideo(collectOutputFiles(entry.outputs), outputNodeId, true);
    const candidates = collectOutputFiles(entry.outputs)
        .map((item) => findOutputFile([item], capability))
        .filter((file): file is ComfyOutputFile => !!file && file.type === "output");
    const unique = new Map(candidates.map(file => [JSON.stringify([file.subfolder, file.filename]), file]));
    if (unique.size > 1) throw new Error(`输出节点 ${outputNodeId} 没有返回目标文件，其他分支有多个结果，请重新指定输出节点。`);
    return candidates[0] ?? null;
}

function selectMappedMedia(files: unknown[], outputNodeId: string, capability: "image" | "audio") {
    const candidates = files.map(item => findOutputFile([item], capability))
        .filter((file): file is ComfyOutputFile => !!file && (!file.type || file.type === "output"));
    const finals = candidates.filter(file => file.type === "output");
    const unique = new Map((finals.length ? finals : candidates).map(file => [JSON.stringify([file.subfolder || "", file.filename]), file]));
    if (unique.size > 1) throw new Error(`输出节点 ${outputNodeId} 返回多个结果，请指定唯一的保存节点。`);
    return unique.values().next().value ?? null;
}

function selectFinalVideo(files: unknown[], outputNodeId: string, fallback = false) {
    // VHS can emit both a preview and a final file. Ordering is not a contract.
    const candidates = files.map((item) => findOutputFile([item], "video"))
        .filter((file): file is ComfyOutputFile => !!file && (file.type === "output" || (!fallback && !file.type)));
    const videos = candidates.filter(file => !/\.gif(?:\?|$)/i.test(file.filename));
    const matching = videos; // A GIF preview is not a playable video result.
    const finals = matching.filter(file => file.type === "output");
    const unique = new Map((finals.length ? finals : matching).map(file =>
        [JSON.stringify([file.subfolder || "", file.filename]), file]));
    if (unique.size > 1) throw new Error(`输出节点 ${outputNodeId} 有多个结果，无法确认唯一成片。请在工作流中指定单个成片输出。`);
    return unique.values().next().value ?? null;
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
        return candidates.find((file) => /\.(png|jpe?g|bmp|webp|gif|avif|tiff?)(\?.*)?$/i.test(file.filename)) ?? null;
    }
    const pattern = capability === "audio"
        ? /\.(mp3|wav|flac|ogg|opus|m4a|aac|aiff?|wma)(\?.*)?$/i
        : /\.(mp4|mov|webm|mkv|m4v|avi|mpg|mpeg|gif)(\?.*)?$/i;
    return candidates.find((file) => pattern.test(file.filename))
        ?? candidates.find((file) => !/\.[a-z0-9]+$/i.test(file.filename) && typeof file.format === "string" && file.format.toLowerCase().startsWith(`${capability}/`))
        ?? null;
}

function historyError(messages: unknown[] | undefined) {
    const failure = messages?.find((item) => Array.isArray(item) && item[0] === "execution_error") as [string, { exception_message?: string; exception_type?: string }] | undefined;
    return failure?.[1]?.exception_message || failure?.[1]?.exception_type || "未知错误";
}

export async function cancelComfyPrompt(comfyUrl: string, headers: Record<string, string>, promptId: string) {
    let accepted = false;
    try {
        const response = await fetch(`${comfyUrl}/api/jobs/${encodeURIComponent(promptId)}/cancel`, { method: "POST", headers, signal: AbortSignal.timeout(5000) });
        accepted = response.ok && !response.headers?.get("content-type")?.includes("text/html");
    } catch {
        // Fall through to the standard ComfyUI queue endpoints.
    }
    try {
        const readQueue = async () => {
            const result = await fetch(`${comfyUrl}/queue`, { headers, signal: AbortSignal.timeout(5000) });
            if (!result.ok) return null;
            const { queue_pending, queue_running } = await result.json();
            if (!Array.isArray(queue_pending) || !Array.isArray(queue_running)) return null;
            const jobs = [...queue_pending, ...queue_running];
            if (!jobs.every((row) => Array.isArray(row) && row.length >= 2)) return null;
            return { pending: queue_pending.some((row) => String(row[1]) === promptId), present: jobs.some((row) => String(row[1]) === promptId) };
        };
        const state = await readQueue();
        if (!state) return false;
        if (!state.present) return accepted;
        if (!state.pending) return false;
        const deleted = await fetch(`${comfyUrl}/queue`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ delete: [promptId] }), signal: AbortSignal.timeout(5000) });
        return deleted.ok && (await readQueue())?.present === false;
        // Never fall back to a global interrupt: the next user's job may start during the request.
    } catch {
        // Cancellation is best effort because ComfyUI variants expose different endpoints.
    }
    return false;
}

function delay(ms: number, signal?: AbortSignal, subscribe?: (wake: () => void) => () => void) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
        const onAbort = () => {
            clearTimeout(timer);
            unsubscribe?.();
            reject(new DOMException("Aborted", "AbortError"));
        };
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            unsubscribe?.();
            resolve();
        };
        const timer = setTimeout(done, ms);
        const unsubscribe = subscribe?.(done);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function extensionFor(name: string, type: string, fallback: string) {
    const existing = name.match(/\.([a-z0-9]{1,8})$/i);
    const byMime: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/flac": ".flac", "audio/ogg": ".ogg" };
    return byMime[type.split(";")[0].toLowerCase()] || (existing ? `.${existing[1].toLowerCase()}` : fallback);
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
