import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Switch } from "antd";
import { useTranslation } from "react-i18next";

import { ImageSettingsTheme } from "@/components/image-settings-panel";
import i18n from "@/i18n";
import { analyzeWorkflowUpscale } from "@/lib/canvas/comfy-workflow-upscale";
import { videoSizePolicy } from "@/lib/canvas/comfy-workflow-bindings";
import { fixedDurationLabel } from "@/lib/canvas/comfy-workflow-mapping";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { boolConfig, isSeedanceVideoConfig } from "@/lib/seedance-video";
import type { ComfyWorkflowPreset } from "@/types/comfy-workflow";
import { modelOptionName, resolveModelRequestConfig, resolveModelWorkflowId, type AiConfig } from "@/stores/use-config-store";
import { WorkflowVideoPresets } from "@/components/workflow-video-presets";
import { videoPresetSize } from "@/lib/canvas/video-preset-size";

const miniMaxResolutionOptions = ["0.2", "0.3", "0.4", "0.5", "0.6", "0.7", "0.8", "0.9", "0.98", "1.0", "1.2", "1.5", "1.8", "2.0"] as const;
const megapixelPresets: readonly string[] = miniMaxResolutionOptions;
const ratioOptions = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"] as const;
const secondOptions = [5, 10, 15] as const;

export const videoResolutionOptions = miniMaxResolutionOptions.map((value) => ({ value, label: `${value} MP` }));
export const videoSizeOptions = ratioOptions.map((value) => ({ value, label: value }));
export const videoSecondOptions = secondOptions.map(String);

