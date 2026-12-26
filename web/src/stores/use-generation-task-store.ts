import { nanoid } from "nanoid";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { localForageStorage, primaryLocalForageStorage } from "@/lib/localforage-storage";
import type { CanvasGenerationMode, CanvasNodeData } from "@/types/canvas";
import type { ComfyVideoJob } from "@/services/api/comfy-workflow";
import type { UploadedFile } from "@/services/file-storage";

export type GenerationTaskStatus = "queued" | "running" | "completed" | "failed" | "canceled" | "unconfirmed";
const runtimeStops = new Map<string, () => void>();
export const registerGenerationStop = (taskId: string, stop: () => void) => runtimeStops.set(taskId, stop);
export const forgetGenerationStop = (taskId: string) => runtimeStops.delete(taskId);
export const stopRegisteredGeneration = (taskId: string) => runtimeStops.get(taskId)?.();

// Store only the original job locator. Never persist channel credentials or media payloads here.
export type VideoRecovery = { job: ComfyVideoJob; model: string; workflowId: string; workflowUpdatedAt?: string };
export type GenerationTask = {
    id: string;
    projectId: string;
    runningNodeId: string;
    originNodeId: string;
    title: string;
    mode: CanvasGenerationMode;
    status: GenerationTaskStatus;
    createdAt: string;
    updatedAt: string;
    resultNodeId?: string;
    backendId?: string;
    videoRecovery?: VideoRecovery;
    localVideo?: Omit<UploadedFile, "url">;
};

type GenerationTaskStore = {
    tasks: GenerationTask[];
    archiveHead?: string;
    beginTask: (input: Pick<GenerationTask, "projectId" | "runningNodeId" | "originNodeId" | "title" | "mode">) => string;
    setTaskStatus: (id: string, status: GenerationTaskStatus) => void;
    setTaskOutput: (id: string, resultNodeId: string, recovery?: VideoRecovery) => void;
    checkpointVideo: (id: string, video?: UploadedFile) => void;
    removeTask: (id: string) => void;
    clearFinished: (projectId: string) => void;
};

let taskHistoryReady = false;
let changedDuringLoad = false;
export const useGenerationTaskStore = create<GenerationTaskStore>()(
    persist(
        (set) => ({
            tasks: [],
            beginTask: (input) => {
                const now = new Date().toISOString();
                const id = nanoid();
                set((state) => ({ tasks: [{ ...input, id, status: "queued", createdAt: now, updatedAt: now }, ...state.tasks] }));
                return id;
            },
            setTaskStatus: (id, status) => set((state) => ({ tasks: state.tasks.map((task) => (task.id === id && !(task.status === "unconfirmed" && status === "canceled") ? { ...task, status, updatedAt: new Date().toISOString() } : task)) })),
            setTaskOutput: (id, resultNodeId, recovery) => set((state) => ({
                tasks: state.tasks.map(task => task.id === id ? {
                    ...task, resultNodeId, ...(recovery && { backendId: recovery.job.promptId, videoRecovery: recovery }),
                } : task),
            })),
            checkpointVideo: (id, video) => set(state => ({
                tasks: state.tasks.map(task => task.id === id ? {
                    ...task, localVideo: video && { storageKey: video.storageKey, mimeType: video.mimeType, bytes: video.bytes,
                        width: video.width, height: video.height, durationMs: video.durationMs },
                } : task),
            })),
            removeTask: (id) => set((state) => ({ tasks: state.tasks.filter((task) => task.id !== id) })),
            clearFinished: (projectId) => set((state) => ({ tasks: state.tasks.filter((task) => task.projectId !== projectId || task.status === "queued" || task.status === "running" || task.status === "unconfirmed") })),
        }),
        {
            name: "infinite-canvas:generation_tasks",
            storage: createJSONStorage(() => ({
                ...localForageStorage,
                setItem(name, value) {
                    if (taskHistoryReady) return localForageStorage.setItem(name, value);
                    changedDuringLoad = true;
                },
            })),
            onRehydrateStorage: () => {
                taskHistoryReady = false;
                return (_state, error) => {
                    if (error) return;
                    taskHistoryReady = true;
                    if (changedDuringLoad) {
                        changedDuringLoad = false;
                        queueMicrotask(() => useGenerationTaskStore.setState({ tasks: useGenerationTaskStore.getState().tasks }));
                    }
                };
            },
            merge: (persisted, current) => {
                const started = new Set(current.tasks.map(task => task.id));
                const tasks = ((persisted as Partial<GenerationTaskStore> | undefined)?.tasks || []).filter(task => !started.has(task.id)).map((task) =>
                    task.status === "queued" || task.status === "running" ? { ...task, status: "unconfirmed" as const, updatedAt: new Date().toISOString() } : task,
                );
                return { ...current, archiveHead: (persisted as Partial<GenerationTaskStore> | undefined)?.archiveHead, tasks: [...current.tasks, ...tasks] };
            },
        },
    ),
);

const archivePrefix = "infinite-canvas:task-archive:";
export type TaskArchive = { tasks: GenerationTask[]; older?: string };
export async function readTaskArchive(key: string): Promise<TaskArchive> {
    if (!key.startsWith(archivePrefix)) throw new Error("无效的任务归档");
    const raw = await primaryLocalForageStorage.getItem(key);
    if (!raw) throw new Error("任务归档读取失败");
    return JSON.parse(raw);
}

let archiving = false;
export async function archiveFinishedTasks() {
    if (archiving) return;
    archiving = true;
    try {
        for (;;) {
            const { tasks, archiveHead } = useGenerationTaskStore.getState();
            if (tasks.length <= 500) break;
            const finished = tasks.filter(t => t.status === "completed" || t.status === "canceled");
            if (finished.length <= 500) break;
            const page = finished.slice(-100);
            const key = archivePrefix + nanoid();
            // Publish only after storage succeeds. Keep failed, unconfirmed and active jobs live.
            await primaryLocalForageStorage.setItem(key, JSON.stringify({ tasks: page, older: archiveHead }));
            const latest = useGenerationTaskStore.getState();
            const selected = new Set(page);
            const remaining = latest.tasks.filter(task => !selected.has(task));
            if (latest.tasks.length - remaining.length !== page.length || archiveHead !== latest.archiveHead) break;
            useGenerationTaskStore.setState({ tasks: remaining, archiveHead: key });
        }
    } finally { archiving = false; }
}

useGenerationTaskStore.subscribe(state => {
    if (state.tasks.length > 500 && !archiving) queueMicrotask(() => {
        void archiveFinishedTasks().catch(() => { /* Keep the full history in place if storage is unavailable. */ });
    });
});

// Backfill pre-upgrade jobs while their node still contains the original binding.
export function preserveVideoJob(projectId: string, node: CanvasNodeData) {
    const job = node.metadata?.comfyVideoJob;
    const retry = node.metadata?.videoRetry;
    if (!job || !retry?.workflowId || !retry.options.model) return;
    const store = useGenerationTaskStore.getState();
    const task = store.tasks.find(item => item.projectId === projectId && item.resultNodeId === node.id &&
        item.backendId === job.promptId && (!retry.taskId || item.id === retry.taskId));
    if (task && !task.videoRecovery) store.setTaskOutput(task.id, node.id, {
        job, workflowId: retry.workflowId, workflowUpdatedAt: retry.workflowUpdatedAt, model: retry.options.model,
    });
}
