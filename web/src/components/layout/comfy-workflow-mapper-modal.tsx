import { Alert, App, Button, Collapse, Empty, Input, Modal, Select, Spin } from "antd";
import { Checkbox, InputNumber } from "antd";
import { FileUp, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { scalarDestinations, acceptsWorkflowField, diagnoseWorkflow, mediaInputs, guessMapping, guessWorkflowCapability, isMiniMaxH3Workflow } from "@/lib/canvas/comfy-workflow-mapping";
import { videoSizePolicy } from "@/lib/canvas/comfy-workflow-bindings";
import { checkComfyWorkflowCompatibility, type ComfyWorkflowCompatibility } from "@/services/api/comfy-workflow";
import { getComfyWorkflowPreset, parseComfyWorkflow, prepareWorkflowPreset } from "@/services/comfy-workflow-storage";
import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping, ComfyWorkflowPreset } from "@/types/comfy-workflow";

type WorkflowCapability = "image" | "video" | "audio";

const emptyMapping = (): ComfyWorkflowMapping => ({ imageSlots: [], videoSlots: [], audioSlots: [], outputNodeId: "" });

export function ComfyWorkflowMapperModal({
    open,
    capability,
    modelName,
    workflowId,
    draftPreset,
    baseUrl,
    apiKey,
    onSave,
    onClear,
    onClose,
}: {
    open: boolean;
    capability: WorkflowCapability;
    modelName: string;
    workflowId?: string;
    draftPreset?: ComfyWorkflowPreset;
    baseUrl: string;
    apiKey?: string;
    onSave: (preset: ComfyWorkflowPreset) => void;
    onClear: () => void;
    onClose: () => void;
}) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const inputRef = useRef<HTMLInputElement>(null);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [workflow, setWorkflow] = useState<ComfyWorkflow | null>(null);
    const [mapping, setMapping] = useState<ComfyWorkflowMapping>(emptyMapping);
    const [name, setName] = useState(modelName || t("config.workflowMapper.untitled"));
    const [sourceFileName, setSourceFileName] = useState("");
    const [checkingCompatibility, setCheckingCompatibility] = useState(false);
    const [compatibility, setCompatibility] = useState<ComfyWorkflowCompatibility | null>(null);
    const [compatibilityError, setCompatibilityError] = useState("");
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [detectedCapability, setDetectedCapability] = useState<WorkflowCapability>(capability);

    useEffect(() => {
        if (!open) return;
        let active = true;
        setName(modelName || t("config.workflowMapper.untitled"));
        setWorkflow(null);
        setMapping(emptyMapping());
        setSourceFileName("");
        setCompatibility(null);
        setCompatibilityError("");
        setDetectedCapability(capability);
        setAdvancedOpen(false);
        if (!workflowId) {
            setLoading(false);
            return () => void (active = false);
        }
        setLoading(true);
        void (draftPreset ? Promise.resolve(draftPreset) : getComfyWorkflowPreset(workflowId, true))
            .then((preset) => {
                if (!active || !preset) return;
                setName(preset.name);
                setWorkflow(preset.workflow);
                setMapping(preset.mapping);
                setSourceFileName(preset.sourceFileName || "");
                setDetectedCapability(preset.capability);
            })
            .catch(() => {
                if (active) message.error(t("config.workflowMapper.importFailed"));
            })
            .finally(() => active && setLoading(false));
        return () => void (active = false);
    }, [capability, message, modelName, open, t, workflowId, draftPreset]);

    const report = useMemo(() => workflow ? diagnoseWorkflow(workflow, mapping, detectedCapability) : null, [workflow, mapping, detectedCapability]);
    const activeGraph = report?.active ?? null;
    const bindingOptions = useMemo(() => {
        const all = buildBindingOptions(activeGraph);
        const destinations = scalarDestinations(activeGraph ?? {});
        return (field: Parameters<typeof acceptsWorkflowField>[0] | WorkflowCapability) => {
            if (!activeGraph) return [];
            if (field === "image" || field === "video" || field === "audio") {
                const exact = new Set(mediaInputs(activeGraph, field).map(({ loader }) => encodeBinding(loader)));
                return all.filter(option => exact.has(option.value));
            }
            return all.filter(option => {
                const { nodeId, inputName } = decodeBinding(option.value);
                return acceptsWorkflowField(field, inputName, activeGraph[nodeId].inputs[inputName], destinations.get(nodeId));
            });
        };
    }, [activeGraph]);
    const nodeOptions = useMemo(() => buildNodeOptions(workflow), [workflow]);
    const managedReferenceSlots = report?.managed;
    const chooseOutput = (outputNodeId: string) => {
        if (!workflow || outputNodeId === mapping.outputNodeId) return;
        const apply = () => {
            setMapping(guessMapping(workflow, detectedCapability, outputNodeId));
            setCompatibility(null);
            setCompatibilityError("");
        };
        if (!mapping.outputNodeId) return apply();
        modal.confirm({
            title: t("config.workflowMapper.switchOutput"),
            content: t("config.workflowMapper.switchHint"),
            okText: t("common.done"),
            cancelText: t("common.cancel"),
            onOk: apply,
        });
    };
    const describeBinding = (binding: ComfyInputBinding) => {
        const node = workflow?.[binding.nodeId];
        return `${binding.nodeId} · ${node?._meta?.title || node?.class_type || "Node"}${binding.inputName ? ` · ${binding.inputName}` : ""}`;
    };
    const mappedDetails: Array<[string, ComfyInputBinding | undefined]> = [
        [t("config.workflowMapper.prompt"), mapping.prompt],
        [t("config.workflowMapper.duration"), mapping.duration],
        [t("config.workflowMapper.ratio"), mapping.ratio],
        [t("config.workflowMapper.resolution"), mapping.resolution],
        [t("config.workflowMapper.width"), mapping.width],
        [t("config.workflowMapper.height"), mapping.height],
        [t("config.workflowMapper.seed"), mapping.seed],
        [t("config.workflowMapper.outputNode"), mapping.outputNodeId ? { nodeId: mapping.outputNodeId, inputName: "" } : undefined],
    ];
    const miniMaxH3 = Boolean(workflow && isMiniMaxH3Workflow(workflow));
    const mappedFields = [mapping.prompt && t("config.workflowMapper.prompt"), mapping.duration && t("config.workflowMapper.duration"), mapping.ratio && t("config.workflowMapper.ratio"), mapping.resolution && t("config.workflowMapper.resolution"), mapping.seed && t("config.workflowMapper.seed"), mapping.outputNodeId && t("config.workflowMapper.outputNode")].filter(Boolean) as string[];
    const videoCapability = detectedCapability === "video";
    const hasDirectSize = Boolean(mapping.width && mapping.height);
    const policy = videoCapability ? videoSizePolicy(mapping) : undefined;
    const missingRequiredFields = [
        videoCapability && !mapping.duration && !mapping.fixedDuration && t("config.workflowMapper.duration"),
        !mapping.prompt && t("config.workflowMapper.prompt"),
        !mapping.outputNodeId && t("config.workflowMapper.outputNode"),
        policy?.ratio === "未映射" && t("config.workflowMapper.ratio"),
        policy?.resolution === "未映射" && t("config.workflowMapper.resolution"),
    ].filter(Boolean) as string[];
    const missingFields = [...missingRequiredFields];
    if (detectedCapability === "image" && !mapping.resolution && !hasDirectSize) missingFields.push(t("config.workflowMapper.resolution"));
    // Extra analysis (negative prompt / sampler / model loaders) shown for reference only, not part of the mapping.
    const extraAnalysis = activeGraph
        ? Object.entries(activeGraph).flatMap(([nodeId, node]) => {
              const classType = node.class_type || "";
              const title = node._meta?.title || "";
              const inputs = node.inputs || {};
              const rows: Array<{ label: string; value: string }> = [];
              if (/cliptextencode/i.test(classType) && typeof inputs.text === "string") {
                  const isNegative = /negative|负面/.test(title.toLowerCase()) || /negative|bad|low quality|blurry/i.test(String(inputs.text).slice(0, 80));
                  rows.push({ label: `${isNegative ? "负面提示词" : "提示词"} · ${nodeId}`, value: String(inputs.text).slice(0, 80) });
              } else if (/ksampler|sampler/i.test(classType)) {
                  const parts = (["steps", "cfg", "sampler_name", "scheduler", "denoise"] as const).filter((key) => inputs[key] !== undefined).map((key) => `${key}=${inputs[key]}`);
                  if (parts.length) rows.push({ label: `采样参数 · ${nodeId}`, value: parts.join(", ") });
              } else if (/(checkpointloader|unetloader|loraloader|vaeloader)/i.test(classType)) {
                  const modelKey = Object.keys(inputs).find((key) => /(ckpt_name|unet_name|lora_name|vae_name)/.test(key));
                  if (modelKey) rows.push({ label: `模型 · ${nodeId}`, value: `${modelKey}=${inputs[modelKey]}` });
              }
              return rows;
          })
        : [];

    const importWorkflow = async (file: File) => {
        try {
            const parsed = parseComfyWorkflow(JSON.parse(await file.text()));
            setWorkflow(parsed);
            setSourceFileName(file.name);
            setName(modelName || file.name.replace(/\.json$/i, ""));
            const detected = guessWorkflowCapability(parsed);
            const guessed = guessMapping(parsed, detected);
            setMapping(guessed);
            setDetectedCapability(detected);
            setAdvancedOpen(Boolean(diagnoseWorkflow(parsed, guessed, detected).errors.length));
            setCompatibility(null);
            setCompatibilityError("");
            message.success(t("config.workflowMapper.imported", { count: Object.keys(parsed).length }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.workflowMapper.importFailed"));
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    const loadSampleWorkflow = () => {
        // Minimal standard text-to-image workflow (borrowed idea from T8's built-in sample) so users can test before importing their own.
        const sample = {
            "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "v1-5-pruned-emaonly.safetensors" } },
            "2": { class_type: "CLIPTextEncode", inputs: { text: "a cute penguin, minimalist cartoon style", clip: ["1", 1] }, _meta: { title: "Positive" } },
            "3": { class_type: "CLIPTextEncode", inputs: { text: "blurry, low quality", clip: ["1", 1] }, _meta: { title: "Negative" } },
            "4": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
            "5": { class_type: "KSampler", inputs: { seed: 42, steps: 20, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } },
            "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
            "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "canvas" }, _meta: { title: "Save Image" } },
        } as unknown as ComfyWorkflow;
        setWorkflow(sample);
        setSourceFileName("sample-text-to-image.json");
        setName(t("config.workflowMapper.sampleName"));
        setMapping(guessMapping(sample, "image"));
        setDetectedCapability(guessWorkflowCapability(sample));
        setAdvancedOpen(false);
        setCompatibility(null);
        setCompatibilityError("");
        message.success(t("config.workflowMapper.sampleLoaded"));
    };

    const checkCompatibility = async () => {
        if (!workflow) return;
        setCheckingCompatibility(true);
        setCompatibility(null);
        setCompatibilityError("");
        try {
            setCompatibility(await checkComfyWorkflowCompatibility(baseUrl, apiKey, activeGraph ?? workflow));
        } catch (error) {
            setCompatibilityError(error instanceof Error ? error.message : t("config.workflowMapper.compatibilityFailed"));
        } finally {
            setCheckingCompatibility(false);
        }
    };

    const performSave = async () => {
        if (!workflow) return;
        const normalizedMapping = {
            ...mapping,
            imageSlots: mapping.imageSlots.filter((binding) => binding.nodeId && binding.inputName),
            videoSlots: mapping.videoSlots.filter((binding) => binding.nodeId && binding.inputName),
            audioSlots: mapping.audioSlots.filter((binding) => binding.nodeId && binding.inputName),
        };
        setSaving(true);
        try {
            const capabilityToSave = detectedCapability;
            const preset = prepareWorkflowPreset({ name: name.trim() || modelName || t("config.workflowMapper.untitled"), capability: capabilityToSave, workflow, mapping: normalizedMapping, sourceFileName: sourceFileName || undefined });
            onSave(preset);
            message.success("已暂存映射，请保存渠道后生效。");
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.workflowMapper.saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const save = async () => {
        if (!workflow) return message.error(t("config.workflowMapper.importFirst"));
        if (report?.errors.length) {
            setAdvancedOpen(true);
            return message.error(report.errors[0]);
        }
        if (report?.level === "review") {
            setAdvancedOpen(true);
            return message.warning("请先核对并确认参考顺序或采样设置。");
        }
        if (missingRequiredFields.length) {
            setAdvancedOpen(true);
            return message.error(t("config.workflowMapper.missingRequired", { fields: missingRequiredFields.join(t("config.workflowMapper.separator")) }));
        }
        // Never silently rewrite the model capability: ask first when detection disagrees with the current type.
        if (detectedCapability !== capability) {
            modal.confirm({
                title: t("config.workflowMapper.capabilityChangeTitle"),
                content: t("config.workflowMapper.capabilityChangeContent", {
                    from: t(`config.channelEditor.capabilities.${capability}`),
                    to: t(`config.channelEditor.capabilities.${detectedCapability}`),
                }),
                okText: t("common.save"),
                cancelText: t("common.cancel"),
                onOk: () => void performSave(),
            });
            return;
        }
        await performSave();
    };

    const clear = () => {
        onClear();
        onClose();
    };

    return (
        <Modal
            open={open}
            width={920}
            centered
            title={t("config.workflowMapper.title", { model: modelName })}
            onCancel={onClose}
            footer={
                <div className="flex items-center justify-between gap-3">
                    <Button
                        danger
                        disabled={!workflowId}
                        onClick={clear}
                    >
                        {t("config.workflowMapper.clear")}
                    </Button>
                    <div className="flex gap-2">
                        <Button onClick={onClose}>{t("common.cancel")}</Button>
                        <Button type="primary" disabled={loading || !workflow || Boolean(report?.errors.length)} loading={saving} onClick={() => void save()}>
                            {t("common.save")}
                        </Button>
                    </div>
                </div>
            }
        >
            <Spin spinning={loading}>
                <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1">
                    <Alert type="info" showIcon message={t("config.workflowMapper.noticeTitle")} description={t("config.workflowMapper.noticeDescription")} />
                    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                        <Button icon={<FileUp className="size-4" />} onClick={() => inputRef.current?.click()}>
                            {workflow ? t("config.workflowMapper.replaceFile") : t("config.workflowMapper.importFile")}
                        </Button>
                        <Button onClick={loadSampleWorkflow}>{t("config.workflowMapper.sample")}</Button>
                        <Button icon={<ShieldCheck className="size-4" />} disabled={!workflow} loading={checkingCompatibility} onClick={() => void checkCompatibility()}>
                            {t("config.workflowMapper.checkCompatibility")}
                        </Button>
                        <input ref={inputRef} type="file" accept="application/json,.json" className="hidden" onChange={(event) => event.target.files?.[0] && void importWorkflow(event.target.files[0])} />
                        <div className="min-w-0 flex-1 text-xs text-stone-500">
                            {workflow ? t("config.workflowMapper.fileSummary", { file: sourceFileName || t("config.workflowMapper.importedFile"), count: Object.keys(workflow).length }) : t("config.workflowMapper.fileHint")}
                        </div>
                    </div>

                    {workflow ? (
                        <Alert
                            showIcon
                            type={report?.errors.length ? "error" : missingFields.length || report?.corrected || report?.level === "review" ? "warning" : "success"}
                            message={report?.errors.length ? "映射冲突 · 禁止提交" : report?.level === "review" || missingFields.length ? "需要人工确认" : report?.reviewKey ? "已人工确认映射" : miniMaxH3 ? "MiniMax H3 · 映射校验通过" : "映射校验通过"}
                            description={
                                <div className="space-y-1">
                                    <div>{t("config.workflowMapper.detectedCapability", { capability: t(`config.channelEditor.capabilities.${detectedCapability}`) })}</div>
                                    <div>{t("config.workflowMapper.mappedSummary", { fields: mappedFields.join(t("config.workflowMapper.separator")) || t("config.workflowMapper.none") })}</div>
                                    <div>{t("config.workflowMapper.slotSummary", { images: mapping.imageSlots.length, videos: mapping.videoSlots.length, audios: mapping.audioSlots.length })}</div>
                                    <div className="opacity-75">{t("config.workflowMapper.autoHint")}</div>
                                    <div className="space-y-0.5 pt-1 text-xs">
                                        {mappedDetails
                                            .filter((pairs): pairs is [string, ComfyInputBinding] => Boolean(pairs[1]))
                                            .map(([label, binding]) => (
                                                <div key={label} className="truncate">
                                                    {label} ← {describeBinding(binding)}
                                                </div>
                                            ))}
                                    </div>
                                    {report ? (
                                        <div className="space-y-1 pt-1 text-xs">
                                            <div>{t("config.workflowMapper.activeBranch", { count: Object.keys(report.active).length, ignored: report.ignored })}</div>
                                            {report.reasons.map(reason => <div key={reason}>{reason}</div>)}
                                            {report.reviewKey && !report.errors.length && (
                                                <Checkbox checked={mapping.reviewKey === report.reviewKey} onChange={event => {
                                                    const checked = event.target.checked;
                                                    setMapping(current => ({ ...current, reviewKey: checked ? report.reviewKey : undefined }));
                                                }}>我已核对上述连线和参数，按此设置使用</Checkbox>
                                            )}
                                            {report.corrected ? <div>{t("config.workflowMapper.audioCorrected")}</div> : null}
                                            {report.errors.map(error => <div className="break-words font-semibold" key={error}>{error}</div>)}
                                            {report.errors.length ? <button type="button" className="underline underline-offset-2" onClick={() => setAdvancedOpen(true)}>{t("config.workflowMapper.reviewMapping")}</button> : null}
                                        </div>
                                    ) : null}
                                    {extraAnalysis.length ? (
                                        <div className="space-y-0.5 pt-1 text-xs" style={{ opacity: 0.8 }}>
                                            {extraAnalysis.slice(0, 8).map((row) => (
                                                <div key={row.label} className="truncate">
                                                    <span className="font-medium">{row.label}</span>：{row.value}
                                                </div>
                                            ))}
                                        </div>
                                    ) : null}
                                    {missingFields.length ? <div>{t("config.workflowMapper.missingSummary", { fields: missingFields.join(t("config.workflowMapper.separator")) })}</div> : null}
                                </div>
                            }
                        />
                    ) : null}

                    {compatibility ? (
                        <Alert
                            showIcon
                            type={compatibility.missingNodeTypes.length ? "warning" : "success"}
                            message={t(compatibility.missingNodeTypes.length ? "config.workflowMapper.nodesMissing" : "config.workflowMapper.nodesReady", {
                                count: compatibility.missingNodeTypes.length || compatibility.requiredNodeTypes.length,
                            })}
                            description={
                                <div className="space-y-1">
                                    {compatibility.missingNodeTypes.length ? <div className="break-all">{compatibility.missingNodeTypes.join(t("config.workflowMapper.separator"))}</div> : null}
                                    <div>{t("config.workflowMapper.modelFilesNotChecked")}</div>
                                </div>
                            }
                        />
                    ) : compatibilityError ? (
                        <Alert showIcon type="warning" message={t("config.workflowMapper.compatibilityFailed")} description={`${compatibilityError} ${t("config.workflowMapper.compatibilityConnectionHint")}`} />
                    ) : null}

                    {!workflow ? (
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("config.workflowMapper.empty")} />
                    ) : (
                        <div className="space-y-4">
                            <label className="block">
                                <span className="mb-1 block text-sm font-medium">{t("config.workflowMapper.name")}</span>
                                <Input value={name} onChange={(event) => setName(event.target.value)} />
                            </label>
                            <Collapse
                                size="small"
                                activeKey={advancedOpen ? ["advanced"] : []}
                                onChange={(keys) => setAdvancedOpen(Array.isArray(keys) ? keys.includes("advanced") : keys === "advanced")}
                                items={[
                                    {
                                        key: "advanced",
                                        label: t("config.workflowMapper.advancedOptions"),
                                        children: (
                                            <div className="space-y-4">
                                                <div className="grid gap-4 md:grid-cols-2">
                                                    <BindingField label={t("config.workflowMapper.prompt")} value={mapping.prompt} options={bindingOptions("prompt")} required onChange={(prompt) => setMapping((current) => ({ ...current, prompt }))} />
                                                    <BindingField label={t("config.workflowMapper.duration")} value={mapping.duration} options={bindingOptions("duration")} onChange={(duration) => setMapping((current) => ({ ...current, duration, fixedDuration: false }))} />
                                                    {videoCapability && !mapping.duration && <Checkbox checked={Boolean(mapping.fixedDuration)} onChange={event => setMapping(current => ({ ...current, fixedDuration: event.target.checked }))}>使用工作流固定时长（不应用画布秒数）</Checkbox>}
                                                    {videoCapability && <BindingField label="帧率（仅秒数转帧数时读取）" value={mapping.fps} options={bindingOptions("fps")} onChange={(fps) => setMapping(current => ({ ...current, fps }))} />}
                                                    <BindingField label={t("config.workflowMapper.ratio")} value={mapping.ratio} options={bindingOptions("ratio")} onChange={(ratio) => setMapping((current) => ({ ...current, ratio, fixedRatio: false }))} />
                                                    {policy?.ratio && <Checkbox checked={Boolean(mapping.fixedRatio)} onChange={event => setMapping(current => ({ ...current, fixedRatio: event.target.checked }))}>使用工作流固定比例（不应用画布比例）</Checkbox>}
                                                    <BindingField label={t("config.workflowMapper.resolution")} value={mapping.resolution} options={bindingOptions("resolution")} onChange={(resolution) => setMapping((current) => ({ ...current, resolution, fixedResolution: false }))} />
                                                    {policy?.resolution && <Checkbox checked={Boolean(mapping.fixedResolution)} onChange={event => setMapping(current => ({ ...current, fixedResolution: event.target.checked }))}>使用工作流固定分辨率（不应用画布 MP）</Checkbox>}
                                                    <BindingField label={t("config.workflowMapper.width")} value={mapping.width} options={bindingOptions("width")} onChange={(width) => setMapping((current) => ({ ...current, width }))} />
                                                    <BindingField label={t("config.workflowMapper.height")} value={mapping.height} options={bindingOptions("height")} onChange={(height) => setMapping((current) => ({ ...current, height }))} />
                                                    <BindingField label={t("config.workflowMapper.seed")} value={mapping.seed} options={bindingOptions("seed")} onChange={(seed) => setMapping((current) => ({ ...current, seed }))} />
                                                </div>
                                            {videoCapability && <label className="block text-sm">
                                                <span className="mr-3">参考素材总数上限</span>
                                                <InputNumber min={1} precision={0} placeholder="不限" value={mapping.maxTotalReferences ?? null}
                                                    onChange={value => setMapping(current => ({ ...current, maxTotalReferences: value ?? undefined }))} />
                                                <span className="ml-3 text-xs opacity-70">图片 + 视频 + 独立音频。留空时不额外限制，视频音轨不重复计算。</span>
                                            </label>}
                                            {managedReferenceSlots ? (
                                                    <p>{t("config.workflowMapper.h3ManagedReferenceSlots")}</p>
                                                ) : (
                                                    <div className="grid gap-4 md:grid-cols-3">
                                                        <SlotEditor title={t("config.workflowMapper.imageSlots")} values={mapping.imageSlots} options={bindingOptions("image")} onChange={(imageSlots) => setMapping((current) => ({ ...current, imageSlots }))} />
                                                        <SlotEditor title={t("config.workflowMapper.videoSlots")} values={mapping.videoSlots} options={bindingOptions("video")} onChange={(videoSlots) => setMapping((current) => ({ ...current, videoSlots }))} />
                                                        <SlotEditor title={t("config.workflowMapper.audioSlots")} values={mapping.audioSlots} options={bindingOptions("audio")} onChange={(audioSlots) => setMapping((current) => ({ ...current, audioSlots }))} />
                                                    </div>
                                                )}
                                                <label className="block">
                                                    <span className="mb-1 block text-sm font-medium">{t("config.workflowMapper.outputNode")} *</span>
                                                    <Select className="w-full" showSearch optionFilterProp="label" value={mapping.outputNodeId || undefined} options={nodeOptions} placeholder={t("config.workflowMapper.selectNode")} onChange={chooseOutput} />
                                                </label>
                                                <div className="flex flex-wrap gap-2">
                                                    <Button size="small" onClick={() => { if (workflow) setMapping(guessMapping(workflow, detectedCapability, mapping.outputNodeId)); }}>
                                                        重置为自动映射
                                                    </Button>
                                                    {!managedReferenceSlots && (
                                                        <Button size="small" onClick={() => setMapping((current) => ({ ...current, imageSlots: [], videoSlots: [], audioSlots: [] }))}>
                                                            清除参考槽位
                                                        </Button>
                                                    )}
                                                </div>
                                            </div>
                                        ),
                                    },
                                ]}
                            />
                        </div>
                    )}
                </div>
            </Spin>
        </Modal>
    );
}

function BindingField({ label, value, options, required = false, onChange }: { label: string; value?: ComfyInputBinding; options: Array<{ label: string; value: string }>; required?: boolean; onChange: (binding?: ComfyInputBinding) => void }) {
    return (
        <label className="block">
            <span className="mb-1 block text-sm font-medium">
                {label} {required ? "*" : ""}
            </span>
            <Select className="w-full" allowClear showSearch optionFilterProp="label" value={value ? encodeBinding(value) : undefined} options={options} onChange={(next) => onChange(next ? decodeBinding(next) : undefined)} />
        </label>
    );
}

function SlotEditor({ title, values, options, onChange }: { title: string; values: ComfyInputBinding[]; options: Array<{ label: string; value: string }>; onChange: (values: ComfyInputBinding[]) => void }) {
    const { t } = useTranslation();
    return (
        <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
            <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{title}</span>
                <Button type="text" size="small" icon={<Plus className="size-3.5" />} onClick={() => onChange([...values, { nodeId: "", inputName: "" }])}>
                    {t("common.add")}
                </Button>
            </div>
            <div className="space-y-2">
                {values.map((binding, index) => (
                    <div key={`${index}-${binding.nodeId}-${binding.inputName}`} className="flex items-center gap-1">
                        <span className="w-5 shrink-0 text-xs text-stone-400">{index + 1}</span>
                        <Select
                            className="min-w-0 flex-1"
                            size="small"
                            showSearch
                            optionFilterProp="label"
                            value={binding.nodeId ? encodeBinding(binding) : undefined}
                            options={options}
                            onChange={(next) => onChange(values.map((item, itemIndex) => (itemIndex === index ? decodeBinding(next) : item)))}
                        />
                        <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))} />
                    </div>
                ))}
                {!values.length ? <div className="py-2 text-center text-xs text-stone-400">{t("config.workflowMapper.noSlots")}</div> : null}
            </div>
        </div>
    );
}

function buildBindingOptions(workflow: ComfyWorkflow | null) {
    if (!workflow) return [];
    return Object.entries(workflow).flatMap(([nodeId, node]) =>
        Object.keys(node.inputs).filter(key => ["string", "number"].includes(typeof node.inputs[key]) && !/api[_-]?key|password|secret|access[_-]?token/i.test(key)).map((inputName) => ({ value: encodeBinding({ nodeId, inputName }), label: `${nodeId} · ${node._meta?.title || node.class_type || "Node"} · ${inputName}` })),
    );
}

function buildNodeOptions(workflow: ComfyWorkflow | null) {
    if (!workflow) return [];
    return Object.entries(workflow).map(([nodeId, node]) => ({ value: nodeId, label: `${nodeId} · ${node._meta?.title || node.class_type || "Node"}` }));
}

function encodeBinding(binding: ComfyInputBinding) {
    return `${binding.nodeId}\u0000${binding.inputName}`;
}

function decodeBinding(value: string): ComfyInputBinding {
    const [nodeId, inputName] = value.split("\u0000");
    return { nodeId, inputName };
}
