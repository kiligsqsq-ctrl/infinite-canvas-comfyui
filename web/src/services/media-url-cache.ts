// Cached object URLs pin Blob data independently of IndexedDB. Readers of the
// same key share one in-flight lookup; evict only after a full idle interval.
const urls = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
const owners = new Set<() => unknown>();
let idle = new Set<string>();

export function retainMedia(read: () => unknown) {
    owners.add(read);
    return () => { owners.delete(read); };
}

export function forgetMediaUrl(key: string) {
    const url = urls.get(key);
    if (url) URL.revokeObjectURL(url);
    urls.delete(key);
    pending.delete(key);
    idle.delete(key);
}

export function cacheMediaUrl(key: string, url: string) {
    if (urls.get(key) !== url) forgetMediaUrl(key);
    urls.set(key, url);
    return url;
}

export async function readMediaUrl(key: string, read: (key: string) => Promise<Blob | null>, fallback: string) {
    idle.delete(key);
    const cached = urls.get(key);
    if (cached) return cached;
    let lookup = pending.get(key);
    if (!lookup) {
        lookup = read(key).then(blob => {
            if (pending.get(key) !== lookup) return urls.get(key) || "";
            return blob ? cacheMediaUrl(key, URL.createObjectURL(blob)) : "";
        }).catch(() => "").finally(() => {
            if (pending.get(key) === lookup) pending.delete(key);
        });
        pending.set(key, lookup);
    }
    return (await lookup) || fallback;
}

export function releaseIdleMedia(assets: unknown) {
    if (!urls.size) return;
    const live = new Set<string>();
    const seen = new WeakSet<object>();
    function visit(value: unknown) {
        if (typeof value === "string") {
            if (value.startsWith("blob:")) live.add(value);
        } else if (value && typeof value === "object" && !seen.has(value)) {
            seen.add(value);
            for (const item of Object.values(value)) visit(item);
        }
    }
    visit(assets);
    for (const read of owners) visit(read());
    const next = new Set<string>();
    for (const [key, url] of urls) {
        if (live.has(url)) continue;
        if (idle.has(key)) forgetMediaUrl(key);
        else next.add(key);
    }
    idle = next;
}
