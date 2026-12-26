import axios from "axios";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { dataUrlToFile } from "@/lib/image-utils";
import { getMediaBlob, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { getImageBlob, imageToDataUrl } from "@/services/image-storage";
import { boolConfig, buildSeedancePromptText, normalizeSeedanceDuration, normalizeSeedanceRatio, normalizeSeedanceResolution, seedanceVideoReferenceError, SEEDANCE_REFERENCE_LIMITS } from "@/lib/seedance-video";
import { buildApiUrl, channelRequiresApiKey, modelOptionName, resolveModelRequestConfig, resolveModelWorkflowId, type AiConfig } from "@/stores/use-config-store";
import { runComfyWorkflow, type ComfyMediaReference, type ComfyVideoJob, type ComfyVideoOutput } from "./comfy-workflow";
import { bearerAuthHeaders } from "./auth-headers";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

type VideoResponse = { id: string; status?: string; error?: { message?: string }; url?: string; result_url?: string; video_url?: string; content?: { video_url?: string; url?: string } | null };
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
type SeedanceTask = {
    id: string;
    status?: "queued" | "running" | "succeeded" | "completed" | "failed" | "cancelled" | "expired";
    error?: { code?: string; message?: string } | null;
    content?: { video_url?: string; url?: string; last_frame_url?: string } | null;
    url?: string;
    result_url?: string;
    video_url?: string;
};
type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string; message?: string; error?: { message?: string } };
type RequestOptions = { workflowUpdatedAt?: string; signal?: AbortSignal; onVideoOutput?: (output: ComfyVideoOutput) => void; onJobState?: (state: "queued" | "running") => void; onVideoJob?: (job: ComfyVideoJob) => void; onCancelUnconfirmed?: (promptId: string) => void };
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export type VideoGenerationResult = { blob?: Blob; url?: string; mimeType?: string };
export type VideoGenerationTask = { id: string; provider: "openai" | "seedance" | "comfyui"; model: string };
export type VideoGenerationTaskState = { status: "pending" } | { status: "completed"; result: VideoGenerationResult } | { status: "failed"; error: string };

/** ComfyUI workflow results run to completion while the task is created, then use the shared task interface. */
const comfyVideoResults = new Map<string, { result: VideoGenerationResult; createdAt: number }>();
const COMFY_VIDEO_RESULT_TTL = 10 * 60 * 1000;

function storeComfyVideoResult(id: string, result: VideoGenerationResult) {
    const now = Date.now();
    // Cancelled/abandoned tasks never poll their result, so prune stale blobs to avoid a memory leak.
    for (const [key, entry] of comfyVideoResults) {
        if (now - entry.createdAt > COMFY_VIDEO_RESULT_TTL) comfyVideoResults.delete(key);
    }
    comfyVideoResults.set(id, { result, createdAt: now });
}

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        ...bearerAuthHeaders(config.apiKey),
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], videoReferences: ReferenceVideo[] = [], audioReferences: ReferenceAudio[] = [], options?: RequestOptions): Promise<VideoGenerationResult> {
    const task = await createVideoGenerationTask(config, prompt, references, videoReferences, audioReferences, options);
    const delayMs = task.provider === "seedance" ? 5000 : 2500;
    for (let attempt = 0; attempt < 120; attempt += 1) {
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const state = await pollVideoGenerationTask(config, task, options);
        if (state.status === "completed") return state.result;
        if (state.status === "failed") throw new Error(state.error);
        if (attempt === 119) throw new Error(apiText("videoTimeout", { provider: task.provider === "seedance" ? "Seedance " : "" }));
        await delay(delayMs, options?.signal);
    }
    throw new Error(apiText("videoTimeout", { provider: "" }));
}

