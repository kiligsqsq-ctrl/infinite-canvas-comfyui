import type { CanvasExportFile } from "@/types/canvas-export";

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
        const keys = new Set<string>();
        for (const item of files) {
            if (!item || !/^(image|video|audio|file):.+/.test(item.storageKey) || keys.has(item.storageKey) ||
                !item.bytes || zip.get(item.path)?.size !== item.bytes) throw new Error("Invalid canvas media");
            keys.add(item.storageKey);
        }
    }
}
