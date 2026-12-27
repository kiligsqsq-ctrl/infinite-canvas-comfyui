import localforage from "localforage";
import { nanoid } from "nanoid";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

// Use the existing app_state database. LocalForage's single-key operations cannot
// atomically publish a project and its directory, or detect another window's save.
export async function canvasTransaction(stores: string[], run: (tx: IDBTransaction, fail: (error: unknown) => void) => void) {
    await localforage.ready();
    if (localforage.driver() !== localforage.INDEXEDDB) throw new Error("INDEXEDDB_REQUIRED");
    await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("infinite-canvas");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => db.close();
            try {
                const tx = db.transaction(stores, "readwrite");
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error ?? new Error("CANVAS_STORAGE_CHANGED"));
                const fail = (error: unknown) => {
                    try { tx.abort(); } catch { /* The storage engine may already have aborted. */ }
                    reject(error);
                };
                try { run(tx, fail); } catch (error) { fail(error); }
            } catch (error) { reject(error); }
            finally { db.close(); }
        };
    });
}

export type ProjectSummary = Pick<CanvasProject, "id" | "title" | "pinned" | "createdAt" | "updatedAt"> & {
    commitId?: string;
    nodeCount: number;
    edgeCount: number;
    cover?: { type: "image" | "video"; storageKey: string };
    savedVideoTaskIds?: string[];
};

function summarize(project: CanvasProject): ProjectSummary {
    if (project.summary) return project.summary;
    const { id, title, createdAt, updatedAt, pinned, nodes, connections } = project;
    const cover = nodes.find(n => n.type === "image" && n.metadata?.storageKey) ?? nodes.find(n => n.type === "video" && n.metadata?.storageKey);
    return { id, title, createdAt, updatedAt, pinned, nodeCount: nodes.length, edgeCount: connections.length,
        savedVideoTaskIds: nodes.flatMap(({ type, metadata: m }) => type === "video" && m?.status === "success" && m.storageKey && !m.missingMedia && m.videoRetry?.taskId ? [m.videoRetry.taskId] : []),
        cover: cover ? { type: cover.type === "image" ? "image" : "video", storageKey: cover.metadata!.storageKey! } : undefined };
}

export async function readProjectBody(name: string, id: string): Promise<CanvasProject> {
    const p = await localforage.getItem<CanvasProject>(name + ":project:" + id);
    if (!p || p.id !== id || p.summary || typeof p.title !== "string" || !Array.isArray(p.nodes) || !Array.isArray(p.connections)
        || typeof p.createdAt !== "string" || typeof p.updatedAt !== "string"
        || p.nodes.some(node => !node || typeof node.id !== "string" || !node.position)
        || p.connections.some(edge => !edge || typeof edge.fromNodeId !== "string" || typeof edge.toNodeId !== "string")) {
        throw new Error("画布记录缺失或损坏，原数据已保留。请在画布库的历史版本中恢复副本。");
    }
    return p;
}

// Older projects-v1 directories have just ids. Upgrade the index on the next real edit,
// not on open. The bodies and directory still use the same keys understood by v0.6.2.
export async function readProjectIndex(name: string, raw: string, eager = false) {
    const record = JSON.parse(raw);
    if (record?.layout !== "projects-v1") return null;
    const ids: string[] = record.ids;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) throw new Error("INVALID_DIRECTORY");
    const lookup = new Map<string, ProjectSummary>();
    if (!eager && Array.isArray(record.catalog)) {
        for (const item of record.catalog) {
            if (item && typeof item.title === "string" && typeof item.updatedAt === "string" && typeof item.createdAt === "string"
                && Number.isInteger(item.nodeCount) && Number.isInteger(item.edgeCount)
                && (item.savedVideoTaskIds === undefined || Array.isArray(item.savedVideoTaskIds))) lookup.set(item.id, item);
        }
    }
    const projects: CanvasProject[] = [];
    const unavailable: string[] = [];
    for (let offset = 0; offset < ids.length; offset += 16) {
        const batch = await Promise.all(ids.slice(offset, offset + 16).map(async (id): Promise<CanvasProject | null> => {
            const summary = lookup.get(id);
            if (summary) {
                const { title, pinned, createdAt, updatedAt } = summary;
                return { id, title, pinned, createdAt, updatedAt, summary, nodes: [], connections: [], chatSessions: [],
                    activeChatId: null, backgroundMode: "lines", viewport: { x: 0, y: 0, k: 1 }, showImageInfo: false };
            }
            try { return await readProjectBody(name, id); }
            catch { unavailable.push(id); return null; }
        }));
        for (const item of batch) if (item) projects.push(item);
    }
    if (await localforage.getItem(name) !== raw) throw new Error("CANVAS_STORAGE_CHANGED");
    return { projects, unavailable };
}

export async function readProjectDirectory(name: string, raw: string) {
    const result = await readProjectIndex(name, raw, true);
    if (!result) return raw;
    return JSON.stringify({ state: { projects: result.projects }, unavailable: result.unavailable, primaryCanvasStorage: true, version: 0 });
}