export function videoRequestSettings(config: AiConfig) {
    const selected = config.model || config.videoModel;
    const request = resolveModelRequestConfig(config, selected);
    const comfy = Boolean(resolveModelWorkflowId(config, selected)) || request.serviceType === "comfyui";
    const seedance = !comfy && request.apiFormat === "ark";
    const mp = comfy || /minimax[\s_-]*h3/i.test(request.model);
    const seconds = Number(config.videoSeconds);
    const valid = Number.isSafeInteger(seconds) && (seedance ? seconds === -1 || (seconds >= 4 && seconds <= 15) : seconds >= 1 && (mp || seconds <= 20));
    const resolution = seedance ? normalizeSeedanceResolution(config.vquality) : normalizeVideoResolution(config.vquality, request.model, config.size, comfy);
    return { comfy, seedance, mp, seconds, valid, resolution };
}

export function videoInputWarnings(config: AiConfig, counts: { image: number; video: number; audio: number }) {
    const { comfy, seedance, mp, valid } = videoRequestSettings(config);
    const warnings: string[] = [];
    if (!valid) warnings.push(i18n.t("canvas.videoSecondsInvalid", { range: seedance ? "4–15 / -1" : mp ? "≥ 1" : "1–20" }));
    if (comfy) return warnings;
    const limits = seedance ? SEEDANCE_REFERENCE_LIMITS : { images: 7, videos: 0, audios: 0 };
    for (const kind of ["image", "video", "audio"] as const) {
        const limit = limits[`${kind}s` as const];
        if (counts[kind] > limit) warnings.push(i18n.t("canvas.generationPreview.referenceOverflow", {
            kind: i18n.t(`canvas.generationPreview.${kind}Kind`), used: counts[kind], limit,
        }));
    }
    return warnings;
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], videoReferences: ReferenceVideo[] = [], audioReferences: ReferenceAudio[] = [], options?: RequestOptions): Promise<VideoGenerationTask> {
    const [warning] = videoInputWarnings(config, { image: references.length, video: videoReferences.length, audio: audioReferences.length });
    if (warning) throw new Error(warning);
    const selectedModel = (config.model || config.videoModel).trim();
    const requestConfig = resolveModelRequestConfig(config, selectedModel, "video");
    const workflowId = resolveModelWorkflowId(config, selectedModel);
    if (workflowId) return createComfyVideoTask(requestConfig, selectedModel, workflowId, prompt, references, videoReferences, audioReferences, options);
    if (requestConfig.serviceType === "comfyui") throw new Error("请先在配置中为这个模型上传并保存 ComfyUI API 工作流");
    assertVideoConfig(requestConfig, requestConfig.model);
    if (requestConfig.apiFormat === "ark") {
        return createSeedanceTask(requestConfig, selectedModel, prompt, references, videoReferences, audioReferences, options);
    }
    if (videoReferences.length || audioReferences.length) {
        throw new Error(apiText("videoReferencesUnsupported"));
    }
    return createOpenAIVideoTask(requestConfig, selectedModel, prompt, references, options);
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    if (task.provider === "comfyui") {
        const entry = comfyVideoResults.get(task.id);
        if (!entry) return { status: "failed", error: apiText("videoGenerationFailed") };
        comfyVideoResults.delete(task.id);
        return { status: "completed", result: entry.result };
    }
    const requestConfig = resolveModelRequestConfig(config, task.model, "video");
    assertVideoConfig(requestConfig, requestConfig.model);
    return task.provider === "seedance" ? pollSeedanceTask(requestConfig, task, options) : pollOpenAIVideoTask(requestConfig, task, options);
}

