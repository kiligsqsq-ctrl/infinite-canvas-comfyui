import { useEffect, useRef, useState } from "react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";
import localforage from "localforage";
import type { AiConfig } from "@/stores/use-config-store";

type Parameters = Pick<AiConfig, "size" | "vquality" | "videoSeconds">;
type VideoPreset = Parameters & { name: string };
const presetStore = localforage.createInstance({ name: "infinite-canvas", storeName: "workflow_video_presets" });

export function WorkflowVideoPresets({ workflowId, config, onConfigChange }: {
    workflowId: string;
    config: Parameters;
    onConfigChange: (key: keyof Parameters, value: string) => void;
}) {
    const { t } = useTranslation();
    const [presets, setPresets] = useState<VideoPreset[] | null>(null);
    const [name, setName] = useState("");
    const [error, setError] = useState(false);
    const [saving, setSaving] = useState(false);
    const [selected, setSelected] = useState("");
    const fileInput = useRef<HTMLInputElement>(null);
    useEffect(() => {
        let mounted = true;
        void presetStore.getItem<VideoPreset[]>(workflowId).then((value) => {
            if (mounted) setPresets(value ?? []);
        }).catch(() => { if (mounted) setError(true); });
        return () => { mounted = false; };
    }, [workflowId]);
    const write = async (next: VideoPreset[]) => {
        setSaving(true);
        setError(false);
        try { await presetStore.setItem(workflowId, next); setPresets(next); }
        catch { setError(true); }
        finally { setSaving(false); }
    };
    const save = async () => {
        const label = name.trim();
        if (!label || !presets || saving) return;
        const next = [{ name: label, size: config.size, vquality: config.vquality, videoSeconds: config.videoSeconds }, ...presets.filter((preset) => preset.name !== label)];
        await write(next);
    };
    const importFile = async (file: File | undefined) => {
        if (!file || !presets || saving) return;
        try {
            if (file.size > 128000) throw new Error("PRESET_TOO_LARGE");
            const data = JSON.parse(await file.text()) as { version: number; presets: VideoPreset[] };
            if (data.version !== 1 || !Array.isArray(data.presets) || data.presets.length > 200) throw new Error("INVALID_PRESET");
            const merged = new Map(presets.map((preset) => [preset.name, preset]));
            for (const entry of data.presets) {
                if (!entry || typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 40 ||
                    typeof entry.size !== "string" || !/^(?:[1-9]\d{0,2}:[1-9]\d{0,2}|[1-9]\d{0,4}x[1-9]\d{0,4}|auto)$/.test(entry.size) ||
                    (entry.size.includes("x") && entry.size.split("x").some((part) => Number(part) > 16384)) ||
                    typeof entry.vquality !== "string" || !/^(?:0\.[23456789]|0\.98|1\.[0258]|2\.0|custom|auto|\d{3,4}p)$/.test(entry.vquality) ||
                    typeof entry.videoSeconds !== "string" || !/^\d{1,5}$/.test(entry.videoSeconds) || Number(entry.videoSeconds) < 1) throw new Error("INVALID_PRESET");
                if (!merged.has(entry.name.trim())) merged.set(entry.name.trim(), { name: entry.name.trim(), size: entry.size, vquality: entry.vquality, videoSeconds: entry.videoSeconds });
            }
            await write([...merged.values()]);
        } catch { setError(true); }
    };
    return <section className="space-y-2 text-sm">
        <label className="block">
            <span>{t("canvas.workflowVideoPresets")}</span>
            <select className="mt-1 w-full rounded-lg border bg-background p-1 text-foreground" value={selected} onChange={(event) => {
                setSelected(event.target.value);
                const preset = presets?.find((item) => item.name === event.target.value);
                if (!preset) return;
                onConfigChange("vquality", preset.vquality);
                onConfigChange("size", preset.size);
                onConfigChange("videoSeconds", preset.videoSeconds);
            }}>
                <option value="" disabled>{t("canvas.workflowVideoPresetChoose")}</option>
                {presets?.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
            </select>
        </label>
        <div className="flex gap-2">
            <input className="min-w-0 flex-1 rounded-lg border bg-background px-2 text-foreground" maxLength={40} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("canvas.workflowVideoPresetName")} />
            <button type="button" className="rounded-lg border px-2" disabled={!presets || !name.trim() || saving} onClick={() => void save()}>{t("canvas.workflowVideoPresetSave")}</button>
        </div>
        <div className="flex gap-3 text-xs">
            <button type="button" className="underline" disabled={saving || !presets} onClick={() => fileInput.current?.click()}>{t("canvas.import")}</button>
            <button type="button" className="underline" disabled={!presets?.length} onClick={() => saveAs(new Blob([JSON.stringify({ version: 1, presets }, null, 2)], { type: "application/json" }), "canvas-video-presets.json")}>{t("canvas.exportSelected")}</button>
            <button type="button" className="underline" disabled={!selected || saving} onClick={() => { if (presets) void write(presets.filter((preset) => preset.name !== selected)); setSelected(""); }}>{t("common.delete")}</button>
            <input type="file" accept=".json" className="hidden" ref={fileInput} onChange={(event) => { void importFile(event.target.files?.[0]); event.target.value = ""; }} />
        </div>
        {error ? <p role="alert">{t("canvas.workflowVideoPresetError")}</p> : null}
    </section>;
}
