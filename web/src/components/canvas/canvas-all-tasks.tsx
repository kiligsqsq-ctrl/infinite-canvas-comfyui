import { useChooseVideoOutput } from "@/hooks/use-choose-video-output";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useMemo, useState } from "react";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { recoverRecordedVideo, useVideoDownloads } from "@/stores/canvas/canvas-video-delivery";
import { readTaskArchive, stopRegisteredGeneration, useGenerationTaskStore, type GenerationTask, type TaskArchive } from "@/stores/use-generation-task-store";
import { loadCanvasProject, type CanvasProject } from "@/stores/canvas/use-canvas-store";

export function CanvasAllTasks({ projects }: { projects: CanvasProject[] }) {
    const { t } = useTranslation();
    const tasks = useGenerationTaskStore((state) => state.tasks);
    const downloads = useVideoDownloads();
    const archiveHead = useGenerationTaskStore(state => state.archiveHead);
    const [archive, setArchive] = useState<TaskArchive>();
    const [open, setOpen] = useState(false);
    const older = archive ? archive.older : archiveHead;
    const projectMap = useMemo(() => new Map((open ? projects : []).map(project =>
        [project.id, { title: project.title, summary: project.summary, nodes: new Map(project.nodes.map(node => [node.id, node])) }])), [open, projects]);
    const config = useEffectiveConfig();
    const chooseVideo = useChooseVideoOutput();
    const [recovering, setRecovering] = useState(false);
    const [error, setError] = useState("");
    const showOlder = async (key: string) => {
        setRecovering(true);
        setError("");
        try { setArchive(await readTaskArchive(key)); }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setRecovering(false); }
    };
    const recover = async (task: GenerationTask) => {
        setRecovering(true);
        setError("");
        try {
            await loadCanvasProject(task.projectId);
            await recoverRecordedVideo(task, config, chooseVideo);
        }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setRecovering(false); }
    };
    return <details className="rounded-lg border p-3" onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-sm font-medium">{t("canvas.allGenerationTasks")}</summary>
        {!tasks.length && !archive ? <p className="mt-2 text-sm">{t("canvas.taskCenter.empty")}</p> : null}
        <div className="flex gap-3 text-sm">
            {archive && <button disabled={recovering} type="button" className="underline" onClick={() => setArchive(undefined)}>{t("canvas.recentTasks")}</button>}
            {older && <button disabled={recovering} type="button" className="underline" onClick={() => void showOlder(older)}>{t("canvas.olderTasks")}</button>}
        </div>
        {error && <p role="alert">{error}</p>}
        <ul className="mt-2 max-h-64 overflow-auto">
            {open && (archive?.tasks ?? tasks).map((task) => {
                const project = projectMap.get(task.projectId);
                const active = task.status === "queued" || task.status === "running";
                const node = task.resultNodeId ? project?.nodes.get(task.resultNodeId) : undefined;
                const result = !active && task.backendId && node?.metadata?.comfyVideoJob?.promptId === task.backendId ? node : undefined;
                const alreadySaved = task.status === "completed" && project?.summary &&
                    (project.summary.savedVideoTaskIds?.includes(task.id) ?? true);
                const recoverable = project && !active && !alreadySaved && (task.localVideo || task.videoRecovery);
                const inPlace = result?.metadata?.videoRetry && (!result.metadata.videoRetry.taskId || result.metadata.videoRetry.taskId === task.id);
                const complete = result?.metadata?.storageKey && !result.metadata.missingMedia && result.metadata.status === "success";
                return <li key={task.id} className="flex flex-wrap justify-between gap-2 border-b py-2 text-sm">
                <div>
                    <p>{task.title} · {task.status !== "completed" && task.videoRecovery?.job.awaitingOutput ? "生成完成 · 待确认成片" : t(`canvas.taskCenter.status.${task.status}`)}</p>
                    {task.backendId ? <p className="text-xs opacity-65">{t("canvas.comfyTaskId", { id: task.backendId })}</p> : null}
                </div>
                <div className="flex gap-2">
                    {project ? <Link className="underline" to={`/canvas/${encodeURIComponent(task.projectId)}?nodeId=${encodeURIComponent(task.resultNodeId || task.runningNodeId)}`}>{project.title}</Link> : null}
                    {active && !task.localVideo ? <button className="underline" type="button" onClick={() => stopRegisteredGeneration(task.id)}>{t("canvas.taskCenter.cancel")}</button> : null}
                    {downloads[task.id] ? <button type="button" className="underline" onClick={() => downloads[task.id]?.abort()}>停止下载</button> : recoverable && (!complete || task.status === "unconfirmed") && <button disabled={recovering} className="underline" type="button"
                        onClick={() => void recover(task)}>{t(inPlace || project.summary || task.localVideo ? "canvas.videoRecover" : "canvas.recoverSeparate")}</button>}
                </div>
            </li>})}
        </ul>
    </details>;
}