async function createComfyVideoTask(config: AiConfig, model: string, workflowId: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim() && channelRequiresApiKey(config)) throw new Error(apiText("apiKeyRequired"));
    const [refs, videos, audios] = await Promise.all([
        Promise.all(
            references.map(async (image) => {
                // Upload the stored original image as a Blob; large data: URLs break fetch in the desktop runtime.
                if (image.storageKey) {
                    const stored = await getImageBlob(image.storageKey);
                    if (stored) return stored;
                    throw new Error(apiText("referenceImageReadFailed"));
                }
                const url = image.dataUrl || image.url || (await imageToDataUrl(image));
                if (!url) throw new Error(apiText("referenceImageReadFailed"));
                const response = await fetch(url, { signal: options?.signal });
                if (!response.ok) throw new Error(apiText("referenceImageReadFailed"));
                return response.blob();
            }),
        ),
        Promise.all(videoReferences.map(toComfyMediaReference)),
        Promise.all(audioReferences.map(toComfyMediaReference)),
    ]);
    const result = {
        blob: await runComfyWorkflow({
            capability: "video",
            workflowId,
            workflowUpdatedAt: options?.workflowUpdatedAt,
            config,
            prompt,
            images: refs,
            videos,
            audios,
            params: {
                seconds: Math.max(1, Math.floor(Number(config.videoSeconds) || 5)),
                size: normalizeVideoSize(config.size),
                resolution: normalizeVideoResolution(config.vquality, model, config.size, true),
                ratio: config.size,
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                watermark: boolConfig(config.videoWatermark, false),
            },
            signal: options?.signal,
            onVideoOutput: options?.onVideoOutput,
            onVideoJob: options?.onVideoJob,
            onJobState: options?.onJobState,
            onCancelUnconfirmed: options?.onCancelUnconfirmed,
        }),
    };
    const id = nanoid();
    storeComfyVideoResult(id, result);
    return { id, provider: "comfyui", model };
}

async function toComfyMediaReference(reference: ReferenceVideo | ReferenceAudio): Promise<ComfyMediaReference> {
    let blob = reference.storageKey ? await getMediaBlob(reference.storageKey) : null;
    if (reference.storageKey && !blob) throw new Error("参考视频或音频文件已丢失，请重新导入。");
    if (!blob && /^(blob:|data:)/i.test(reference.url)) {
        try {
            const response = await fetch(reference.url);
            if (response.ok) blob = await response.blob();
        } catch {
            // Keep the original URL available when a browser-local URL can no longer be resolved.
        }
    }
    return {
        name: reference.name,
        type: reference.type || blob?.type || "application/octet-stream",
        url: reference.url,
        ...(blob ? { blob } : {}),
    };
}

export async function storeGeneratedVideo(result: VideoGenerationResult): Promise<UploadedFile> {
    let blob = result.blob;
    if (!blob && result.url) {
        const response = await fetch(result.url);
        if (!response.ok) throw new Error(apiText("videoDownloadFailed"));
        blob = await response.blob();
    }
    if (!blob) throw new Error(apiText("noPlayableVideo"));
    await assertVideoBlob(blob);
    const marker = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
    if (marker.slice(4, 8) === "ftyp") await checkMp4Bounds(blob);
    if (!blob.type || /octet-stream/i.test(blob.type)) {
        if (marker.slice(4, 8) === "ftyp") blob = blob.slice(0, blob.size, "video/mp4");
        else if (marker.startsWith("\x1a\x45\xdf\xa3")) blob = blob.slice(0, blob.size, "video/webm");
    }
    return uploadMediaFile(blob, "video", true);
}

async function createOpenAIVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const body = new FormData();
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("seconds", normalizeVideoSeconds(config.videoSeconds, model));
    if (normalizeVideoSize(config.size)) body.append("size", normalizeVideoSize(config.size)!);
    body.append("resolution_name", normalizeVideoResolution(config.vquality, model, config.size));
    body.append("preset", "normal");
    const files = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    files.forEach((file) => body.append("input_reference[]", file));
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(aiApiUrl(config, "/videos"), body, { headers: aiHeaders(config), signal: options?.signal })).data);
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function pollOpenAIVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const video = unwrapVideoResponse((await axios.get<ApiVideoResponse>(aiApiUrl(config, `/videos/${task.id}`), { headers: aiHeaders(config), signal: options?.signal })).data);
        const url = videoResultUrl(video);
        if (url) return { status: "completed", result: await videoResultFromUrl(url, options) };
        if (video.status === "completed") {
            const content = await axios.get<Blob>(aiApiUrl(config, `/videos/${task.id}/content`), { headers: aiHeaders(config), responseType: "blob", signal: options?.signal });
            await assertVideoBlob(content.data);
            return { status: "completed", result: { blob: content.data } };
        }
        if (video.status === "failed" || video.status === "cancelled") return { status: "failed", error: readApiErrorMessage(video.error?.message) || apiText("videoGenerationFailed") };
        return { status: "pending" };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

