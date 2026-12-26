import { useState } from "react";
import { useTranslation } from "react-i18next";
import { loadCanvasProject, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { readCanvasVersions, saveCanvasVersion } from "@/services/canvas-history-storage";

export function CanvasProjectHistory({ projects, restore }: { projects: CanvasProject[]; restore: (project: CanvasProject) => void }) {
    const { t } = useTranslation();
    const [entries, setEntries] = useState<Awaited<ReturnType<typeof readCanvasVersions>>>([]);
    const [projectId, setProjectId] = useState("");
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const refresh = async (save = false) => {
        setBusy(true);
        setFailed(false);
        try {
            const project = projects.find((item) => item.id === projectId);
            if (save && project) await saveCanvasVersion(await loadCanvasProject(project.id), true);
            setEntries(await readCanvasVersions());
        } catch { setFailed(true); } finally { setBusy(false); }
    };
    return <details className="rounded-lg border p-3" onToggle={(event) => { if (event.currentTarget.open) void refresh(); }}>
        <summary className="cursor-pointer text-sm font-medium">{t("canvas.projectVersions")}</summary>
        <div className="mt-3 flex flex-wrap gap-2">
            <select className="rounded border bg-background px-2 py-1 text-foreground" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                <option value="">{t("canvas.allProjectVersions")}</option>
                {[...new Map([...entries.map((entry) => entry.project), ...projects].map((project) => [project.id, project])).values()].map((project) => (
                    <option key={project.id} value={project.id}>{project.title}</option>
                ))}
            </select>
            <button type="button" className="rounded border px-2 py-1" disabled={busy || !projects.some((p) => p.id === projectId)} onClick={() => void refresh(true)}>{t("canvas.saveProjectVersion")}</button>
        </div>
        {failed ? <p role="alert" className="mt-2 text-sm">{t("canvas.projectVersionFailure")}</p> : null}
        <ul className="mt-2 max-h-56 overflow-auto">
            {entries.filter((entry) => !projectId || entry.project.id === projectId).map((entry) => (
                <li key={entry.id} className="flex items-center justify-between gap-3 border-b py-2 text-sm">
                    <span>{entry.project.title} · {new Date(entry.at).toLocaleString()} · {entry.project.nodes.length} {t("canvas.projectVersionNodes")}</span>
                    <button type="button" className="shrink-0 underline" onClick={() => restore(entry.project)}>{t("canvas.restoreVersionAsCopy")}</button>
                </li>
            ))}
        </ul>
    </details>;
}
