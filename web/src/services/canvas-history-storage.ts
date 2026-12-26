import localforage from "localforage";
import { nanoid } from "nanoid";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

type CanvasVersion = { id: string; at: string; manual: boolean; project: CanvasProject };
const history = localforage.createInstance({ name: "infinite-canvas", storeName: "canvas_history" });
let writeQueue: Promise<unknown> = Promise.resolve();
const lastAutomaticRequest = new Map<string, number>();

export function saveCanvasVersion(project: CanvasProject, manual = false, force = false) {
    if (project.summary) return Promise.reject(new Error("画布未载入，无法保存历史版本。"));
    if (!manual && !force) {
        const now = Date.now();
        if (now - (lastAutomaticRequest.get(project.id) ?? 0) < 5 * 60_000) return Promise.resolve();
        lastAutomaticRequest.set(project.id, now);
    }
    const next = writeQueue.catch(() => {}).then(async () => {
        const old = await history.getItem<CanvasVersion[]>(project.id) ?? [];
        const at = new Date().toISOString();
        const lastAutomatic = old.find((entry) => !entry.manual);
        if (!manual && !force && lastAutomatic && Date.now() - Date.parse(lastAutomatic.at) < 5 * 60_000) return;
        const version = { id: nanoid(), at, manual, project };
        const keep = [version, ...old];
        await history.setItem(project.id, [...keep.filter((entry) => entry.manual), ...keep.filter((entry) => !entry.manual).slice(0, 8)]);
    });
    writeQueue = next;
    return next;
}

export async function readCanvasVersions() {
    const entries: CanvasVersion[] = [];
    await history.iterate<CanvasVersion[], void>((versions) => { entries.push(...versions); });
    return entries.sort((a, b) => b.at.localeCompare(a.at));
}