async function createSeedanceTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    if (audioReferences.length && !references.length && !videoReferences.length) {
        throw new Error(apiText("seedanceAudioRequiresVisual"));
    }
    assertSeedanceVideoReferences(videoReferences);
    assertSeedanceAudioReferences(audioReferences);
    const content = await buildSeedanceContent(config, prompt, references, videoReferences, audioReferences);
    if (!content.length) throw new Error(apiText("videoPromptRequired"));
    const payload = {
        model: modelOptionName(model),
        content,
        ratio: normalizeSeedanceRatio(config.size),
        resolution: normalizeSeedanceResolution(config.vquality),
        duration: normalizeSeedanceDuration(config.videoSeconds),
        generate_audio: boolConfig(config.videoGenerateAudio, true),
        watermark: boolConfig(config.videoWatermark, false),
    };

    try {
        const created = unwrapSeedanceTask((await axios.post<ApiEnvelope<SeedanceTask>>(seedanceApiUrl(config), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        if (!created.id) throw new Error(apiText("seedanceNoTaskId"));
        return { id: created.id, provider: "seedance", model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("seedanceTaskCreateFailed")));
    }
}

async function pollSeedanceTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const state = unwrapSeedanceTask((await axios.get<ApiEnvelope<SeedanceTask>>(seedanceApiUrl(config, task.id), { headers: aiHeaders(config), signal: options?.signal })).data);
        const url = videoResultUrl(state);
        if (url) return { status: "completed", result: await videoResultFromUrl(url, options) };
        if (state.status === "succeeded" || state.status === "completed") return { status: "failed", error: apiText("seedanceNoVideoUrl") };
        if (state.status === "failed" || state.status === "cancelled" || state.status === "expired") return { status: "failed", error: readApiErrorMessage(state.error?.message) || apiText(state.status === "expired" ? "seedanceVideoTimeout" : "seedanceVideoFailed") };
        return { status: "pending" };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("seedanceTaskQueryFailed")));
    }
}

function assertSeedanceVideoReferences(videoReferences: ReferenceVideo[]) {
    const error = seedanceVideoReferenceError(videoReferences);
    if (error) throw new Error(error);
    let total = 0;
    for (const video of videoReferences) {
        if (!video.durationMs) continue;
        if (video.durationMs < 2000 || video.durationMs > 15000) throw new Error(apiText("seedanceVideoDuration"));
        total += video.durationMs;
    }
    if (total > 15000) throw new Error(apiText("seedanceVideoTotalDuration"));
}

function assertSeedanceAudioReferences(audioReferences: ReferenceAudio[]) {
    let total = 0;
    for (const audio of audioReferences) {
        if (!audio.durationMs) continue;
        if (audio.durationMs < 2000 || audio.durationMs > 15000) throw new Error(apiText("seedanceAudioDuration"));
        total += audio.durationMs;
    }
    if (total > 15000) throw new Error(apiText("seedanceAudioTotalDuration"));
}

function seedanceApiUrl(config: AiConfig, taskId?: string) {
    return buildApiUrl(config.baseUrl, `/contents/generations/tasks${taskId ? `/${encodeURIComponent(taskId)}` : ""}`);
}

