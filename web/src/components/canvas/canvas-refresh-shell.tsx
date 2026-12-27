import { useTranslation } from "react-i18next";
import { useState } from "react";
import { saveAs } from "file-saver";
import { App } from "antd";
import { useNavigate } from "react-router-dom";
import { hasPendingCanvasWork } from "@/stores/canvas/canvas-video-delivery";
import { canvasConflictSummary, chooseConflictingCanvasSave, readCanvasRecoveryCopies, saveConflictCopies, useCanvasStore, useCanvasSaveStatus } from "@/stores/canvas/use-canvas-store";

export function CanvasConflictAction() {
    const show = useCanvasSaveStatus(s => s.conflict && s.status === "failed");
    const { modal, message } = App.useApp();
    const navigate = useNavigate();
    if (!show) return null;
    return <button type="button" className="text-xs underline" onClick={() => modal.confirm({
        title: "另一窗口也修改了这张画布",
        content: "保留磁盘上的最新版本，将本窗口未保存的编辑另存为冲突副本，然后回到画布列表。本窗口未完成的删除不会重做。",
        okText: "另存并返回列表", cancelText: "暂不处理",
        onOk: async () => {
            if (useCanvasStore.getState().projects.some(p => hasPendingCanvasWork(p.id))) {
                message.warning("请先等待当前任务完成，再处理保存冲突。");
                return;
            }
            try { await saveConflictCopies(); navigate("/canvas", { replace: true }); }
            catch (error) { message.error(error instanceof Error ? error.message : "另存失败，请勿关闭当前窗口。"); }
        },
    })}>另存冲突副本</button>;
}

export function CanvasRefreshShell() {
    const { t } = useTranslation();
    const error = useCanvasSaveStatus((state) => state.loadError);
    const [busy, setBusy] = useState(false);
    const [actionFailed, setActionFailed] = useState(false);
    const act = async (action: () => Promise<unknown>) => {
        setBusy(true);
        setActionFailed(false);
        try { await action(); } catch { setActionFailed(true); } finally { setBusy(false); }
    };
    if (error) return (
        <main className="flex h-full min-h-48 flex-col items-center justify-center gap-4 bg-background p-6 text-center text-foreground" role="alert">
            <p>{t(error === "conflict" ? "canvas.storageConflict" : "canvas.storageReadFailed")}</p>
            {error === "conflict" ? <div className="grid max-h-64 max-w-full grid-cols-2 gap-3 overflow-auto text-left text-sm">
                {canvasConflictSummary().map(({ source, projects }) => <section key={source} className="rounded-lg border p-3">
                    <strong>{t(source === "primary" ? "canvas.storageUsePrimary" : "canvas.storageUseLegacy")} · {projects.length}</strong>
                    {projects.map((p) => <p className="mt-2 break-all" key={p.id}>{p.title} · {p.count} {t("canvas.nodeCountLabel")} · {new Date(p.updatedAt).toLocaleString()}</p>)}
                </section>)}
            </div> : null}
            <div className="flex flex-wrap justify-center gap-2">
                <button type="button" disabled={busy} className="rounded-lg border px-4 py-2" onClick={() => void act(async () => { await useCanvasStore.persist.rehydrate(); })}>{t("common.retry")}</button>
                <button type="button" disabled={busy} className="rounded-lg border px-4 py-2" onClick={() => void act(async () => {
                    const copies = await readCanvasRecoveryCopies();
                    if (!copies.primary && !copies.legacy) throw new Error("EMPTY_CANVAS_RECOVERY");
                    saveAs(new Blob([JSON.stringify(copies, null, 2)], { type: "application/json" }), "infinite-canvas-recovery.json");
                })}>{t("canvas.storageRecoveryExport")}</button>
                {error === "conflict" ? (["primary", "legacy"] as const).map((source) => (
                    <button key={source} type="button" disabled={busy} className="rounded-lg border px-4 py-2" onClick={() => void act(() => chooseConflictingCanvasSave(source))}>
                        {t(source === "primary" ? "canvas.storageUsePrimary" : "canvas.storageUseLegacy")}
                    </button>
                )) : null}
            </div>
            {actionFailed ? <p>{t("canvas.storageRecoveryFailed")}</p> : null}
        </main>
    );
    return (
        <main className="relative h-full min-h-0 overflow-hidden bg-background text-foreground">
            <div
                className="absolute inset-0 opacity-60"
                style={{
                    backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1px)",
                    backgroundSize: "28px 28px",
                }}
            />

            <div className="absolute bottom-5 left-1/2 z-50 flex h-14 -translate-x-1/2 items-center gap-1 rounded-xl border px-2 shadow-lg backdrop-blur" style={{ background: "var(--background)", borderColor: "var(--border)" }} aria-hidden="true">
                {Array.from({ length: 7 }).map((_, index) => (
                    <div key={index} className="size-8 rounded-md bg-current opacity-10" />
                ))}
            </div>

            <div className="absolute bottom-24 left-6 z-50 h-40 w-[240px] rounded-lg border shadow-2xl backdrop-blur-sm" style={{ background: "var(--background)", borderColor: "var(--border)" }} aria-hidden="true">
                <div className="absolute left-7 top-7 h-5 w-12 rounded-sm bg-current opacity-10" />
                <div className="absolute left-28 top-16 h-6 w-16 rounded-sm bg-current opacity-10" />
                <div className="absolute bottom-7 left-16 h-8 w-20 rounded-sm bg-current opacity-10" />
                <div className="absolute inset-5 rounded border border-current opacity-15" />
            </div>

            <div className="absolute bottom-5 left-5 z-50 flex h-14 w-[260px] items-center gap-2 rounded-xl border px-2 shadow-lg backdrop-blur" style={{ background: "var(--background)", borderColor: "var(--border)" }} aria-hidden="true">
                <div className="size-8 rounded-md bg-current opacity-10" />
                <div className="size-8 rounded-md bg-current opacity-10" />
                <div className="h-1 flex-1 rounded-full bg-current opacity-10" />
                <div className="h-4 w-10 rounded bg-current opacity-10" />
                <div className="size-8 rounded-md bg-current opacity-10" />
            </div>
        </main>
    );
}
