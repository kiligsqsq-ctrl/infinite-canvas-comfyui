import localforage from "localforage";
import { nanoid } from "nanoid";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

// Use the existing app_state database. LocalForage's single-key operations cannot
// atomically publish a project and its directory, or detect another window's save.
export async function canvasTransaction(stores: string[], run: (tx: IDBTransaction) => void) {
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
                try { run(tx); } catch (error) { tx.abort(); reject(error); }
            } catch (error) { reject(error); }
            finally { db.close(); }
        };
    });
}

export async function readProjectDirectory(name: string, raw: string) {
    const record = JSON.parse(raw);
    if (record?.layout !== "projects-v1") return raw;
    const ids: string[] = record.ids;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) throw new Error("INVALID_DIRECTORY");
    const projects = await Promise.all(ids.map(async (id) => {
        const project = await localforage.getItem<CanvasProject>(name + ":project:" + id);
        if (!project || project.id !== id) throw new Error("MISSING_CANVAS_PROJECT");
        return project;
    }));
    if (await localforage.getItem(name) !== raw) throw new Error("CANVAS_STORAGE_CHANGED");
    return JSON.stringify({ state: { projects }, primaryCanvasStorage: true, version: 0 });
}

export async function commitProjectDirectory(name: string, expected: string | null, previous: CanvasProject[], projects: CanvasProject[], archive?: string) {
    const ids = projects.map((p) => p.id);
    const remaining = new Set(ids);
    if (remaining.size !== ids.length) throw new Error("DUPLICATE_PROJECT");
    const directory = JSON.stringify({ layout: "projects-v1", revision: nanoid(), ids });
    const migrating = !expected || JSON.parse(expected).layout !== "projects-v1";
    const old = new Map(previous.map((p) => [p.id, p]));
    await canvasTransaction(["app_state"], (tx) => {
        const store = tx.objectStore("app_state");
        const check = store.get(name);
        check.onsuccess = () => {
            if ((check.result ?? null) !== expected) return tx.abort();
            const backup = archive ?? (migrating ? expected : null);
            if (backup) store.add(backup, name + ":archive:" + nanoid());
            for (const project of projects) {
                if (migrating || old.get(project.id) !== project) store.put(project, name + ":project:" + project.id);
            }
            for (const id of old.keys()) if (!remaining.has(id)) store.delete(name + ":project:" + id);
            store.put(directory, name);
        };
    });
    return directory;
}
