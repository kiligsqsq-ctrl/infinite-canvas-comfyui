import { canvasTransaction } from "./canvas-project-storage";

const files = ["image_files", "media_files"];
const trash = "trash:";
const referencePattern = /(?:image|video|audio|file):[\w-]+/g;

// Re-scan inside the same transaction as the move. Never delete a blob
// permanently. Reads can still resolve a recycled key, including during undo.
export async function scanCanvasRecycle(action: "preview" | "move" | "restore", approved = new Set<string>()) {
    const request = indexedDB.open("infinite-canvas");
    const stores = await new Promise<string[]>((resolve, reject) => {
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            resolve(Array.from(request.result.objectStoreNames));
            request.result.close();
        };
    });
    if (!["app_state", "canvas_history", ...files].every((key) => stores.includes(key))) throw new Error("STORAGE_NOT_READY");
    const live = new Set<string>();
    const scan = (record: unknown) => {
        const text = typeof record === "string" ? record : JSON.stringify(record);
        for (const key of text?.match(referencePattern) ?? []) live.add(key);
    };
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (action !== "restore" && key?.startsWith("infinite-canvas:") && key.endsWith(":journal")) throw new Error("STORAGE_NOT_READY");
        if (key?.startsWith("infinite-canvas")) scan(localStorage.getItem(key));
    }
    const report = { candidates: [] as string[], bytes: 0, recycled: 0, recycledBytes: 0 };
    await canvasTransaction(stores, (tx) => {
        const references = stores.filter((name) => !files.includes(name));
        let pending = references.length;
        const inspect = (name: string) => {
            const store = tx.objectStore(name);
            const cursor = store.openCursor();
            cursor.onsuccess = () => {
                const item = cursor.result;
                if (!item) return;
                const key = String(item.key);
                const recycled = key.startsWith(trash);
                const original = recycled ? key.slice(trash.length) : key;
                if (/^(image|video|audio|file):[\w-]+$/.test(original) && item.value instanceof Blob) {
                    if (recycled) {
                        report.recycled++;
                        report.recycledBytes += item.value.size;
                    } else if (!live.has(key)) {
                        report.candidates.push(key);
                        report.bytes += item.value.size;
                    }
                    if ((recycled && action === "restore") || (!recycled && action === "move" && approved.has(key) && !live.has(key))) {
                        store.add(item.value, recycled ? original : trash + original);
                        item.delete();
                    }
                }
                item.continue();
            };
        };
        for (const name of references) {
            const request = tx.objectStore(name).openCursor();
            request.onsuccess = () => {
                const item = request.result;
                if (item) { scan(item.value); item.continue(); }
                else if (--pending === 0) files.forEach(inspect);
            };
        }
    });
    return report;
}