async function buildSeedanceContent(config: AiConfig, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[]) {
    const content: Array<Record<string, unknown>> = [];
    const text = buildSeedancePromptText(prompt, references, videoReferences, audioReferences);
    if (text) content.push({ type: "text", text });
    for (const image of references) {
        content.push({ type: "image_url", image_url: { url: await resolveSeedanceImageUrl(config, image) }, role: "reference_image" });
    }
    for (const video of videoReferences) {
        content.push({ type: "video_url", video_url: { url: await resolveSeedanceVideoUrl(video) }, role: "reference_video" });
    }
    for (const audio of audioReferences) {
        content.push({ type: "audio_url", audio_url: { url: await resolveSeedanceAudioUrl(audio) }, role: "reference_audio" });
    }
    return content;
}

async function resolveSeedanceImageUrl(config: AiConfig, image: ReferenceImage) {
    const directUrl = image.url || image.dataUrl;
    if (isPublicMediaUrl(directUrl) || directUrl.startsWith("asset://")) return directUrl;
    const dataUrl = await imageToDataUrl(image);
    if (!dataUrl) throw new Error(apiText("referenceImageReadFailed"));
    return dataUrl;
}

async function resolveSeedanceVideoUrl(video: ReferenceVideo) {
    if (isPublicMediaUrl(video.url) || video.url.startsWith("asset://")) return video.url;
    let blob: Blob | null = null;
    if (video.storageKey) blob = await getMediaBlob(video.storageKey);
    if (!blob && video.url?.startsWith("blob:")) blob = await (await fetch(video.url)).blob();
    if (!blob) throw new Error(apiText("invalidReferenceVideo"));
    return blobToDataUrl(blob);
}

async function resolveSeedanceAudioUrl(audio: ReferenceAudio) {
    if (isPublicMediaUrl(audio.url) || audio.url.startsWith("asset://")) return audio.url;
    let blob: Blob | null = null;
    if (audio.storageKey) blob = await getMediaBlob(audio.storageKey);
    if (!blob && audio.url?.startsWith("blob:")) blob = await (await fetch(audio.url)).blob();
    if (!blob) throw new Error(apiText("invalidReferenceAudio"));
    return blobToDataUrl(blob);
}

async function videoResultFromUrl(url: string, options?: RequestOptions): Promise<VideoGenerationResult> {
    try {
        const response = await axios.get<Blob>(url, { responseType: "blob", signal: options?.signal });
        await assertVideoBlob(response.data);
        return { blob: response.data };
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        return { url, mimeType: "video/mp4" };
    }
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error(apiText("videoModelRequired"));
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim() && channelRequiresApiKey(config)) throw new Error(apiText("apiKeyRequired"));
    if (config.apiFormat === "gemini") throw new Error(apiText("geminiVideoUnsupported"));
}

function normalizeVideoSeconds(value: string, model = "") {
    const seconds = Math.floor(Number(value) || 5);
    if (/minimax[\s_-]*h3/i.test(model)) return String(Math.max(1, seconds));
    return String(Math.max(1, Math.min(20, seconds)));
}

function normalizeVideoSize(value: string) {
    if (value === "auto") return null;
    const size = value || "1280x720";
    if (/^\d+x\d+$/.test(size)) return size;
    const match = size.match(/^(\d+):(\d+)$/);
    if (!match) return "1280x720";
    const ratio = Number(match[1]) / Number(match[2]);
    const pixels = 900_000;
    const width = Math.ceil(Math.sqrt(pixels * ratio) / 32) * 32;
    const height = Math.ceil(Math.sqrt(pixels / ratio) / 32) * 32;
    return `${width}x${height}`;
}

const MINIMAX_MEGAPIXEL_PRESETS = ["0.2", "0.3", "0.4", "0.5", "0.6", "0.7", "0.8", "0.9", "0.98", "1.0", "1.2", "1.5", "1.8", "2.0"];

