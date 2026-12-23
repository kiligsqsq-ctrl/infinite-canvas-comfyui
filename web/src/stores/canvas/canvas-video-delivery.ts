import { create } from "zustand";
import { createCanvasNode, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { replaceVideoContent } from "@/lib/canvas/video-node-result";
import type { ComfyVideoOutput } from "@/services/api/comfy-workflow";
import type { UploadedFile } from "@/services/file-storage";
import { storeGeneratedVideo } from "@/services/api/video";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import { recoverComfyVideo } from "@/services/api/comfy-workflow";
import { resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { useGenerationTaskStore, type GenerationTask } from "@/stores/use-generation-task-store";
import { useCanvasStore } from "./use-canvas-store";

type Transfer = { playbackUrl?: string; status: "saving" | "failed"; retry?: () => void };
type NodeUpdater = (update: (nodes: CanvasNodeData[]) => CanvasNodeData[]) => void;
const writers = new Map<string, NodeUpdater>();
const recovering = new Map<string, { projectId: string; nodeId: string }>();
type EdgeUpdater = (update: (edges: CanvasConnection[]) => CanvasConnection[]) => void;
const edgeWriters = new Map<string, EdgeUpdater>();
export const useVideoDeliveries = create<Record<string, Transfer>>(() => ({}));
export const videoDeliveryKey = (projectId: string, nodeId: string) => JSON.stringify([projectId, nodeId]);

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
    const succeed = (video: UploadedFile) => {
        if (closed) return;
        finish(video);
        if (taskId && useGenerationTaskStore.getState().tasks.some((task) => task.id === taskId && task.status === "failed")) {
            useGenerationTaskStore.getState().setTaskStatus(taskId, "completed");
        }
        cancel();
    };
    const fail = () => {
        if (closed || !output) return;
        set({ playbackUrl: output.playbackUrl, status: "failed", retry: () => {
            if (!output || useVideoDeliveries.getState()[key]?.status !== "failed") return;
            set({ playbackUrl: output.playbackUrl, status: "saving" });
            void output.download().then((blob) => storeGeneratedVideo({ blob })).then(succeed, fail);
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

// A different job now owns the original node. Never replace it or borrow its settings.
export async function recoverSeparateVideo(task: GenerationTask, config: AiConfig) {
    const { id: taskId, videoRecovery: saved } = task;
    if (!saved || saved.job.promptId !== task.backendId || !task.resultNodeId ||
        task.status === "running" || task.status === "queued") throw new Error("无法确认原任务");
    if (recovering.has(taskId)) return;
    const { projectId, resultNodeId } = task;
    const project = () => useCanvasStore.getState().openProject(projectId);
    if (!project()) throw new Error("原画布不存在");
    recovering.set(taskId, { projectId, nodeId: resultNodeId });
    try {
        const output = await recoverComfyVideo(resolveModelRequestConfig(config, saved.model), saved.workflowId, saved.job, saved.workflowUpdatedAt);
        const video = await storeGeneratedVideo({ blob: await output.download() });
        const current = project();
        if (!current) throw new Error("原画布不存在");
        const x = current.nodes.reduce((right, node) => Math.max(right, node.position.x + node.width), 0);
        const source = current.nodes.find(item => item.id === resultNodeId);
        const node = createCanvasNode("video", { x, y: 0 }, { ...videoMetadata(video), comfyVideoJob: saved.job });
        node.position = { x: x + 48, y: source?.position.y ?? 0 };
        node.title = task.title;
        deliverVideoNodes(projectId, items => [...items, node]);
        const registry = useGenerationTaskStore.getState();
        registry.setTaskOutput(taskId, node.id);
        registry.setTaskStatus(taskId, "completed");
    } finally {
        recovering.delete(taskId);
    }
}

export async function recoverTaskVideo(projectId: string, node: CanvasNodeData, config: AiConfig) {
    const job = node.metadata?.comfyVideoJob;
    const retry = node.metadata?.videoRetry;
    if (!job || !retry?.workflowId || !retry.options.model) throw new Error("缺少原任务信息");
    const key = videoDeliveryKey(projectId, node.id);
    if (useVideoDeliveries.getState()[key]) return useVideoDeliveries.getState()[key].retry?.();
    if (hasPendingCanvasWork(projectId, new Set([node.id]))) return;
    const delivery = createVideoDelivery(projectId, node.id, (video) => {
        deliverVideoNodes(projectId, (nodes) => nodes.map((item) =>
            item.id === node.id && item.metadata?.comfyVideoJob?.promptId === job.promptId && item.metadata.videoRetry?.deliveryId === retry.deliveryId
                ? applyDeliveredVideo(item, video) : item));
        const registry = useGenerationTaskStore.getState();
        const task = registry.tasks.find((task) => task.projectId === projectId && task.resultNodeId === node.id && task.backendId === job.promptId);
        if (task) registry.setTaskStatus(task.id, "completed");
    });
    recovering.set(key, { projectId, nodeId: node.id });
    try {
        const output = await recoverComfyVideo(resolveModelRequestConfig(config, retry.options.model), retry.workflowId, job, retry.workflowUpdatedAt);
        const current = useCanvasStore.getState().openProject(projectId)?.nodes.find((item) => item.id === node.id);
        if (current?.metadata?.comfyVideoJob?.promptId !== job.promptId || current.metadata.videoRetry?.deliveryId !== retry.deliveryId) return;
        delivery.onVideoOutput(output);
        delivery.succeed(await storeGeneratedVideo({ blob: await output.download() }));
    } catch (error) { delivery.fail(); throw error; }
    finally { recovering.delete(key); }
}
