import type { AxiosInstance } from "axios";

export type QueueState = "queued" | "running";
type QueueSnapshot = ReadonlyMap<string, QueueState> | null;

export function createQueueReader(client: Pick<AxiosInstance, "get">) {
    const sharedQueues = new Map<string, Promise<QueueSnapshot>>();

    // Coalesce only anonymous in-flight reads. Never share credentials, full prompts or a caller's cancel signal.
    return async function readQueue(base: string, headers: Record<string, string>, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const shared = !Object.keys(headers).length;
        const fetchQueue = async (): Promise<QueueSnapshot> => {
            const { data } = await client.get<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(base + "/queue", {
                headers,
                signal: shared ? undefined : signal,
                timeout: 10_000,
            });
            if (!Array.isArray(data?.queue_running) || !Array.isArray(data?.queue_pending)) return null;
            const jobs = new Map<string, QueueState>();
            for (const [rows, state] of [
                [data.queue_pending, "queued"],
                [data.queue_running, "running"],
            ] as const) {
                for (const row of rows) {
                    if (!Array.isArray(row) || typeof row[1] !== "string" || !row[1]) return null;
                    jobs.set(row[1], state);
                }
            }
            return jobs;
        };
        if (!shared) return fetchQueue();
        let pending = sharedQueues.get(base);
        if (!pending) {
            pending = fetchQueue().finally(() => sharedQueues.delete(base));
            sharedQueues.set(base, pending);
        }
        if (!signal) return pending;
        let stop: () => void;
        const canceled = new Promise<never>((_, reject) => {
            stop = () => reject(new DOMException("Aborted", "AbortError"));
            signal.addEventListener("abort", stop, { once: true });
        });
        try {
            return await Promise.race([pending, canceled]);
        } finally {
            signal.removeEventListener("abort", stop!);
        }
    };
}
