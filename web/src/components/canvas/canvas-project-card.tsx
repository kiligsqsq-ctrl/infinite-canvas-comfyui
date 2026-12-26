import { Check, Download, Image as ImageIcon, Pencil, Pin, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { App, Button, Input } from "antd";
import { useTranslation } from "react-i18next";

import { resolveImageUrl } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import { retainMedia } from "@/services/media-url-cache";
import { useNearViewport } from "@/hooks/use-asset-media";
import { loadCanvasProject, useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";

export function CanvasProjectCard({ project }: { project: CanvasProject }) {
    const { message } = App.useApp();
    const { i18n, t } = useTranslation();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const renameProject = useCanvasStore((state) => state.renameProject);
    const togglePinned = useCanvasStore((state) => state.togglePinned);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const editingId = useCanvasUiStore((state) => state.editingProjectId);
    const editingTitle = useCanvasUiStore((state) => state.editingProjectTitle);
    const startEditing = useCanvasUiStore((state) => state.startEditingProject);
    const setEditingTitle = useCanvasUiStore((state) => state.setEditingProjectTitle);
    const stopEditing = useCanvasUiStore((state) => state.stopEditingProject);
    const toggleSelected = useCanvasUiStore((state) => state.toggleSelectedProjectId);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const editing = editingId === project.id;
    const selected = selectedIds.includes(project.id);
    const open = () => navigate(`/canvas/${project.id}${searchParams.toString() ? `?${searchParams.toString()}` : ""}`);
    const saveTitle = async () => {
        try { await loadCanvasProject(project.id); }
        catch (error) { message.error((error as Error).message); return; }
        renameProject(project.id, editingTitle);
        stopEditing();
    };

    const imageNode = project.nodes.find((node) => node.type === "image" && (node.metadata?.content || node.metadata?.storageKey));
    const videoNode = project.nodes.find((node) => node.type === "video" && (node.metadata?.storageKey || node.metadata?.content));
    const { ref, visible } = useNearViewport<HTMLElement>();
    const key = project.summary?.cover?.storageKey ?? (imageNode ?? videoNode)?.metadata?.storageKey;
    const content = (imageNode ?? videoNode)?.metadata?.content;
    const kind = project.summary?.cover?.type ?? (imageNode ? "image" : "video");
    const [cover, setCover] = useState("");
    useEffect(() => retainMedia(() => cover), [cover]);

    useEffect(() => {
        let active = true;
        setCover("");
        if (!visible) return;
        const resolve = kind === "image" ? resolveImageUrl : resolveMediaUrl;
        void resolve(key, content).then((url) => {
            if (active) setCover(url);
        }).catch(() => { if (active) setCover(""); });
        return () => {
            active = false;
        };
    }, [visible, kind, key, content]);

    return (
        <article ref={ref} className="group flex min-h-44 cursor-pointer flex-col justify-between overflow-hidden rounded-2xl bg-[#f1eee8] p-5 transition hover:bg-[#ebe6dc] dark:bg-white/5 dark:hover:bg-white/10" onClick={() => !editing && open()}>
            <div className="-mx-5 -mt-5 mb-4 h-36 overflow-hidden bg-stone-200/60 dark:bg-white/5">
                {cover && kind === "image" ? (
                    <img src={cover} alt="" className="h-full w-full object-cover" />
                ) : cover && kind === "video" ? (
                    <video src={cover} muted playsInline preload="metadata" className="h-full w-full object-cover" />
                ) : (
                    <div className="flex h-full items-center justify-center text-stone-400 dark:text-stone-500">
                        <ImageIcon className="size-8" />
                    </div>
                )}
            </div>
            <div className="flex items-start gap-3">
                <input
                    type="checkbox"
                    checked={selected}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => toggleSelected(project.id, event.target.checked)}
                    className="mt-1 size-4 accent-stone-950 dark:accent-stone-100"
                    aria-label={t("canvas.project.select", { name: project.title })}
                />
                {editing ? (
                    <Input className="min-w-0" value={editingTitle} onClick={(event) => event.stopPropagation()} onChange={(event) => setEditingTitle(event.target.value)} onKeyDown={(event) => event.key === "Enter" && saveTitle()} autoFocus />
                ) : (
                    <button
                        type="button"
                        className="min-w-0 cursor-pointer text-left"
                        onClick={(event) => {
                            event.stopPropagation();
                            open();
                        }}
                    >
                        <h2 className="truncate text-xl font-semibold">{project.title}</h2>
                        <p className="mt-3 text-sm leading-6 text-stone-600 dark:text-stone-400">
                            {t("canvas.project.stats", { nodes: project.summary?.nodeCount ?? project.nodes.length, connections: project.summary?.edgeCount ?? project.connections.length })}
                        </p>
                    </button>
                )}
            </div>
            <div className="mt-8 flex items-end justify-between gap-3">
                <p className="text-xs text-stone-500">{t("canvas.project.updated", { date: new Date(project.updatedAt).toLocaleString(i18n.resolvedLanguage, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) })}</p>
                <div className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
                    {editing ? (
                        <>
                            <Button type="text" size="small" shape="circle" icon={<Check className="size-4" />} onClick={saveTitle} aria-label={t("canvas.project.saveName")} />
                            <Button type="text" size="small" shape="circle" icon={<X className="size-4" />} onClick={stopEditing} aria-label={t("canvas.project.cancelRename")} />
                        </>
                    ) : (
                        <>
                            <Button
                                type="text"
                                size="small"
                                shape="circle"
                                icon={<Pin className={`size-4 ${project.pinned ? "text-amber-500" : ""}`} />}
                                onClick={() => void loadCanvasProject(project.id).then(() => togglePinned(project.id)).catch(error => message.error(error.message))}
                                aria-label={t(project.pinned ? "canvas.unpinProject" : "canvas.pinProject")}
                                title={t(project.pinned ? "canvas.unpinProject" : "canvas.pinProject")}
                            />
                            <Button type="text" size="small" shape="circle" icon={<Download className="size-4" />} onClick={() => void exportCanvasProjects([project], project.title || t("canvas.title")).catch(error => message.error(error.message || t("canvas.sidePanel.exportFailed")))} aria-label={t("canvas.project.export")} />
                            <Button type="text" size="small" shape="circle" icon={<Pencil className="size-4" />} onClick={() => startEditing(project.id, project.title)} aria-label={t("canvas.project.rename")} />
                            <Button type="text" size="small" shape="circle" icon={<Trash2 className="size-4" />} onClick={() => setDeleteIds([project.id])} aria-label={t("canvas.project.delete")} />
                        </>
                    )}
                </div>
            </div>
        </article>
    );
}
