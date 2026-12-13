import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useState } from "react";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { recoverTaskVideo } from "@/stores/canvas/canvas-video-delivery";
import type { CanvasNodeData } from "@/types/canvas";
import { stopRegisteredGeneration, useGenerationTaskStore } from "@/stores/use-generation-task-store";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

export function CanvasAllTasks({ projects }: { projects: CanvasProject[] }) {
    const { t } = useTranslation();
    const tasks = useGenerationTaskStore((state) => state.tasks);
    const projectMap = new Map(projects.map((project) => [project.id, project]));
    const config = useEffectiveConfig();
    const [recovering, setRecovering] = useState(false);
    const [error, setError] = useState("");
    const recover = async (projectId: string, node: CanvasNodeData) => {
        setRecovering(true);
        setError("");
        try { await recoverTaskVideo(projectId, node, config); }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setRecovering(false); }
    };
    return <details className="rounded-lg border p-3">
        <summary className="cursor-pointer text-sm font-medium">{t("canvas.allGenerationTasks")}</summary>
        {!tasks.length ? <p className="mt-2 text-sm">{t("canvas.taskCenter.empty")}</p> : null}
        {error && <p role="alert">{error}</p>}
        <ul className="mt-2 max-h-64 overflow-auto">
            {tasks.map((task) => {
                const project = projectMap.get(task.projectId);
                const active = task.status === "queued" || task.status === "running";
                const result = !active && task.backendId ? project?.nodes.find((node) => node.id === task.resultNodeId && node.metadata?.comfyVideoJob?.promptId === task.backendId) : undefined;
                return <li key={task.id} className="flex flex-wrap justify-between gap-2 border-b py-2 text-sm">
                <div>
                    <p>{task.title} · {t(`canvas.taskCenter.status.${task.status}`)}</p>
                    {task.backendId ? <p className="text-xs opacity-65">{t("canvas.comfyTaskId", { id: task.backendId })}</p> : null}
                </div>
                <div className="flex gap-2">
                    {project ? <Link className="underline" to={`/canvas/${encodeURIComponent(task.projectId)}?nodeId=${encodeURIComponent(task.resultNodeId || task.runningNodeId)}`}>{project.title}</Link> : null}
                    {active ? <button className="underline" type="button" onClick={() => stopRegisteredGeneration(task.id)}>{t("canvas.taskCenter.cancel")}</button> : null}
                    {result && (task.status === "unconfirmed" || !result.metadata?.storageKey || result.metadata.missingMedia || result.metadata.status === "error") && <button disabled={recovering} className="underline" type="button" onClick={() => void recover(task.projectId, result)}>{t("canvas.videoRecover")}</button>}
                </div>
            </li>})}
        </ul>
    </details>;
}
