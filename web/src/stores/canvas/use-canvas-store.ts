import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { primaryLocalForageStorage } from "@/lib/localforage-storage";
import { saveCanvasVersion } from "@/services/canvas-history-storage";
import { commitProjectDirectory, readProjectDirectory, readProjectIndex, readProjectBody, type ProjectSummary } from "@/services/canvas-project-storage";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

export type CanvasProject = {
    /** In-memory directory entry only. Never persist as a full project. */
    summary?: ProjectSummary;
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    pinned?: boolean;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    viewport: ViewportTransform;
};

type CanvasStore = {
    hydrated: boolean;
    projects: CanvasProject[];
    createProject: (title?: string) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    openProject: (id: string) => CanvasProject | null;
    renameProject: (id: string, title: string) => void;
    togglePinned: (id: string) => void;
    deleteProjects: (ids: string[]) => void;
    replaceProjects: (projects: CanvasProject[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "backgroundMode" | "showImageInfo" | "viewport">>) => void;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
const CANVAS_STORE_KEY = "infinite-canvas:canvas_store";
type CanvasRecord = StorageValue<CanvasStore> & { primaryCanvasStorage?: boolean };
type PersistedCanvasState = Pick<CanvasStore, "projects">;
export const useCanvasSaveStatus = create<{ status: "saved" | "saving" | "failed"; conflict?: boolean; loadError: "read" | "conflict" | null; unavailable: string[] }>(() => ({ status: "saved", loadError: null, unavailable: [] }));
let readyToWrite = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let queuedPersistState: PersistedCanvasState | null = null;
let pendingWrite: { name: string; value: StorageValue<CanvasStore> } | null = null;
let writes = Promise.resolve();
function queueCanvasWrite(run: () => Promise<void>) {
    const result = writes.then(run);
    writes = result.catch(() => {});
    return result;
}
let persistedProjects: CanvasProject[] = [];
const commitListeners = new Set<(failed: boolean) => void>();

// React may not have applied the delivery yet. Only a committed node/file pair proves durability.
export function confirmVideoCommit(projectId: string, nodeId: string, storageKey: string): Promise<boolean> {
    const contains = (projects: CanvasProject[]) => projects.find(project => project.id === projectId)?.nodes
        .some(node => node.id === nodeId && node.metadata?.storageKey === storageKey && node.metadata?.status === "success");
    if (contains(persistedProjects)) return Promise.resolve(true);
    return new Promise(resolve => {
        const finish = (ok: boolean) => {
            clearTimeout(timeout);
            commitListeners.delete(check);
            resolve(ok);
        };
        const check = (failed: boolean) => {
            if (contains(persistedProjects)) finish(true);
            else if (failed) finish(false);
        };
        const timeout = setTimeout(() => finish(false), 15_000);
        commitListeners.add(check);
        if (pendingWrite && contains(pendingWrite.value.state.projects)) void flushCanvasSave();
    });
}
let loadedDirectory: string | null = null;
let conflictCopies: { primary: string; legacy: string } | undefined;

const loading = new Map<string, Promise<CanvasProject>>();

// Refresh only from the library, never rehydrate over a live editor. Recheck after each
// await, because a navigation or an edit may have started while IndexedDB was reading.
export function refreshCanvasCatalog(stillIdle: () => boolean) {
    return queueCanvasWrite(async () => {
        const previous = useCanvasStore.getState().projects;
        const idle = () => readyToWrite && !pendingWrite && !loading.size && useCanvasSaveStatus.getState().status === "saved"
            && useCanvasStore.getState().projects === previous && stillIdle();
        if (!idle()) return;
        const raw = await primaryLocalForageStorage.getItem(CANVAS_STORE_KEY);
        if (!raw || loadedDirectory === raw || !idle()) return;
        // Never replace an unconverted legacy record (including legacy localStorage fallback).
        if (loadedDirectory ? JSON.parse(loadedDirectory).layout !== "projects-v1" : previous.length > 0) return;
        const latest = await readProjectIndex(CANVAS_STORE_KEY, raw);
        if (!latest || !idle()) return;
        loadedDirectory = raw;
        persistedProjects = latest.projects;
        queuedPersistState = { projects: latest.projects };
        useCanvasStore.setState(queuedPersistState);
        useCanvasSaveStatus.setState({ unavailable: latest.unavailable });
    });
}

export async function loadCanvasProject(id: string): Promise<CanvasProject> {
    const current = useCanvasStore.getState().openProject(id);
    if (!current) throw new Error("画布不存在。");
    if (!current.summary) return current;
    const pending = loading.get(id);
    if (pending) return pending;
    const read = readProjectBody(CANVAS_STORE_KEY, id).then(project => {
        const state = useCanvasStore.getState();
        if (state.openProject(id) !== current || project.updatedAt !== current.updatedAt) throw new Error("画布已在其他窗口改变，请重新打开。");
        const projects = state.projects.map(item => item === current ? project : item);
        // Loading a body is not an edit: no autosave, no empty history version.
        queuedPersistState = { projects };
        persistedProjects = persistedProjects.map(item => item === current ? project : item);
        if (pendingWrite) pendingWrite.value.state.projects = pendingWrite.value.state.projects.map(item => item === current ? project : item);
        useCanvasStore.setState({ projects });
        useCanvasSaveStatus.setState(s => ({ unavailable: s.unavailable.filter(key => key !== id) }));
        return project;
    }).catch(error => {
        useCanvasSaveStatus.setState(s => ({ unavailable: [...new Set([...s.unavailable, id])] }));
        throw error;
    }).finally(() => loading.delete(id));
    loading.set(id, read);
    return read;
}

export function canvasConflictSummary() {
    if (!conflictCopies) return [];
    const copies = conflictCopies;
    return (["primary", "legacy"] as const).map((source) => ({
        source, projects: parseCanvasRecord(copies[source]).state.projects.map(({ id, title, updatedAt, nodes }) => ({ id, title, updatedAt, count: nodes.length })),
    }));
}

function parseCanvasRecord(raw: string): CanvasRecord {
    const parsed = JSON.parse(raw) as CanvasRecord;
    if (!parsed || (parsed.version !== undefined && parsed.version !== 0) || !Array.isArray(parsed.state?.projects)
        || parsed.state.projects.some((p) => !p || typeof p.id !== "string" || !Array.isArray(p.nodes) || !Array.isArray(p.connections))
        || new Set(parsed.state.projects.map((p) => p.id)).size !== parsed.state.projects.length) {
        throw new Error("INVALID_CANVAS_STORAGE");
    }
    return parsed;
}

export async function readCanvasRecoveryCopies() {
    const primary = await primaryLocalForageStorage.getItem(CANVAS_STORE_KEY).catch(() => null);
    let legacy: string | null = null;
    try { legacy = window.localStorage.getItem(CANVAS_STORE_KEY); } catch { /* Primary may still be readable. */ }
    return { primary: primary && await readProjectDirectory(CANVAS_STORE_KEY, primary).catch(() => primary), legacy };
}

export async function chooseConflictingCanvasSave(source: "primary" | "legacy") {
    if (useCanvasSaveStatus.getState().loadError !== "conflict" || readyToWrite) return;
    const copies = await readCanvasRecoveryCopies();
    if (!copies.primary || !copies.legacy || copies.primary !== conflictCopies?.primary || copies.legacy !== conflictCopies.legacy) throw new Error("CANVAS_STORAGE_CHANGED");
    if (parseCanvasRecord(copies.primary).primaryCanvasStorage) throw new Error("CANVAS_STORAGE_CHANGED");
    const record = parseCanvasRecord(copies[source]!);
    await commitProjectDirectory(CANVAS_STORE_KEY, copies.primary, [], record.state.projects, JSON.stringify(copies));
    await useCanvasStore.persist.rehydrate();
}

function warnBeforeUnsavedClose(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = "";
}

function setCanvasSaveStatus(status: ReturnType<typeof useCanvasSaveStatus.getState>["status"]) {
    useCanvasSaveStatus.setState({ status, ...(status === "saved" && { conflict: false }) });
    if (typeof window === "undefined") return;
    if (status === "saved") window.removeEventListener("beforeunload", warnBeforeUnsavedClose);
    else window.addEventListener("beforeunload", warnBeforeUnsavedClose);
}

export function flushCanvasSave() {
    return queueCanvasWrite(savePending);
}

async function savePending() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (!readyToWrite || !pendingWrite) return;
    const task = pendingWrite;
    pendingWrite = null;
    setCanvasSaveStatus("saving");
    try {
        const nextProjects = task.value.state.projects;
        const nextById = new Map(nextProjects.map((project) => [project.id, project]));
        for (const previous of persistedProjects) {
            const next = nextById.get(previous.id);
            if (!next) await saveCanvasVersion(previous.summary ? await readProjectBody(task.name, previous.id) : previous, false, true);
            else if (previous.summary) continue;
            else if (next.nodes !== previous.nodes || next.connections !== previous.connections || next.chatSessions !== previous.chatSessions) {
                // Routine history is best-effort; a history write error must not prevent ordinary edits from saving.
                void saveCanvasVersion(previous).catch(() => {});
            }
        }
        loadedDirectory = await commitProjectDirectory(task.name, loadedDirectory, persistedProjects, nextProjects);
        // A catalog entry can become fully loaded while this disk write is in flight.
        const hydrated = new Map(persistedProjects.filter(item => !item.summary).map(item => [item.id, item]));
        persistedProjects = nextProjects.map(item => item.summary ? hydrated.get(item.id) ?? item : item);
        for (const check of commitListeners) check(false);
        if (!pendingWrite) setCanvasSaveStatus("saved");
    } catch (error) {
        if (!pendingWrite) {
            pendingWrite = task;
            useCanvasSaveStatus.setState({ conflict: error instanceof Error && error.message === "CANVAS_PROJECT_CONFLICT" });
            setCanvasSaveStatus("failed");
            for (const check of commitListeners) check(true);
        }
    } finally {
        if (pendingWrite && !saveTimer && useCanvasSaveStatus.getState().status !== "failed") void flushCanvasSave();
    }
}

// Explicit fork only: keep the other window's version and never replay local deletions.
export function saveConflictCopies() {
    return queueCanvasWrite(async () => {
        const draft = pendingWrite;
        if (!draft || !useCanvasSaveStatus.getState().conflict) throw new Error("没有待处理的保存冲突。");
        const old = new Map(persistedProjects.map(p => [p.id, p]));
        const current = await primaryLocalForageStorage.getItem(CANVAS_STORE_KEY);
        const disk = current && await readProjectIndex(CANVAS_STORE_KEY, current);
        if (!disk) throw new Error("无法读取最新画布目录，请先备份当前画布。");
        const copies = draft.value.state.projects.filter(p => !p.summary && old.get(p.id) !== p).map(p =>
            importedProject({ ...p, title: p.title + "（冲突副本）" }));
        const projects = [...copies, ...disk.projects];
        const next = await commitProjectDirectory(CANVAS_STORE_KEY, current, disk.projects, projects);
        if (draft !== pendingWrite) throw new Error("副本已保存，但本窗口又有改动。请暂停编辑后再保存一次。");
        pendingWrite = null;
        loadedDirectory = next;
        persistedProjects = projects;
        queuedPersistState = { projects };
        useCanvasStore.setState({ projects });
        useCanvasSaveStatus.setState({ unavailable: disk.unavailable });
        setCanvasSaveStatus("saved");
    });
}

function importedProject(source: Partial<CanvasProject>): CanvasProject {
    const now = new Date().toISOString();
    return {
        id: nanoid(), title: source.title || i18n.t("canvas.project.imported"),
        createdAt: source.createdAt || now, updatedAt: now,
        nodes: source.nodes || [], connections: source.connections || [],
        chatSessions: source.chatSessions || [], activeChatId: source.activeChatId || null,
        backgroundMode: source.backgroundMode || "lines", showImageInfo: source.showImageInfo || false,
        viewport: source.viewport || initialViewport,
    };
}

// A ZIP is invisible to the UI until all media and all projects commit together.
export function importCanvasProjects(sources: Partial<CanvasProject>[], media: ReadonlyMap<string, Blob>) {
    return queueCanvasWrite(async () => {
        await savePending();
        if (!readyToWrite || pendingWrite) throw new Error("CANVAS_NOT_SAVED");
        const added = sources.map(importedProject).reverse();
        setCanvasSaveStatus("saving");
        try {
            loadedDirectory = await commitProjectDirectory(CANVAS_STORE_KEY, loadedDirectory, persistedProjects, [...added, ...persistedProjects], undefined, media);
            persistedProjects = [...added, ...persistedProjects];
            // Rebase edits made while IndexedDB was writing the ZIP on top of the new directory.
            const projects = [...added, ...useCanvasStore.getState().projects];
            if (!hasQueuedEdits()) queuedPersistState = { projects };
            useCanvasStore.setState({ projects });
        } finally {
            if (!hasQueuedEdits()) setCanvasSaveStatus("saved");
        }
    });
}

function hasQueuedEdits() {
    return pendingWrite !== null;
}

const canvasStorage: PersistStorage<CanvasStore> = {
    getItem: async (name) => {
        loadedDirectory = await primaryLocalForageStorage.getItem(name);
        const primary = loadedDirectory;
        const directory = primary === null ? null : await readProjectIndex(name, primary);
        useCanvasSaveStatus.setState({ unavailable: directory?.unavailable ?? [] });
        if (directory) return { state: { projects: directory.projects } as CanvasStore, version: 0 };
        const primaryRecord = primary === null ? null : parseCanvasRecord(primary);
        const legacy = primaryRecord?.primaryCanvasStorage || typeof window === "undefined" ? null : window.localStorage.getItem(name);
        if (primary === null && legacy === null) return null;
        const parsed = primary === null ? parseCanvasRecord(legacy!) : primaryRecord!;
        if (!parsed.primaryCanvasStorage && primary !== null && legacy !== null && primary !== legacy) {
            parseCanvasRecord(legacy);
            conflictCopies = { primary, legacy };
            throw new Error("CANVAS_STORAGE_CONFLICT");
        }
        conflictCopies = undefined;
        return parsed;
    },
    setItem: (name, value) => {
        if (!readyToWrite) return;
        const nextState = value.state as PersistedCanvasState;
        if (queuedPersistState && queuedPersistState.projects === nextState.projects) return;
        queuedPersistState = nextState;
        pendingWrite = { name, value };
        setCanvasSaveStatus("saving");
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => void flushCanvasSave(), commitListeners.size ? 20 : 400);
    },
    removeItem: (name) => primaryLocalForageStorage.removeItem(name),
};

