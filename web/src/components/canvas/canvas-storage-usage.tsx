import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "@/lib/image-utils";
import { readImageStorageUsage } from "@/services/image-storage";
import { readMediaStorageUsage } from "@/services/file-storage";
import { scanCanvasRecycle } from "@/services/canvas-recycle";
import { readCanvasVersions } from "@/services/canvas-history-storage";
import { useCanvasSaveStatus } from "@/stores/canvas/use-canvas-store";
import { useGenerationTaskStore } from "@/stores/use-generation-task-store";

export function CanvasStorageUsage() {
    const { t } = useTranslation();
    const [report, setReport] = useState<Record<string, { files: number; bytes: number }>>();
    const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
    const [preview, setPreview] = useState<Awaited<ReturnType<typeof scanCanvasRecycle>>>();
    const busy = useGenerationTaskStore((s) => s.tasks.some((task) => task.status === "running" || task.status === "queued"));
    const saved = useCanvasSaveStatus((s) => s.status === "saved" && !s.unavailable.length);
    const scan = async (action: "preview" | "move" | "restore" = "preview") => {
        setState("loading");
        try {
            await readCanvasVersions();
            if (action !== "preview") await scanCanvasRecycle(action, new Set(preview?.candidates));
            const [image, media] = await Promise.all([readImageStorageUsage(), readMediaStorageUsage()]);
            setReport({ image, ...media });
            setPreview(await scanCanvasRecycle("preview"));
            setState("idle");
        } catch { setState("failed"); }
    };
    return <details className="rounded-lg border p-3">
        <summary className="cursor-pointer text-sm font-medium">{t("canvas.mediaStorage.title")}</summary>
        <p className="my-2 text-xs opacity-70">{t("canvas.mediaStorage.note")}</p>
        <button type="button" className="rounded border px-2 py-1 text-sm" disabled={state === "loading"} onClick={() => void scan()}>{t("canvas.mediaStorage.scan")}</button>
        {state === "loading" ? <span className="ml-2 text-sm">{t("canvas.loading")}</span> : null}
        {state === "failed" ? <span role="alert" className="ml-2 text-sm">{t("canvas.mediaStorage.failed")}</span> : null}
        {preview && state === "idle" ? <div className="my-2 flex flex-wrap gap-3 text-sm">
            <button className="underline disabled:opacity-50" disabled={busy || !saved || !preview.candidates.length} onClick={() => void scan("move")}>{t("canvas.mediaStorage.move")} · {preview.candidates.length} · {formatBytes(preview.bytes)}</button>
            <button className="underline disabled:opacity-50" disabled={!preview.recycled} onClick={() => void scan("restore")}>{t("canvas.mediaStorage.restore")} · {preview.recycled} · {formatBytes(preview.recycledBytes)}</button>
        </div> : null}
        {report ? <dl className="mt-2 grid grid-cols-2 gap-2 text-sm">{Object.entries(report).map(([key, data]) => (
            <div key={key}><dt>{t(`canvas.mediaStorage.${key}`)}</dt><dd>{formatBytes(data.bytes)} · {data.files}</dd></div>
        ))}</dl> : null}
    </details>;
}
