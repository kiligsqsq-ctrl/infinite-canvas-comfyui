import localforage from "localforage";
import type { StateStorage } from "zustand/middleware";
import { canvasTransaction } from "@/services/canvas-project-storage";

localforage.config({
    name: "infinite-canvas",
    storeName: "app_state",
});

export const primaryLocalForageStorage = {
    getItem: (name: string) => localforage.getItem<string>(name),
    setItem: (name: string, value: string) => localforage.setItem(name, value),
    removeItem: (name: string) => localforage.removeItem(name),
};

// The journal lives in a separate IndexedDB database. localStorage stores only a pointer;
// an old primary record must not win after a failed write and a restart.
const journal = localforage.createInstance({ name: "infinite-canvas-recovery", storeName: "pending", driver: localforage.INDEXEDDB });
const writes = new Map<string, Promise<void>>();
const blockedReads = new Set<string>();
const failures = new Map<string, string>();
const listeners = new Set<() => void>();
export const storageWarnings = {
    subscribe(callback: () => void) {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
    },
    current: () => [...failures.values()].join(" "),
};
function report(name: string, reason = "") {
    if (reason) failures.set(name, reason);
    else failures.delete(name);
    listeners.forEach(callback => callback());
}

function schedule(name: string, run: () => Promise<void>) {
    const next = (writes.get(name) ?? Promise.resolve()).then(run).catch(() => {
        report(name, "任务或插件记录保存失败。请勿关闭窗口，请检查磁盘空间与存储权限。");
    });
    writes.set(name, next);
    return next.finally(() => { if (writes.get(name) === next) writes.delete(name); });
}
const marker = (name: string) => name + ":journal";
const usingJournal = "主存储暂不可用，任务或插件记录已写入备用存储。";

export const localForageStorage: StateStorage = {
    getItem: async (name) => {
        if (typeof window === "undefined") return null;
        await writes.get(name);
        try {
            const active = window.localStorage.getItem(marker(name)) === "1";
            const value = active ? await journal.getItem<string>(name) : await localforage.getItem<string>(name);
            if (active && value == null) throw new Error("Missing journal");
            const raw = value ?? window.localStorage.getItem(name);
            if (raw !== null) JSON.parse(raw);
            blockedReads.delete(name);
            report(name, active ? usingJournal : "");
            return raw;
        } catch (error) {
            blockedReads.add(name);
            report(name, "无法读取原有任务或插件记录，已停止写入该记录以保护原数据。请检查存储后重开。");
            throw error;
        }
    },
    setItem: (name, value) => schedule(name, async () => {
        if (typeof window === "undefined" || blockedReads.has(name)) return;
        await saveRecord(name, value);
    }),
    removeItem: name => schedule(name, async () => {
        if (typeof window === "undefined" || blockedReads.has(name)) return;
        await localforage.removeItem(name);
        await journal.removeItem(name);
        window.localStorage.removeItem(marker(name));
        window.localStorage.removeItem(name);
        report(name);
    }),
};

async function saveRecord(name: string, value: string) {
    try {
        await localforage.setItem(name, value);
    } catch {
        await journal.setItem(name, value);
        window.localStorage.setItem(marker(name), "1");
        report(name, usingJournal);
        return;
    }
    if (window.localStorage.getItem(marker(name)) === "1") {
        window.localStorage.removeItem(marker(name));
        await journal.removeItem(name).catch(() => {});
    }
    report(name);
}

// Keep the read, merge, journal hand-off and durable acknowledgement under one
// cross-window lock. A storage error must leave the caller's delta outstanding.
export function updateLocalRecord(name: string, merge: (raw: string | null) => string, committed: () => void) {
    return schedule(name, async () => {
        if (typeof window === "undefined" || blockedReads.has(name)) return;
        const locks = window.navigator?.locks;
        if (locks) {
            await locks.request(name, async () => {
                const active = window.localStorage.getItem(marker(name)) === "1";
                const record = await (active ? journal : localforage).getItem<string>(name);
                if (active && record == null) throw new Error("Missing journal");
                await saveRecord(name, merge(record ?? window.localStorage.getItem(name)));
            });
        } else {
            // HTTP on the LAN may lack Web Locks. Use a single IndexedDB transaction,
            // never a racy read followed by a separate blind write.
            await transformRecord(name, merge);
            report(name);
        }
        committed();
    });
}

async function transformRecord(name: string, change: (raw: string | null, store: IDBObjectStore) => string | undefined) {
    await canvasTransaction(["app_state"], (tx, fail) => {
        const store = tx.objectStore("app_state");
        const read = store.get(name);
        read.onsuccess = () => {
            try {
                if (window.localStorage.getItem(marker(name)) === "1") throw new Error("Pending journal");
                const next = change(read.result ?? window.localStorage.getItem(name), store);
                if (next !== undefined) store.put(next, name);
            } catch (error) { fail(error); }
        };
    });
}

// Archive pages and their head must become visible in the same transaction.
// Never compact a stale primary record while the recovery journal is active.
export async function archiveLocalRecord(name: string, compact: (raw: string) => { value: string; pages: Map<string, string> } | undefined) {
    await writes.get(name);
    if (typeof window === "undefined" || blockedReads.has(name)) return;
    const save = () => transformRecord(name, (raw, store) => {
        const result = raw && compact(raw);
        if (!result) return;
        result.pages.forEach((value, key) => store.add(value, key));
        return result.value;
    });
    const locks = window.navigator?.locks;
    if (locks) await locks.request(name, save);
    else await save();
}
