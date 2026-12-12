import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { primaryLocalForageStorage } from "@/lib/localforage-storage";
import { saveCanvasVersion } from "@/services/canvas-history-storage";
import { commitProjectDirectory, readProjectDirectory } from "@/services/canvas-project-storage";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

export type CanvasProject = {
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
export const useCanvasSaveStatus = create<{ status: "saved" | "saving" | "failed"; loadError: "read" | "conflict" | null }>(() => ({ status: "saved", loadError: null }));
let readyToWrite = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let queuedPersistState: PersistedCanvasState | null = null;
let pendingWrite: { name: string; value: StorageValue<CanvasStore> } | null = null;
let writing = false;
let persistedProjects: CanvasProject[] = [];
let loadedDirectory: string | null = null;
let conflictCopies: { primary: string; legacy: string } | undefined;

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
    useCanvasSaveStatus.setState({ status });
    if (typeof window === "undefined") return;
    if (status === "saved") window.removeEventListener("beforeunload", warnBeforeUnsavedClose);
    else window.addEventListener("beforeunload", warnBeforeUnsavedClose);
}

export async function flushCanvasSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (!readyToWrite || writing || !pendingWrite) return;
    writing = true;
    const task = pendingWrite;
    pendingWrite = null;
    setCanvasSaveStatus("saving");
    try {
        const nextProjects = task.value.state.projects;
        const nextById = new Map(nextProjects.map((project) => [project.id, project]));
        for (const previous of persistedProjects) {
            const next = nextById.get(previous.id);
            if (!next) await saveCanvasVersion(previous, false, true);
            else if (next.nodes !== previous.nodes || next.connections !== previous.connections || next.chatSessions !== previous.chatSessions) {
                // Routine history is best-effort; a history write error must not prevent ordinary edits from saving.
                void saveCanvasVersion(previous).catch(() => {});
            }
        }
        loadedDirectory = await commitProjectDirectory(task.name, loadedDirectory, persistedProjects, nextProjects);
        persistedProjects = nextProjects;
        if (!pendingWrite) setCanvasSaveStatus("saved");
    } catch {
        if (!pendingWrite) {
            pendingWrite = task;
            setCanvasSaveStatus("failed");
        }
    } finally {
        writing = false;
        if (pendingWrite && !saveTimer && useCanvasSaveStatus.getState().status !== "failed") void flushCanvasSave();
    }
}

const canvasStorage: PersistStorage<CanvasStore> = {
    getItem: async (name) => {
        loadedDirectory = await primaryLocalForageStorage.getItem(name);
        const primary = loadedDirectory === null ? null : await readProjectDirectory(name, loadedDirectory);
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
        saveTimer = setTimeout(() => void flushCanvasSave(), 400);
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
                const now = new Date().toISOString();
                const project: CanvasProject = {
                    id: nanoid(),
                    title: source.title || i18n.t("canvas.project.imported"),
                    createdAt: source.createdAt || now,
                    updatedAt: now,
                    nodes: source.nodes || [],
                    connections: source.connections || [],
                    chatSessions: source.chatSessions || [],
                    activeChatId: source.activeChatId || null,
                    backgroundMode: source.backgroundMode || "lines",
                    showImageInfo: source.showImageInfo || false,
                    viewport: source.viewport || initialViewport,
                };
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