type VideoSettingsPanelProps = {
    preset: ComfyWorkflowPreset | null;
    config: AiConfig;
    onConfigChange: (key: "vquality" | "size" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function VideoSettingsPanel({ config, preset, onConfigChange, theme, showTitle = true, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: VideoSettingsPanelProps) {
    const { t } = useTranslation();
    const miniMaxH3 = isMiniMaxH3VideoConfig(config) || isComfyUiWorkflowVideoConfig(config);
    const seedance = !isComfyUiWorkflowVideoConfig(config) && isSeedanceVideoConfig(config);
    const seconds = config.videoSeconds || "5";
    const fixedDuration = useMemo(() => fixedDurationLabel(preset), [preset]);
    const size = normalizeVideoSizeValue(config.size);
    const megapixels = normalizeMiniMaxResolutionValue(config.vquality);
    const customResolution = megapixels === "custom";
    const presetResolution = miniMaxH3 && !customResolution;
    const customSizeMatch = (config.size || "").match(/^(\d+)x(\d+)$/i);
    const customMegapixels = customSizeMatch ? (Number(customSizeMatch[1]) * Number(customSizeMatch[2])) / 1_000_000 : 0.4;
    const previewMegapixels = !miniMaxH3 ? 0.9 : customResolution ? Math.max(0.05, customMegapixels) : Number(megapixels);
    // A selected megapixel preset always shows its own dimensions, even if the node still holds an old custom size.
    const dimensions = presetResolution ? dimensionsForMegapixels(size, Number(megapixels), previewMegapixels) : readSizeDimensions(size, previewMegapixels);
    // Second-pass upscale: read the current ComfyUI workflow and preview the final output resolution.
    const policy = preset && videoSizePolicy(preset.mapping, config.size);
    const upscale = useMemo(() => preset && analyzeWorkflowUpscale(preset.workflow, preset.mapping.outputNodeId), [preset]);
    const activeModel = config.model || config.videoModel || "";
    const workflowId = resolveModelWorkflowId(config, activeModel);
    const upscaledDimensions = upscale?.scaleBy
        ? { width: Math.max(16, Math.round((dimensions.width * upscale.scaleBy) / 16) * 16), height: Math.max(16, Math.round((dimensions.height * upscale.scaleBy) / 16) * 16) }
        : upscale?.targetMegapixels
          ? dimensionsForRatio(ratioValue(size), upscale.targetMegapixels)
          : upscale?.targetWidth && upscale.targetHeight
            ? { width: upscale.targetWidth, height: upscale.targetHeight }
            : null;
    const finalDimensions = upscale?.relayScale
        ? { width: (upscaledDimensions ?? dimensions).width * upscale.relayScale, height: (upscaledDimensions ?? dimensions).height * upscale.relayScale }
        : null;
    const generateAudio = boolConfig(config.videoGenerateAudio, true);
    const watermark = boolConfig(config.videoWatermark, false);
    // Keep the stored ratio in sync: a megapixel preset cannot keep a free "WxH" size.
    useEffect(() => {
        if (!presetResolution || policy?.ratio || policy?.resolution) return;
        if (/^\d+x\d+$/i.test(config.size || "")) onConfigChange("size", ratioValue(normalizeVideoSizeValue(config.size)));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [config.size, presetResolution, policy?.ratio, policy?.resolution]);
    const [resolutionDraft, setResolutionDraft] = useState("");
    useEffect(() => {
        setResolutionDraft(`${dimensions.width}x${dimensions.height}`);
    }, [dimensions.width, dimensions.height]);
    const commitResolutionDraft = () => {
        if (!customResolution || policy?.ratio || policy?.resolution) return;
        const match = resolutionDraft.match(/^\s*(\d+)\s*[x×*]\s*(\d+)\s*$/i);
        if (!match) {
            setResolutionDraft(`${dimensions.width}x${dimensions.height}`);
            return;
        }
        const width = Math.max(1, Math.floor(Number(match[1])));
        const height = Math.max(1, Math.floor(Number(match[2])));
        onConfigChange("size", `${width}x${height}`);
        if (miniMaxH3) onConfigChange("vquality", "custom");
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.video.title")}</div> : null}
                {(policy?.ratio || policy?.resolution) && (
                    <div className="text-xs" role="status">
                        比例：{policy.ratio ?? "画布控制"} · 分辨率：{policy.resolution ?? "画布控制"}
                        {(policy.ratio === "未映射" || policy.resolution === "未映射") && <div>请在工作流高级映射中补齐尺寸或确认固定值。</div>}
                    </div>
                )}
                {miniMaxH3 && !policy?.resolution ? (
                    <SettingGroup title={t("settingsPanels.video.megapixels")} color={theme.node.muted}>
                        <div className="flex items-center gap-2">
                            <select
                                className="h-9 min-w-0 flex-1 cursor-pointer rounded-xl border bg-transparent px-2 text-sm outline-none"
                                style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                                value={megapixels}
                                onChange={(event) => {
                                    const value = event.target.value;
                                    onConfigChange("vquality", value);
                                    if (value === "custom") onConfigChange("size", resolutionDraft);
                                    if (value !== "custom" && /^\d+x\d+$/i.test(size)) onConfigChange("size", ratioValue(size));
                                }}
                            >
                                {miniMaxResolutionOptions.map((value) => (
                                    <option key={value} value={value} style={{ background: "#1c1917", color: "#e7e5df" }}>
                                        {value} MP
                                    </option>
                                ))}
                                <option value="custom" disabled={Boolean(policy?.ratio)} style={{ background: "#1c1917", color: "#e7e5df" }}>
                                    {t("settingsPanels.video.customResolution")}
                                </option>
                            </select>
                            <input
                                className="h-9 w-28 shrink-0 rounded-xl border bg-transparent px-2 text-center text-sm outline-none read-only:opacity-60"
                                style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                                value={policy?.ratio || policy?.resolution ? "工作流决定" : resolutionDraft}
                                readOnly={Boolean(policy?.ratio || policy?.resolution) || !customResolution}
                                onChange={(event) => setResolutionDraft(event.target.value)}
                                onBlur={commitResolutionDraft}
                                onKeyDown={(event) => {
                                    if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                                }}
                                onMouseDown={(event) => event.stopPropagation()}
                            />
                        </div>
                        {!policy?.ratio && !policy?.resolution && (upscaledDimensions || finalDimensions) ? (
                            <div className="mt-1 text-xs leading-5" style={{ color: theme.node.muted }}>
                                <div>{t("canvas.videoFirstSize", dimensions)}</div>
                                {upscaledDimensions ? <div>{t("canvas.videoSecondSize", upscaledDimensions)}{upscale?.scaleBy ? ` · ×${upscale.scaleBy}` : ""}</div> : null}
                                {finalDimensions ? <div>{t("canvas.videoFinalSize", finalDimensions)} · ×{upscale?.relayScale}</div> : null}
                            </div>
                        ) : null}
                    </SettingGroup>
                ) : null}

                <SettingGroup title={t("settingsPanels.video.size")} color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {ratioOptions.map((value) => {
                            const optionDimensions = presetResolution ? dimensionsForMegapixels(value, Number(megapixels), previewMegapixels) : dimensionsForRatio(value, previewMegapixels);
                            return (
                                <button
                                    key={value}
                                    disabled={Boolean(policy?.ratio)}
                                    type="button"
                                    className="flex h-[72px] cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border bg-transparent px-1 text-sm transition hover:opacity-80"
                                    style={{ borderColor: !policy?.ratio && size === value ? theme.node.text : theme.node.stroke, color: theme.node.text }}
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={() => onConfigChange("size", miniMaxH3 && customResolution && !policy?.resolution ? `${optionDimensions.width}x${optionDimensions.height}` : value)}
                                >
                                    <SizePreview width={optionDimensions.width} height={optionDimensions.height} color={theme.node.text} />
                                    <span>{value}</span>
                                    {miniMaxH3 && !policy?.resolution && !policy?.ratio ? <span className="text-[9px] leading-none opacity-55">{optionDimensions.width}×{optionDimensions.height}</span> : null}
                                </button>
                            );
                        })}
                    </div>
                </SettingGroup>

                <SettingGroup title={t("settingsPanels.video.seconds")} color={theme.node.muted}>
                    {fixedDuration ? <div className="text-sm" role="status">工作流{fixedDuration} · 画布不覆盖秒数</div> : <div className="grid grid-cols-4 gap-2.5">
                        {secondOptions.map((value) => (
                            <OptionPill key={value} selected={seconds === String(value)} theme={theme} onClick={() => onConfigChange("videoSeconds", String(value))}>
                                {value}s
                            </OptionPill>
                        ))}
                        <NumberInput value={seconds} min={1} theme={theme} onChange={(value) => onConfigChange("videoSeconds", value)} />
                    </div>}
                </SettingGroup>

                {workflowId ? <WorkflowVideoPresets key={workflowId} workflowId={workflowId} config={config}
                    onConfigChange={(key, value) => {
                        if ((key === "videoSeconds" && fixedDuration) || (key === "size" && policy?.ratio) || (key === "vquality" && policy?.resolution)) return;
                        onConfigChange(key, value);
                    }} /> : null}

                {seedance ? (
                    <SettingGroup title={t("settingsPanels.video.output")} color={theme.node.muted}>
                        <div className="grid gap-2 rounded-xl border p-2.5" style={{ borderColor: theme.node.stroke }}>
                            <SwitchRow label={t("settingsPanels.video.generateAudio")} checked={generateAudio} theme={theme} onChange={(checked) => onConfigChange("videoGenerateAudio", String(checked))} />
                            <SwitchRow label={t("settingsPanels.video.watermark")} checked={watermark} theme={theme} onChange={(checked) => onConfigChange("videoWatermark", String(checked))} />
                        </div>
                    </SettingGroup>
                ) : null}
            </div>
        </ImageSettingsTheme>
    );
}

export function isMiniMaxH3VideoConfig(config: Pick<AiConfig, "model" | "videoModel">) {
    return /minimax[\s_-]*h3/i.test(modelOptionName(config.model || config.videoModel));
}

// Any ComfyUI workflow video model uses the first-pass megapixel resolution input (H3 and future workflows).
export function isComfyUiWorkflowVideoConfig(config: AiConfig) {
    const model = config.model || config.videoModel;
    return Boolean(resolveModelWorkflowId(config, model)) || resolveModelRequestConfig(config, model).serviceType === "comfyui";
}

export function videoResolutionLabel(value: string, config?: AiConfig) {
    if (config && (isMiniMaxH3VideoConfig(config) || isComfyUiWorkflowVideoConfig(config))) {
        const normalized = normalizeMiniMaxResolutionValue(value);
        return normalized === "custom" ? i18n.t("settingsPanels.video.customResolution") : `${normalized} MP`;
    }
    return `${normalizeVideoResolutionValue(value)}p`;
}

export function videoSizeLabel(value: string) {
    if (ratioOptions.includes(value as (typeof ratioOptions)[number])) return value;
    if (/^\d+x\d+$/i.test(value || "")) return value.toLowerCase();
    return "16:9";
}

export function videoSecondsLabel(value: string) {
    if (String(value).trim() === "-1") return i18n.t("settingsPanels.video.smart");
    return `${value || "5"}s`;
}

export function normalizeVideoSizeValue(value: string) {
    if (ratioOptions.includes(value as (typeof ratioOptions)[number])) return value;
    if (/^\d+x\d+$/i.test(value || "")) return value.toLowerCase();
    return "16:9";
}

export function normalizeVideoResolutionValue(value: string) {
    if (value === "480p" || value === "low") return "480";
    if (value === "720p" || value === "auto" || value === "high" || value === "medium" || value === "0.4" || value === "0.9") return "720";
    return value.replace(/p$/i, "") || "720";
}

export function normalizeMiniMaxResolutionValue(value: string) {
    if (value === "custom") return "custom";
    return megapixelPresets.includes(value) ? value : "0.4";
}

function OptionPill({ selected, disabled = false, theme, onClick, children }: { selected: boolean; disabled?: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" disabled={disabled} className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-35" style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}

function NumberInput({ value, min, max, theme, onChange }: { value: string; min: number; max?: number; theme: CanvasTheme; onChange: (value: string) => void }) {
    return <input type="number" min={min} max={max} className="h-9 min-w-0 rounded-full border bg-transparent px-2 text-center text-sm outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" style={{ borderColor: theme.node.stroke, color: theme.node.text, WebkitTextFillColor: theme.node.text }} value={value} onChange={(event) => onChange(event.target.value)} onMouseDown={(event) => event.stopPropagation()} />;
}

function SizePreview({ width, height, color }: { width: number; height: number; color: string }) {
    const longSide = Math.max(width, height);
    const previewWidth = Math.max(10, Math.round((width / longSide) * 26));
    const previewHeight = Math.max(10, Math.round((height / longSide) * 26));
    return <span className="rounded-[3px] border-2" style={{ width: previewWidth, height: previewHeight, borderColor: color }} />;
}

function SwitchRow({ label, checked, theme, onChange }: { label: string; checked: boolean; theme: CanvasTheme; onChange: (checked: boolean) => void }) {
    return (
        <div className="flex h-8 items-center justify-between gap-3">
            <span className="text-sm" style={{ color: theme.node.text }}>{label}</span>
            <span onMouseDown={(event) => event.stopPropagation()}><Switch size="small" checked={checked} onChange={onChange} /></span>
        </div>
    );
}

function readSizeDimensions(size: string, megapixels: number) {
    const match = size.match(/^(\d+)x(\d+)$/i);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
    return dimensionsForRatio(ratioValue(size), megapixels);
}

function ratioValue(value: string) {
    if (ratioOptions.includes(value as (typeof ratioOptions)[number])) return value as (typeof ratioOptions)[number];
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return "16:9" as const;
    const actual = Number(match[1]) / Number(match[2]);
    return ratioOptions.reduce((best, item) => Math.abs(readRatio(item) - actual) < Math.abs(readRatio(best) - actual) ? item : best, ratioOptions[0]);
}

function dimensionsForRatio(ratio: string, megapixels: number) {
    const value = readRatio(ratio);
    const pixels = Math.max(0.01, megapixels) * 1_000_000;
    const width = Math.ceil(Math.sqrt(pixels * value) / 32) * 32;
    const height = Math.ceil(Math.sqrt(pixels / value) / 32) * 32;
    return { width, height };
}

function dimensionsForMegapixels(size: string, megapixels: number, fallbackMegapixels: number) {
    const ratio = ratioValue(size);
    if (ratio === "16:9") {
        const exact = videoPresetSize(ratio, megapixels);
        if (exact) return exact;
    }
    return dimensionsForRatio(ratio, Number.isFinite(megapixels) && megapixels > 0 ? megapixels : fallbackMegapixels);
}

function readRatio(ratio: string) {
    const [width, height] = ratio.split(":").map(Number);
    return width > 0 && height > 0 ? width / height : 16 / 9;
}