function normalizeVideoResolution(value: string, model = "", size = "", comfyui = false) {
    if (comfyui || /minimax[\s_-]*h3/i.test(model)) {
        if (MINIMAX_MEGAPIXEL_PRESETS.includes(value)) return value;
        // Custom width/height: convert to the equivalent megapixel value used by first-pass resolution inputs.
        const match = size.match(/^(\d+)x(\d+)$/i);
        if (match) {
            const megapixels = (Number(match[1]) * Number(match[2])) / 1_000_000;
            return String(Math.max(0.05, Math.round(megapixels * 100) / 100));
        }
        return "0.4";
    }
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    if (MINIMAX_MEGAPIXEL_PRESETS.includes(value)) return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    return unwrapEnvelope(payload, apiText("noVideoTask"));
}

function unwrapSeedanceTask(payload: ApiEnvelope<SeedanceTask>) {
    return unwrapEnvelope(payload, apiText("seedanceNoTask"));
}

function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}

function videoResultUrl(payload: VideoResponse | SeedanceTask) {
    return [payload.video_url, payload.result_url, payload.url, payload.content?.video_url, payload.content?.url].find((url) => typeof url === "string" && (isPublicMediaUrl(url) || /\.mp4(\?|#|$)/i.test(url)));
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            if (/<[a-z][\s\S]*>/i.test(value)) return apiText("htmlError", { preview: `${value.slice(0, 80)}...` });
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    // error may be a string or an object containing a message.
    const errorMsg =
        typeof payload.error === "string"
            ? payload.error
            : (payload.error as { message?: unknown })?.message;
    return (
        readApiErrorMessage(payload.msg) ||
        readApiErrorMessage(payload.message) ||
        readApiErrorMessage(errorMsg) ||
        readApiErrorMessage(payload.detail) ||
        ""
    );
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        const responseData = error.response?.data;
        return readApiErrorMessage(responseData) || statusMessage(error.response?.status, fallback);
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    return status ? `${fallback}（${status}）` : fallback;
}

// Chromium may decode the first frame of a truncated fast-start MP4.
// Check declared top-level lengths without buffering or decoding the entire file.
async function checkMp4Bounds(blob: Blob) {
    let offset = 0;
    let buffer = new DataView(new ArrayBuffer(0));
    let start = 0;
    while (offset < blob.size) {
        if (offset + 16 > start + buffer.byteLength) {
            start = offset;
            buffer = new DataView(await blob.slice(offset, offset + 65536).arrayBuffer());
        }
        const pos = offset - start;
        if (buffer.byteLength - pos < 8) throw new Error(apiText("videoDownloadFailed"));
        let size = buffer.getUint32(pos);
        if (size === 0) return; // Box extends to EOF.
        if (size === 1) {
            if (buffer.byteLength - pos < 16) throw new Error(apiText("videoDownloadFailed"));
            size = buffer.getUint32(pos + 8) * 4294967296 + buffer.getUint32(pos + 12);
            if (size < 16) throw new Error(apiText("videoDownloadFailed"));
        }
        if (size < 8 || size > blob.size - offset) throw new Error(apiText("videoDownloadFailed"));
        offset += size;
    }
}

async function assertVideoBlob(blob: Blob) {
    const prefix = (await blob.slice(0, 96).text()).trimStart();
    if (!blob.size || /^(text\/|image\/|audio\/|application\/(?:xml|xhtml))/i.test(blob.type) || prefix.startsWith("<")) {
        throw new Error(apiText("videoDownloadFailed"));
    }
    if (!blob.type.includes("json") && !/^[\[{]/.test(prefix)) {
        if (blob.size < 12) throw new Error(apiText("videoDownloadFailed"));
        return;
    }
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        throw new Error(apiText("videoDownloadFailed"));
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(readApiErrorMessage(payload) || apiText("videoDownloadFailed"));
    if (payload.error?.message) throw new Error(readApiErrorMessage(payload.error.message) || payload.error.message);
    throw new Error(apiText("videoDownloadFailed"));
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
        );
    });
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(apiText("localAssetReadFailed")));
        reader.readAsDataURL(blob);
    });
}
