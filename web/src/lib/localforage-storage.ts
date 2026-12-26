import localforage from "localforage";
import type { StateStorage } from "zustand/middleware";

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
