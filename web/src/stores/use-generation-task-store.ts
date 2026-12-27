import { nanoid } from "nanoid";
import { create } from "zustand";
import { createJSONStorage, persist, type PersistStorage } from "zustand/middleware";

import { archiveLocalRecord, localForageStorage, primaryLocalForageStorage, updateLocalRecord } from "@/lib/localforage-storage";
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

// Pre-upgrade failed jobs did not record the hand-off. Try the original job first;
// only an explicit new generation should risk computing an existing video twice.
export function needsVideoRecovery(task: GenerationTask) {
    if (task.status === "canceled") return !!task.localVideo || task.videoRecovery?.job.outputReady === true;
    if (task.status !== "failed" && task.status !== "unconfirmed") return false;
    return !!task.localVideo || Boolean(task.videoRecovery &&
        (task.status === "unconfirmed" || task.videoRecovery.job.outputReady !== false));
}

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
const taskKey = "infinite-canvas:generation_tasks";

// Persist the correlation ID *before* /prompt. A crash during POST can then locate the
// original task by client_id even if the server's acknowledgement never arrived.
export async function checkpointSubmission(taskId: string | undefined, nodeId: string, recovery: VideoRecovery) {
    if (!taskId || !taskHistoryReady) throw new Error("任务记录尚未就绪，请稍后再试。未提交生成。");
    useGenerationTaskStore.getState().setTaskOutput(taskId, nodeId, recovery);
    const raw = await localForageStorage.getItem(taskKey);
    const record = raw && (JSON.parse(raw) as { state: History }).state.tasks.find(t => t.id === taskId);
    if (!record || record.resultNodeId !== nodeId || record.backendId !== recovery.job.promptId) {
        throw new Error("无法保存任务恢复记录，请检查本地存储。未提交生成。");
    }
}
type History = Pick<GenerationTaskStore, "tasks" | "archiveHead">;
let previous: History = { tasks: [] };
const restoredFrom = new WeakMap<GenerationTask, GenerationTask>();

// Only this window's edits are authoritative. In particular, "unconfirmed" on
// rehydration is a local observation, not a reason to overwrite another tab's job.
export function mergeTaskChanges(before: History, disk: History, after: History): History {
    const old = new Map(before.tasks.map(task => [task.id, task]));
    const next = new Map(after.tasks.map(task => [task.id, task]));
    const stored = new Map(disk.tasks.map(task => [task.id, task]));
    if (stored.size !== disk.tasks.length || old.size !== before.tasks.length || next.size !== after.tasks.length) throw new Error("DUPLICATE_TASK");
    const unchanged = (prior: GenerationTask) => JSON.stringify(stored.get(prior.id)) === JSON.stringify(restoredFrom.get(prior) ?? prior);
    const added = after.tasks.filter(task => !old.has(task.id) && !stored.has(task.id));
    const existing = disk.tasks.flatMap(task => {
        const prior = old.get(task.id);
        const edited = next.get(task.id);
        if (!prior || prior === edited || !unchanged(prior)) return [task];
        return edited ? [edited] : [];
    });
    return { tasks: [...added, ...existing], archiveHead: disk.archiveHead };
}

const taskStorage: PersistStorage<History> = {
    ...createJSONStorage<History>(() => localForageStorage)!,
    setItem(name, { state, version }) {
        if (!taskHistoryReady) { changedDuringLoad = true; return; }
        return updateLocalRecord(name, raw => {
            const stored = raw === null ? { state: { tasks: [] } } : JSON.parse(raw);
            if (stored.version != null && stored.version !== version) throw new Error("TASK_VERSION_CHANGED");
            return JSON.stringify({ state: mergeTaskChanges(previous, stored.state, state), version });
        }, () => { previous = state; });
    },
};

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
            clearFinished: (projectId) => set((state) => ({ tasks: state.tasks.filter((task) => task.projectId !== projectId || task.status === "queued" || task.status === "running" || task.status === "unconfirmed" || needsVideoRecovery(task)) })),
        }),
        {
            name: taskKey,
            storage: taskStorage,
            partialize: ({ tasks, archiveHead }) => ({ tasks, archiveHead }),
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
                const tasks = ((persisted as Partial<GenerationTaskStore> | undefined)?.tasks || []).filter(task => !started.has(task.id)).map(task => {
                    if (task.status !== "queued" && task.status !== "running") return task;
                    const restored = { ...task, status: "unconfirmed" as const, updatedAt: new Date().toISOString() };
                    restoredFrom.set(restored, task);
                    return restored;
                });
                previous = { tasks, archiveHead: (persisted as History | undefined)?.archiveHead };
                return { ...current, archiveHead: previous.archiveHead, tasks: [...current.tasks, ...tasks] };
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

const isArchivable = (task: GenerationTask) => task.status === "completed" || (task.status === "canceled" && !needsVideoRecovery(task));
let archiving = false;
export async function archiveFinishedTasks() {
    if (archiving || !taskHistoryReady || useGenerationTaskStore.getState().tasks.filter(isArchivable).length <= 500) return;
    archiving = true;
    try {
        const archived = new Set<string>();
        let head: string | undefined;
        await archiveLocalRecord(taskKey, raw => {
            const record = JSON.parse(raw);
            if ((record.version ?? 0) !== 0) throw new Error("TASK_VERSION_CHANGED");
            const state: History = record.state;
            const finished = state.tasks.filter(isArchivable);
            const pages = new Map<string, string>();
            head = state.archiveHead;
            while (finished.length > 500) {
                const tasks = finished.splice(-100);
                const key = archivePrefix + nanoid();
                pages.set(key, JSON.stringify({ tasks, older: head }));
                tasks.forEach(task => archived.add(task.id));
                head = key;
            }
            if (!pages.size) return;
            state.tasks = state.tasks.filter(task => !archived.has(task.id));
            state.archiveHead = head;
            return { value: JSON.stringify(record), pages };
        });
        if (archived.size) useGenerationTaskStore.setState(state => ({
            tasks: state.tasks.filter(task => !archived.has(task.id) || !isArchivable(task)),
            archiveHead: head,
        }));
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
