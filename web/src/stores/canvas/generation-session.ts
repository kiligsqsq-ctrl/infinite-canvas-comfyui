import i18n from "@/i18n";
import { CanvasNodeType, type CanvasNodeData, type CanvasGenerationMode } from "@/types/canvas";
import { forgetGenerationStop, registerGenerationStop, stopRegisteredGeneration, useGenerationTaskStore } from "@/stores/use-generation-task-store";
import { deliverVideoNodes } from "./canvas-video-delivery";

export type CanvasGenerationTerminalStatus = "completed" | "failed" | "unconfirmed";

export function failureStatus(error: unknown): CanvasGenerationTerminalStatus {
    return error instanceof Error && error.name === "ComfyJobUnconfirmed" ? "unconfirmed" : "failed";
}

export function activeGenerationIds(projectId: string, tasks = useGenerationTaskStore.getState().tasks) {
    return new Set(tasks.filter((task) => task.projectId === projectId && (task.status === "queued" || task.status === "running")).flatMap((task) => [task.runningNodeId, task.resultNodeId]));
}

function generationModeForNode(node?: CanvasNodeData): CanvasGenerationMode {
    if (node?.metadata?.generationMode) return node.metadata.generationMode;
    if (node?.type === CanvasNodeType.Video) return "video";
    if (node?.type === CanvasNodeType.Audio) return "audio";
    if (node?.type === CanvasNodeType.Text) return "text";
    return "image";
}

// A run owns all its output nodes, even after the originating view unmounts.
export function createGenerationSession(projectId: string, findNode: (id: string) => CanvasNodeData | undefined, stopped: (id: string) => void) {
    const owners = new Map<string, AbortController>();
    const taskIds = new Map<AbortController, string>();
    const registry = useGenerationTaskStore.getState;
    function finishGenerationController(controller: AbortController, status: CanvasGenerationTerminalStatus = "completed") {
        for (const [id, owner] of owners) if (owner === controller) owners.delete(id);
        const taskId = taskIds.get(controller);
        if (!taskId) return;
        const task = registry().tasks.find((item) => item.id === taskId);
        if (task?.status !== "unconfirmed") registry().setTaskStatus(taskId, controller.signal.aborted && !task?.localVideo ? "canceled" : status);
        forgetGenerationStop(taskId);
        taskIds.delete(controller);
    }

    function finishGenerationRequest(id: string, controller: AbortController, status: CanvasGenerationTerminalStatus = "completed") {
        if (owners.get(id) === controller) owners.delete(id);
        if (![...owners.values()].includes(controller)) finishGenerationController(controller, status);
    }

    function startGenerationRequest(targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) {
        const previous = owners.get(targetNodeId);
        if (previous && previous !== controller) {
            previous.abort();
            finishGenerationRequest(targetNodeId, previous);
        }
        owners.set(targetNodeId, controller);
        let id = taskIds.get(controller);
        if (!id) {
            const origin = findNode(originNodeId);
            const taskId = registry().beginTask({ projectId, runningNodeId: runningId, originNodeId, title: origin?.title || i18n.t("canvas.taskCenter.untitled"), mode: generationModeForNode(origin) });
            id = taskId;
            taskIds.set(controller, taskId);
            registerGenerationStop(taskId, () => {
                // Once the file is local, allow its in-flight canvas commit to finish.
                if (registry().tasks.find((task) => task.id === taskId)?.localVideo) return;
                const others = activeGenerationIds(
                    projectId,
                    registry().tasks.filter((task) => task.id !== taskId),
                );
                const ids = new Set([...owners].filter(([key, owner]) => owner === controller && !others.has(key)).map(([key]) => key));
                controller.abort();
                if (!others.has(runningId)) stopped(runningId);
                deliverVideoNodes(projectId, (items) =>
                    items.map((node) =>
                        ids.has(node.id) && node.metadata?.status === "loading"
                            ? { ...node, metadata: { ...node.metadata, status: "idle", images: node.metadata.images?.map((image) => (image.status === "loading" ? { ...image, status: "error", errorDetails: i18n.t("common.requestCanceled") } : image)) } }
                            : node,
                    ),
                );
            });
            queueMicrotask(() => {
                if (!controller.signal.aborted && taskIds.has(controller)) registry().setTaskStatus(taskId, "running");
            });
        }
        registry().setTaskOutput(id, targetNodeId);
        return controller;
    }

    function stopGenerationByRunningId(id: string) {
        for (const task of registry().tasks) {
            if (task.projectId === projectId && (task.runningNodeId === id || task.resultNodeId === id) && (task.status === "queued" || task.status === "running")) stopRegisteredGeneration(task.id);
        }
    }

    return { taskIds, startGenerationRequest, finishGenerationRequest, finishGenerationController, stopGenerationByRunningId };
}
