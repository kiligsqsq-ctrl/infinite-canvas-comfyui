import type { CanvasExportFile } from "@/types/canvas-export";

export class MissingCanvasMediaError extends Error {
    constructor(key: string) { super(`画布备份缺少素材：${key}。请先补齐素材，或使用完整备份。`); }
}

// Walk exactly the fields that carry storage keys. Never rewrite a matching string in the prompt.
export function mapCanvasMedia(value: unknown, replace: (key: string) => string, field = ""): unknown {
    if (typeof value === "string" && (field === "storageKey" || field === "references") && /^(image|video|audio|file):.+/.test(value)) return replace(value);
    if (Array.isArray(value)) return value.map(item => mapCanvasMedia(item, replace, field));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapCanvasMedia(item, replace, key)]));
    return value;
}

export function canvasMediaKeys(project: unknown) {
    const keys = new Set<string>();
    mapCanvasMedia(project, key => { keys.add(key); return key; });
    return [...keys];
}

// Validate the entire bundle before the first storage write. A malformed entry must not poison the project directory.
export function validateCanvasImport(data: CanvasExportFile, zip: ReadonlyMap<string, Blob>) {
    if (data?.app !== "infinite-canvas" || data.version !== 3 || !Array.isArray(data.projects) || !data.projects.length) throw new Error("Invalid canvas archive");
    for (const { project, files } of data.projects) {
        if (!Array.isArray(project?.nodes) || !Array.isArray(project.connections) || !Array.isArray(files)
            || typeof project.title !== "string" || (project.chatSessions != null && !Array.isArray(project.chatSessions))) {
            throw new Error("Invalid canvas data");
        }
        const ids = new Set<string>();
        for (const node of project.nodes) {
            if (!node || typeof node.id !== "string" || !node.id || ids.has(node.id) || typeof node.type !== "string" ||
                ![node.position?.x, node.position?.y, node.width, node.height].every(Number.isFinite) ||
                (node.metadata?.images != null && !Array.isArray(node.metadata.images)) ||
                (node.metadata?.history != null && !Array.isArray(node.metadata.history))) throw new Error("Invalid canvas node");
            ids.add(node.id);
        }
        for (const edge of project.connections) {
            if (!edge || typeof edge.id !== "string" || !ids.has(edge.fromNodeId) || !ids.has(edge.toNodeId)) throw new Error("Invalid canvas connection");
        }
        const paths = new Set<string>();
        const keys = new Set<string>();
        for (const item of files) {
            if (!item || !/^(image|video|audio|file):.+/.test(item.storageKey) || keys.has(item.storageKey) ||
                paths.has(item.path)) throw new Error("Invalid canvas media");
            if (!item.bytes || zip.get(item.path)?.size !== item.bytes) throw new MissingCanvasMediaError(item.storageKey);
            keys.add(item.storageKey);
            paths.add(item.path);
        }
        for (const key of canvasMediaKeys(project)) if (!keys.has(key)) throw new MissingCanvasMediaError(key);
    }
}