export const useCanvasStore = create<CanvasStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            projects: [],
            createProject: (title = i18n.t("canvas.project.untitled")) => {
                const now = new Date().toISOString();
                const id = nanoid();
                const project: CanvasProject = {
                    id,
                    title,
                    createdAt: now,
                    updatedAt: now,
                    nodes: [],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    backgroundMode: "lines",
                    showImageInfo: false,
                    viewport: initialViewport,
                };
                set((state) => ({ projects: [project, ...state.projects] }));
                return id;
            },
            importProject: (source) => {
                const project = importedProject(source);
                set((state) => ({ projects: [project, ...state.projects] }));
                return project.id;
            },
            openProject: (id) => {
                return get().projects.find((item) => item.id === id) || null;
            },
            renameProject: (id, title) =>
                set((state) => ({
                    projects: state.projects.map((project) => (project.id === id ? { ...project, title: title.trim() || project.title, updatedAt: new Date().toISOString() } : project)),
                })),
            togglePinned: (id) =>
                set((state) => ({
                    projects: state.projects.map((project) => (project.id === id ? { ...project, pinned: !project.pinned } : project)),
                })),
            deleteProjects: (ids) =>
                set((state) => {
                    const projects = state.projects.filter((project) => !ids.includes(project.id));
                    return { projects };
                }),
            replaceProjects: (projects) => set({ projects }),
            updateProject: (id, patch) =>
                set((state) => ({
                    projects: state.projects.map((project) => (project.id === id ? { ...project, ...patch, updatedAt: new Date().toISOString() } : project)),
                })),
        }),
        {
            name: CANVAS_STORE_KEY,
            storage: canvasStorage,
            partialize: (state) =>
                ({
                    projects: state.projects,
                }) as StorageValue<CanvasStore>["state"],
            onRehydrateStorage: () => (state, error) => {
                if (error || !state) {
                    useCanvasSaveStatus.setState({ loadError: error instanceof Error && error.message === "CANVAS_STORAGE_CONFLICT" ? "conflict" : "read" });
                    return;
                }
                useCanvasSaveStatus.setState({ loadError: null });
                queuedPersistState = { projects: state.projects };
                persistedProjects = state.projects;
                readyToWrite = true;
                useCanvasStore.setState({ hydrated: true });
            },
        },
    ),
);