const importStores = new Map<string, LocalForage>();
const fileStore = (key: string) => key.startsWith("image:") ? "image_files" : "media_files";

type Directory = { layout: "projects-v1"; revision: string; ids: string[]; catalog?: ProjectSummary[] };

// Called inside the same read/write transaction as the body writes. Only the IDs this
// editor changed are compare-and-swapped; every foreign row is carried through verbatim.
function mergeDirectory(base: Directory | null, disk: Directory, local: Directory, changed: Set<string>) {
    if (disk?.layout !== "projects-v1" || (base && base.layout !== "projects-v1") ||
        !Array.isArray(disk.ids) || new Set(disk.ids).size !== disk.ids.length) throw new Error("CANVAS_STORAGE_CHANGED");
    const rows = new Map(disk.catalog?.map(row => [row.id, row]));
    const old = new Map(base?.catalog?.map(row => [row.id, row]));
    const next = new Map(local.catalog?.map(row => [row.id, row]));
    const existing = new Set(disk.ids);
    const original = new Set(base?.ids);
    for (const id of changed) {
        if (existing.has(id) !== original.has(id) ||
            (original.has(id) && (!rows.has(id) || !old.has(id) || JSON.stringify(old.get(id)) !== JSON.stringify(rows.get(id))))) {
            throw new Error("CANVAS_PROJECT_CONFLICT");
        }
        if (next.has(id)) rows.set(id, next.get(id)!);
        else rows.delete(id);
    }
    const added = local.ids.filter(id => changed.has(id) && !existing.has(id));
    const ids = [...added, ...disk.ids.filter(id => !changed.has(id) || next.has(id))];
    return JSON.stringify({ ...disk, revision: local.revision, ids, catalog: ids.flatMap(id => rows.get(id) ?? []) });
}

export async function commitProjectDirectory(name: string, expected: string | null, previous: CanvasProject[], projects: CanvasProject[], archive?: string, media?: ReadonlyMap<string, Blob>) {
    const ids = projects.map((p) => p.id);
    const remaining = new Set(ids);
    if (remaining.size !== ids.length) throw new Error("DUPLICATE_PROJECT");
    const prior = expected ? JSON.parse(expected) : null;
    const migrating = prior?.layout !== "projects-v1";
    const old = new Map(previous.map((p) => [p.id, p]));
    // An unreadable body was never presented for deletion. Preserve both its key and its directory membership.
    const unavailable: string[] = migrating ? [] : prior.ids.filter((id: string) => !old.has(id));
    if (unavailable.some(id => remaining.has(id))) throw new Error("CANVAS_STORAGE_CHANGED");
    for (const project of projects) {
        if (project.summary && (migrating || old.get(project.id) !== project)) throw new Error("PROJECT_NOT_LOADED");
    }
    const changed = new Set(previous.filter(p => !remaining.has(p.id)).map(p => p.id));
    const priorRows = new Map<string, ProjectSummary>(prior?.catalog?.map((row: ProjectSummary) => [row.id, row]));
    const catalog = projects.map(project => {
        if (!migrating && old.get(project.id) === project) return priorRows.get(project.id) ?? summarize(project);
        changed.add(project.id);
        return { ...summarize(project), commitId: nanoid() };
    });
    const local: Directory = { layout: "projects-v1", revision: nanoid(), ids: [...ids, ...unavailable], catalog };
    const directory = JSON.stringify(local);
    const stores = media ? [...new Set(Array.from(media.keys(), fileStore))] : [];
    // On a fresh installation the file stores may not exist yet.
    for (const storeName of stores) {
        const store = importStores.get(storeName) ?? localforage.createInstance({ name: "infinite-canvas", storeName });
        importStores.set(storeName, store);
        await store.ready();
    }
    await canvasTransaction(["app_state", ...stores], (tx, fail) => {
        const store = tx.objectStore("app_state");
        const check = store.get(name);
        check.onsuccess = () => {
            try {
                const raw = check.result ?? null;
                const merged = raw === expected ? directory : mergeDirectory(prior, raw && JSON.parse(raw), local, changed);
                // add, not put: a key collision must roll back the entire import.
                media?.forEach((blob, key) => tx.objectStore(fileStore(key)).add(blob, key));
                const backup = archive ?? (migrating ? expected : null);
                if (backup) store.add(backup, name + ":archive:" + nanoid());
                for (const project of projects) {
                    if (!project.summary && (migrating || old.get(project.id) !== project)) store.put(project, name + ":project:" + project.id);
                }
                for (const id of old.keys()) if (!remaining.has(id)) store.delete(name + ":project:" + id);
                store.put(merged, name);
            } catch (error) { fail(error); }
        };
    });
    // Keep this window's baseline until it actually reloads the foreign bodies.
    // Returning merged here would make a later edit of a stale body appear current.
    return directory;
}
