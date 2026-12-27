import { create } from "zustand";
import { createCanvasNode, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { replaceVideoContent } from "@/lib/canvas/video-node-result";
import type { ChooseVideoOutput, ComfyVideoOutput } from "@/services/api/comfy-workflow";
import { resolveMediaUrl, type UploadedFile } from "@/services/file-storage";
import { storeGeneratedVideo } from "@/services/api/video";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import { recoverComfyVideo } from "@/services/api/comfy-workflow";
import { resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { useGenerationTaskStore, type GenerationTask } from "@/stores/use-generation-task-store";
import { useCanvasStore, confirmVideoCommit } from "./use-canvas-store";

type Transfer = { playbackUrl?: string; status: "saving" | "failed"; retry?: () => Promise<void> };
type NodeUpdater = (update: (nodes: CanvasNodeData[]) => CanvasNodeData[]) => void;
const writers = new Map<string, NodeUpdater>();
const recovering = new Map<string, { projectId: string; nodeId: string }>();
type EdgeUpdater = (update: (edges: CanvasConnection[]) => CanvasConnection[]) => void;
const edgeWriters = new Map<string, EdgeUpdater>();
export const useVideoDeliveries = create<Record<string, Transfer>>(() => ({}));
export const videoDeliveryKey = (projectId: string, nodeId: string) => JSON.stringify([projectId, nodeId]);

// Recovery has no generation controller. All entry points share a download-only
// controller, removed before local storage starts so Cancel cannot interrupt a commit.
export const useVideoDownloads = create<Record<string, AbortController>>(() => ({}));
async function downloadAgain(output: ComfyVideoOutput, id: string) {
    if (useVideoDownloads.getState()[id]) throw new Error("正在找回原成片。");
    const controller = new AbortController();
    useVideoDownloads.setState({ [id]: controller });
    try {
        const blob = await output.download(controller.signal);
        controller.signal.throwIfAborted();
        return blob;
    } catch (error) {
        if (controller.signal.aborted) throw new Error("已停止下载，仍可找回原成片。");
        throw error;
    } finally {
        const remaining = { ...useVideoDownloads.getState() };
        delete remaining[id];
        useVideoDownloads.setState(remaining, true);
    }
}

export function hasPendingCanvasWork(projectId: string, nodeIds?: ReadonlySet<string>) {
    const matches = (id?: string) => !nodeIds || (!!id && nodeIds.has(id));
    return Array.from(recovering.values()).some(item => item.projectId === projectId && matches(item.nodeId)) ||
        useGenerationTaskStore.getState().tasks.some(task => task.projectId === projectId &&
            (task.status === "queued" || task.status === "running") &&
            (matches(task.originNodeId) || matches(task.runningNodeId) || matches(task.resultNodeId))) ||
        Object.entries(useVideoDeliveries.getState()).some(([key, transfer]) => {
            const [project, node] = JSON.parse(key);
            return project === projectId && matches(node) && transfer.status === "saving";
        });
}

export function clearFailedVideoDelivery(projectId: string, nodeId: string) {
    const key = videoDeliveryKey(projectId, nodeId);
    const state = useVideoDeliveries.getState();
    if (state[key]?.status !== "failed") return;
    const next = { ...state };
    delete next[key];
    useVideoDeliveries.setState(next, true);
}

export function registerVideoDeliveryWriter(projectId: string, writer: NodeUpdater, edgeWriter: EdgeUpdater) {
    writers.set(projectId, writer);
    edgeWriters.set(projectId, edgeWriter);
    return () => {
        if (writers.get(projectId) === writer) {
            writers.delete(projectId);
            edgeWriters.delete(projectId);
        }
    };
}

export function generationWriters(projectId: string): { setNodes: NodeUpdater; setConnections: EdgeUpdater } {
    return {
        setNodes: (update) => deliverVideoNodes(projectId, update),
        setConnections: (update) => {
            const writer = edgeWriters.get(projectId);
            if (writer) return writer(update);
            const state = useCanvasStore.getState();
            const project = state.openProject(projectId);
            if (project) state.updateProject(projectId, { connections: update(project.connections) });
        },
    };
}

export function deliverVideoNodes(projectId: string, update: Parameters<NodeUpdater>[0]) {
    const writer = writers.get(projectId);
    if (writer) writer(update);
    else {
        const state = useCanvasStore.getState();
        const project = state.openProject(projectId);
        if (project) state.updateProject(projectId, { nodes: update(project.nodes) });
    }
}

export function createVideoDelivery(projectId: string, nodeId: string, finish: (video: UploadedFile) => void, taskId?: string) {
    const key = videoDeliveryKey(projectId, nodeId);
    let output: ComfyVideoOutput | undefined;
    let closed = false;
    const set = (transfer?: Transfer) => useVideoDeliveries.setState((state) => {
        const next = { ...state };
        if (transfer) next[key] = transfer;
        else delete next[key];
        return next;
    }, true);
    if (useVideoDeliveries.getState()[key]?.status === "failed") set();
    const cancel = () => {
        if (closed) return;
        closed = true;
        set();
    };
    const succeed = async (video: UploadedFile) => {
        if (closed) return false;
        const registry = useGenerationTaskStore.getState();
        if (taskId) registry.checkpointVideo(taskId, video);
        set({ playbackUrl: output?.playbackUrl, status: "saving" });
        finish(video);
        const saved = await confirmVideoCommit(projectId, nodeId, video.storageKey);
        if (taskId) {
            if (saved) registry.checkpointVideo(taskId);
            const task = useGenerationTaskStore.getState().tasks.find(item => item.id === taskId);
            if (!saved) registry.setTaskStatus(taskId, "unconfirmed");
            else if (task?.status === "failed" || task?.status === "unconfirmed" || task?.status === "canceled") registry.setTaskStatus(taskId, "completed");
        }
        cancel();
        return saved;
    };
    const fail = () => {
        if (closed || !output) return;
        set({ playbackUrl: output.playbackUrl, status: "failed", retry: async () => {
            if (!output || useVideoDeliveries.getState()[key]?.status !== "failed") return;
            set({ playbackUrl: output.playbackUrl, status: "saving" });
            try {
                const blob = await downloadAgain(output, taskId ?? key);
                await succeed(await storeGeneratedVideo({ blob }));
            } catch { fail(); }
        } });
    };
    return { succeed, fail, cancel, onVideoOutput: (value: ComfyVideoOutput) => {
        if (closed) return;
        output = value;
        set({ playbackUrl: value.playbackUrl, status: "saving" });
    } };
}

export function applyDeliveredVideo(node: CanvasNodeData, video: UploadedFile): CanvasNodeData {
    return replaceVideoContent(node, videoMetadata(video));
}

function ownsJob(node: CanvasNodeData, task: GenerationTask) {
    const job = node.metadata?.comfyVideoJob;
    const saved = task.videoRecovery?.job;
    if (node.metadata?.videoRetry?.taskId && node.metadata.videoRetry.taskId !== task.id) return false;
    return saved ? job?.promptId === saved.promptId && job.origin === saved.origin &&
        (job.servicePath ?? "/") === (saved.servicePath ?? "/") && job.outputNodeId === saved.outputNodeId
        : !!task.localVideo && node.metadata?.videoRetry?.taskId === task.id;
}

async function checkpointFile(task?: GenerationTask) {
    if (!task?.localVideo) return;
    const url = await resolveMediaUrl(task.localVideo.storageKey);
    if (url) return { ...task.localVideo, url };
}

// Recover an exact local checkpoint before consulting the original backend. Never submit again.
export async function recoverRecordedVideo(task: GenerationTask, config: AiConfig, choose?: ChooseVideoOutput) {
    const project = useCanvasStore.getState().openProject(task.projectId);
    if (!project || project.summary) throw new Error("请先打开原画布");
    const current = project.nodes.find(node => node.id === task.resultNodeId && ownsJob(node, task));
    if (current?.metadata?.videoRetry && current.metadata.comfyVideoJob &&
        (!current.metadata.storageKey || current.metadata.missingMedia || current.metadata.status !== "success")) {
        return recoverTaskVideo(project.id, current, config, choose);
    }
    return recoverSeparateVideo(task, config, choose);
}

// A different job now owns the original node. Never replace it or borrow its settings.
export async function recoverSeparateVideo(task: GenerationTask, config: AiConfig, choose?: ChooseVideoOutput) {
    const { id: taskId, videoRecovery: saved, projectId, resultNodeId } = task;
    if ((!saved && !task.localVideo) || (saved && saved.job.promptId !== task.backendId) || !resultNodeId ||
        task.status === "running" || task.status === "queued") throw new Error("无法确认原任务");
    if (recovering.has(taskId)) return;
    const project = () => useCanvasStore.getState().openProject(projectId);
    if (!project() || project()?.summary) throw new Error("原画布不存在或未载入");
    recovering.set(taskId, { projectId, nodeId: resultNodeId });
    try {
        const registry = useGenerationTaskStore.getState();
        const recovered = project()?.nodes.find(node =>
            (task.localVideo ? task.localVideo.storageKey === node.metadata?.storageKey : ownsJob(node, task)) &&
            node.metadata?.storageKey && !node.metadata.missingMedia && node.metadata.status === "success");
        if (recovered && await resolveMediaUrl(recovered.metadata!.storageKey)) {
            if (!await confirmVideoCommit(projectId, recovered.id, recovered.metadata!.storageKey!)) throw new Error("画布尚未保存，请重试保存");
            registry.setTaskOutput(taskId, recovered.id);
            registry.checkpointVideo(taskId);
            registry.setTaskStatus(taskId, "completed");
            return;
        }
        let recoveredJob = saved?.job;
        let video = await checkpointFile(task);
        if (!video) {
            if (!saved) throw new Error("未找到本地成片，已保留原任务");
            const output = await recoverComfyVideo(resolveModelRequestConfig(config, saved.model, "video"), saved.workflowId, saved.job, saved.workflowUpdatedAt, choose);
            if (output.job) {
                recoveredJob = output.job;
                registry.setTaskOutput(taskId, resultNodeId, { ...saved, job: recoveredJob });
            }
            video = await storeGeneratedVideo({ blob: await downloadAgain(output, taskId) });
        }
        const current = project();
        if (!current) throw new Error("原画布不存在");
        const x = current.nodes.reduce((right, node) => Math.max(right, node.position.x + node.width), 0);
        const source = current.nodes.find(item => item.id === resultNodeId);
        const node = createCanvasNode("video", { x, y: 0 }, { ...videoMetadata(video), comfyVideoJob: recoveredJob });
        node.position = { x: x + 48, y: source?.position.y ?? 0 };
        node.title = task.title;
        const delivery = createVideoDelivery(projectId, node.id, () => deliverVideoNodes(projectId, items => [...items, node]), taskId);
        if (!await delivery.succeed(video)) throw new Error("画布尚未保存，已保留本地成片");
        registry.setTaskOutput(taskId, node.id);
        registry.setTaskStatus(taskId, "completed");
    } finally {
        recovering.delete(taskId);
    }
}

export async function recoverTaskVideo(projectId: string, node: CanvasNodeData, config: AiConfig, choose?: ChooseVideoOutput) {
    const job = node.metadata?.comfyVideoJob;
    const retry = node.metadata?.videoRetry;
    if (!job || !retry?.workflowId || !retry.options.model) throw new Error("缺少原任务信息");
    const key = videoDeliveryKey(projectId, node.id);
    if (useVideoDeliveries.getState()[key]) return useVideoDeliveries.getState()[key].retry?.();
    if (hasPendingCanvasWork(projectId, new Set([node.id]))) return;
    const task = useGenerationTaskStore.getState().tasks.find(item => item.projectId === projectId && item.resultNodeId === node.id &&
        item.backendId === job.promptId && (!retry.taskId || retry.taskId === item.id));
    let activeJob = job;
    const delivery = createVideoDelivery(projectId, node.id, (video) => {
        deliverVideoNodes(projectId, (nodes) => nodes.map((item) =>
            item.id === node.id && item.metadata?.comfyVideoJob?.promptId === activeJob.promptId && item.metadata.videoRetry?.deliveryId === retry.deliveryId
                ? applyDeliveredVideo(item, video) : item));
    }, task?.id);
    recovering.set(key, { projectId, nodeId: node.id });
    try {
        const local = await checkpointFile(task);
        if (local) {
            if (!await delivery.succeed(local)) throw new Error("画布尚未保存，已保留本地成片");
            return;
        }
        const output = await recoverComfyVideo(resolveModelRequestConfig(config, retry.options.model, "video"), retry.workflowId, job, retry.workflowUpdatedAt, choose);
        const current = useCanvasStore.getState().openProject(projectId)?.nodes.find((item) => item.id === node.id);
        if (current?.metadata?.comfyVideoJob?.promptId !== job.promptId || current.metadata.videoRetry?.deliveryId !== retry.deliveryId) return;
        if (output.job) {
            activeJob = output.job;
            if (task) useGenerationTaskStore.getState().setTaskOutput(task.id, node.id, {
                job: activeJob, workflowId: retry.workflowId, workflowUpdatedAt: retry.workflowUpdatedAt, model: retry.options.model,
            });
            deliverVideoNodes(projectId, items => items.map(item =>
                item.id === node.id && item.metadata?.comfyVideoJob?.promptId === job.promptId && item.metadata.videoRetry?.deliveryId === retry.deliveryId
                    ? { ...item, metadata: { ...item.metadata, comfyVideoJob: activeJob } } : item));
        }
        delivery.onVideoOutput(output);
        const video = await storeGeneratedVideo({ blob: await downloadAgain(output, task?.id ?? key) });
        if (!await delivery.succeed(video)) throw new Error("画布尚未保存，已保留本地成片");
    } catch (error) { delivery.fail(); throw error; }
    finally { recovering.delete(key); }
}
