import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { App, Button, Input, Select } from "antd";
import { Download, FileUp, Plus, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { nanoid } from "nanoid";

import { mapCanvasMedia, MissingCanvasMediaError, validateCanvasImport } from "@/lib/canvas/validate-canvas-import";
import { readZip } from "@/lib/zip";
import { CanvasDeleteProjectsDialog } from "@/components/canvas/canvas-delete-projects-dialog";
import { CanvasProjectCard } from "@/components/canvas/canvas-project-card";
import type { CanvasExportFile } from "@/types/canvas-export";
import { importCanvasProjects, refreshCanvasCatalog, useCanvasStore, useCanvasSaveStatus } from "@/stores/canvas/use-canvas-store";
import { hasPendingCanvasWork, useVideoDeliveries } from "@/stores/canvas/canvas-video-delivery";
import { CanvasConflictAction, CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasProjectHistory } from "@/components/canvas/canvas-project-history";
import { CanvasStorageUsage } from "@/components/canvas/canvas-storage-usage";
import { CanvasAllTasks } from "@/components/canvas/canvas-all-tasks";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";

type ProjectSortMode = "updated" | "created" | "title";

export default function CanvasPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef(false);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const loadError = useCanvasSaveStatus((state) => state.loadError);
    const unavailable = useCanvasSaveStatus(state => state.unavailable);
    const projects = useCanvasStore((state) => state.projects);
    const createProject = useCanvasStore((state) => state.createProject);
    const importProject = useCanvasStore((state) => state.importProject);
    const selection = useCanvasUiStore((state) => state.selectedProjectIds);
    const selectedIds = useMemo(() => {
        const available = new Set(projects.map(project => project.id));
        return selection.filter(id => available.has(id));
    }, [projects, selection]);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const [keyword, setKeyword] = useState("");
    const [importing, setImporting] = useState(false);
    const [sortMode, setSortMode] = useState<ProjectSortMode>("updated");

    const mode = searchParams.get("mode");
    const saveStatus = useCanvasSaveStatus(state => state.status);
    useEffect(() => {
        if (!hydrated || mode || saveStatus !== "saved" || importing) return;
        let active = true;
        const refresh = () => void refreshCanvasCatalog(() => {
            const ui = useCanvasUiStore.getState();
            return active && !ui.editingProjectId && !ui.deleteProjectIds.length &&
                !Object.keys(useVideoDeliveries.getState()).length &&
                !useCanvasStore.getState().projects.some(project => hasPendingCanvasWork(project.id));
        }).catch(() => {
            if (active) message.warning("暂时无法刷新其他窗口的画布，已保留当前列表。请稍后切回此窗口重试。");
        });
        refresh();
        window.addEventListener("focus", refresh);
        return () => {
            active = false;
            window.removeEventListener("focus", refresh);
        };
    }, [hydrated, mode, saveStatus, importing, message]);

    const enterProject = (id: string) => {
        navigate(`/canvas/${id}`);
    };
    const createAndEnter = () => enterProject(createProject(t("canvas.defaultTitle", { count: projects.length + 1 })));
    const importCanvas = async (file?: File) => {
        if (!file || importing) return;
        setImporting(true);
        let saving = false;
        try {
            const zip = await readZip(file);
            const projectFile = zip.get("projects.json");
            if (!projectFile) throw new Error("missing projects.json");
            const data = JSON.parse(await projectFile.text()) as CanvasExportFile;
            validateCanvasImport(data, zip);
            const media = new Map<string, Blob>();
            const restored = data.projects.map(({ project, files }) => {
                const keys = new Map<string, string>();
                const remapKey = (old: string) => {
                    const key = keys.get(old) ?? `${old.split(":")[0]}:${nanoid()}`;
                    keys.set(old, key);
                    return key;
                };
                const imported = mapCanvasMedia(project, remapKey) as typeof project;
                for (const item of files) {
                    const blob = zip.get(item.path);
                    if (!blob) throw new MissingCanvasMediaError(item.storageKey);
                    const key = remapKey(item.storageKey);
                    const typedBlob = blob.type ? blob : blob.slice(0, blob.size, item.mimeType);
                    if (media.has(key)) throw new Error("DUPLICATE_MEDIA");
                    media.set(key, typedBlob);
                }
                return imported;
            });
            saving = true;
            await importCanvasProjects(restored, media);
            message.success(t("canvas.imported", { count: data.projects.length }));
        } catch (error) {
            if (error instanceof MissingCanvasMediaError) message.error(error.message);
            else if (!saving) message.error(t("canvas.importFailed"));
            else if (error instanceof Error && error.name === "QuotaExceededError") message.error(t("canvas.importStorageFull"));
            else if (error instanceof Error && error.message === "CANVAS_STORAGE_CHANGED") message.error(t("canvas.importConflict"));
            else message.error(t("canvas.importSaveFailed"));
        } finally {
            setImporting(false);
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!hydrated || autoOpenRef.current || (mode !== "new" && mode !== "recent")) return;
        autoOpenRef.current = true;
        enterProject(mode === "new" ? createProject(t("canvas.defaultTitle", { count: projects.length + 1 })) : projects[0]?.id || createProject(t("canvas.defaultTitle", { count: projects.length + 1 })));
    }, [createProject, hydrated, mode, projects, t]);

    const visibleProjects = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        const filtered = query ? projects.filter((project) => project.title.toLowerCase().includes(query)) : projects;
        const sorted = [...filtered];
        switch (sortMode) {
            case "created":
                return sorted.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.createdAt.localeCompare(a.createdAt));
            case "title":
                return sorted.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || a.title.localeCompare(b.title, "zh-CN"));
            default:
                return sorted.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt));
        }
    }, [keyword, projects, sortMode]);

    if (loadError) return <CanvasRefreshShell />;
    if (hydrated && (mode === "new" || mode === "recent")) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">{t("canvas.opening")}</main>;

    return (
        <main className="h-full overflow-auto bg-background text-stone-950 dark:text-stone-100">
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
                <header className="flex flex-wrap items-end justify-between gap-4 border-b border-stone-200 pb-6 dark:border-stone-800">
                    <div>
                        <p className="text-xs text-stone-500">{t("canvas.library")}</p>
                        <h1 className="mt-3 text-3xl font-semibold">{t("canvas.title")}</h1>
                    </div>
                    <div className="flex items-center gap-2">
                        {selectedIds.length ? (
                            <>
                                <Button disabled={!hydrated} icon={<Download className="size-4" />} onClick={() => void exportCanvasProjects(projects.filter((project) => selectedIds.includes(project.id)), `${t("canvas.title")}-${selectedIds.length}`).catch(error => message.error(error.message || t("canvas.sidePanel.exportFailed")))}>
                                    {t("canvas.exportSelected")}
                                </Button>
                                <Button disabled={!hydrated} onClick={() => setDeleteIds(selectedIds)}>
                                    {t("canvas.deleteSelected")}
                                </Button>
                            </>
                        ) : null}
                        {projects.length ? (
                            <Button disabled={!hydrated} onClick={() => setDeleteIds(projects.map((project) => project.id))}>
                                {t("canvas.deleteAll")}
                            </Button>
                        ) : null}
                        <Button disabled={!hydrated} loading={importing} icon={<FileUp className="size-4" />} onClick={() => inputRef.current?.click()}>
                            {t("canvas.import")}
                        </Button>
                        <Button disabled={!hydrated} type="primary" icon={<Plus className="size-4" />} onClick={createAndEnter}>
                            {t("canvas.create")}
                        </Button>
                    </div>
                </header>
                <CanvasConflictAction />
                {unavailable.length > 0 && <div role="alert" className="rounded-lg border p-3 text-sm">
                    有 {unavailable.length} 张画布暂时无法读取。原记录已保留，其他画布可正常使用。请先在历史版本中恢复副本。
                    <details className="mt-1"><summary>查看画布编号</summary>{unavailable.join("、")}</details>
                </div>}
                {hydrated ? <CanvasProjectHistory projects={projects} restore={(project) => enterProject(importProject({ ...project, title: t("canvas.restoredVersionTitle", { title: project.title }) }))} /> : null}
                {hydrated ? <CanvasStorageUsage /> : null}
                {hydrated ? <CanvasAllTasks projects={projects} /> : null}

                {hydrated && projects.length ? (
                    <div className="flex flex-wrap items-center gap-3">
                        <Input
                            className="w-64"
                            allowClear
                            size="small"
                            prefix={<Search className="size-3.5 text-stone-400" />}
                            placeholder={t("canvas.searchProjects")}
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value)}
                        />
                        <Select
                            size="small"
                            className="min-w-32"
                            value={sortMode}
                            onChange={(value) => setSortMode(value as ProjectSortMode)}
                            options={[
                                { value: "updated", label: t("canvas.sortUpdated") },
                                { value: "created", label: t("canvas.sortCreated") },
                                { value: "title", label: t("canvas.sortTitle") },
                            ]}
                        />
                    </div>
                ) : null}

                {!hydrated ? (
                    <section className="flex min-h-[360px] items-center justify-center border-y border-stone-200 text-sm text-stone-500 dark:border-stone-800">{t("canvas.loading")}</section>
                ) : projects.length ? (
                    visibleProjects.length ? (
                        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
                            {visibleProjects.map((project) => (
                                <CanvasProjectCard key={project.id} project={project} />
                            ))}
                        </div>
                    ) : (
                        <section className="flex min-h-[240px] items-center justify-center border-y border-stone-200 text-sm text-stone-500 dark:border-stone-800">{t("canvas.noMatch")}</section>
                    )
                ) : (
                    <section className="flex min-h-[360px] flex-col items-center justify-center border-y border-stone-200 text-center dark:border-stone-800">
                        <h2 className="text-xl font-medium">{t("canvas.empty")}</h2>
                        <p className="mt-3 text-sm text-stone-500">{t("canvas.emptyDescription")}</p>
                        <Button type="primary" className="mt-6" icon={<Plus className="size-4" />} onClick={createAndEnter}>
                            {t("canvas.create")}
                        </Button>
                    </section>
                )}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog />
        </main>
    );
}
