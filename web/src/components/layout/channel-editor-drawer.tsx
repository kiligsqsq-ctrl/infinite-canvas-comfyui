import { Alert, App, Button, Drawer, Input, Segmented, Select, Space } from "antd";
import { FileUp, ListPlus, PlugZap, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { testChannelConnection } from "@/services/api/channel";
import { deleteComfyWorkflowPreset, insertWorkflowPresets } from "@/services/comfy-workflow-storage";
import type { ComfyWorkflowPreset } from "@/types/comfy-workflow";
import { useConfigStore } from "@/stores/use-config-store";
import { channelRequiresApiKey, defaultBaseUrlForApiFormat, guessCapability, isLocalModelChannel, normalizeChannelModels, type ApiCallFormat, type ChannelModel, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";
import { ComfyWorkflowMapperModal } from "./comfy-workflow-mapper-modal";
import { ModelSelectModal } from "./model-select-modal";

export function ChannelEditorDrawer({ open, channel, onSave, onClose }: { open: boolean; channel: ModelChannel | null; onSave: (channel: ModelChannel) => void; onClose: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [draft, setDraft] = useState<ModelChannel | null>(channel);
    const [selectOpen, setSelectOpen] = useState(false);
    const [workflowTarget, setWorkflowTarget] = useState<ChannelModel | null>(null);
    const [workflowIdsToDelete, setWorkflowIdsToDelete] = useState<Set<string>>(new Set());
    const [presets, setPresets] = useState(new Map<string, ComfyWorkflowPreset>());
    const [saving, setSaving] = useState(false);
    const [testingConnection, setTestingConnection] = useState(false);
    const apiFormatOptions: Array<{ label: string; value: ApiCallFormat }> = [
        { label: "OpenAI", value: "openai" },
        { label: "Gemini", value: "gemini" },
        { label: t("config.protocols.ark"), value: "ark" },
    ];
    const capabilityOptions: Array<{ label: string; value: ModelCapability }> = ["image", "video", "text", "audio"].map((value) => ({ label: t(`config.channelEditor.capabilities.${value}`), value: value as ModelCapability }));
    const comfyCapabilityOptions: Array<{ label: string; value: ModelCapability }> = ["image", "video", "audio"].map((value) => ({ label: t(`config.channelEditor.capabilities.${value}`), value: value as ModelCapability }));

    useEffect(() => {
        if (open && channel) {
            setDraft(channel);
            setWorkflowIdsToDelete(new Set());
            setPresets(new Map());
        }
    }, [open, channel]);

    if (!draft) return null;

    const localChannel = isLocalModelChannel(draft);
    const isComfyUi = draft.serviceType === "comfyui";
    const apiKeyRequired = channelRequiresApiKey(draft);

    const patch = (value: Partial<ModelChannel>) => setDraft((current) => (current ? { ...current, ...value } : current));
    const setModels = (models: ChannelModel[]) => patch({ models });

    const changeApiFormat = (apiFormat: ApiCallFormat) => {
        const baseUrl = !draft.baseUrl.trim() || draft.baseUrl.trim() === defaultBaseUrlForApiFormat(draft.apiFormat) ? defaultBaseUrlForApiFormat(apiFormat) : draft.baseUrl;
        patch({ apiFormat, baseUrl });
    };

    const applySelection = (names: string[]) => {
        const map = new Map(draft.models.map((model) => [model.name, model]));
        setModels(names.map((name) => map.get(name) || { name, capability: guessCapability(name) }));
    };

    const markWorkflowForDeletion = (workflowId?: string) => workflowId && setWorkflowIdsToDelete((current) => new Set(current).add(workflowId));
    const setCapability = (name: string, capability: ModelCapability) => {
        const model = draft.models.find((item) => item.name === name);
        if (!model || model.capability === capability) return;
        if (model.workflowId) {
            markWorkflowForDeletion(model.workflowId);
            message.warning(t("config.channelEditor.capabilityChangeHint"));
        }
        setModels(draft.models.map((item) => (item.name === name ? { ...item, capability, workflowId: undefined } : item)));
    };
    const setWorkflow = (name: string, workflowId?: string, capability?: ModelCapability) => {
        const currentId = draft.models.find((model) => model.name === name)?.workflowId;
        if (currentId && !workflowId) markWorkflowForDeletion(currentId);
        setModels(draft.models.map((model) => (model.name === name ? { ...model, workflowId, ...(capability ? { capability } : {}) } : model)));
    };
    const removeModel = (name: string) => {
        markWorkflowForDeletion(draft.models.find((model) => model.name === name)?.workflowId);
        setModels(draft.models.filter((model) => model.name !== name));
    };

    // ComfyUI workflows are added directly: pick a name and a media capability, then import the API workflow JSON.
    const addWorkflow = () => {
        const base = t("config.channelEditor.defaultWorkflowName");
        let index = 1;
        let name = `${base} ${index}`;
        while (draft.models.some((model) => model.name === name)) {
            index += 1;
            name = `${base} ${index}`;
        }
        setModels([...draft.models, { name, capability: "image" }]);
    };

    const updateWorkflowName = (index: number, name: string) => {
        setModels(draft.models.map((model, modelIndex) => (modelIndex === index ? { ...model, name } : model)));
    };

    const finalizeWorkflowName = (index: number) => {
        const model = draft.models[index];
        if (!model) return;
        const base = model.name.trim() || t("config.channelEditor.defaultWorkflowName");
        let name = base;
        let suffix = 2;
        while (draft.models.some((item, itemIndex) => itemIndex !== index && item.name === name)) {
            name = `${base} ${suffix}`;
            suffix += 1;
        }
        if (name !== model.name) updateWorkflowName(index, name);
    };

    const testConnection = async () => {
        if (!draft.baseUrl.trim() || (apiKeyRequired && !draft.apiKey.trim())) {
            message.error(t("config.modelSelect.missingConfig"));
            return;
        }
        setTestingConnection(true);
        try {
            const result = await testChannelConnection(draft);
            message.success(result.modelCount === undefined ? t("config.channelEditor.connectionAvailable") : t("config.channelEditor.connectionAvailableWithModels", { count: result.modelCount }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.channelEditor.connectionFailed"));
        } finally {
            setTestingConnection(false);
        }
    };

    const save = async () => {
        if (saving) return;
        const models = normalizeChannelModels(draft.models);
        if (models.length !== draft.models.length) return void message.error("模型名称不能为空或重复。");
        setSaving(true);
        try {
            const pending = [...presets.values()].filter(preset => models.some(model => model.workflowId === preset.id));
            await insertWorkflowPresets(pending);
            // A retry after localStorage failure must not insert the same IndexedDB keys twice.
            if (pending.length) setPresets(previous => {
                const next = new Map(previous);
                for (const preset of pending) next.delete(preset.id);
                return next;
            });
            onSave({ ...draft, name: draft.name.trim() || t("config.channels.unnamed"), models });
            const used = new Set(useConfigStore.getState().config.channels.flatMap(c => c.models.map(m => m.workflowId)));
            const removed = await Promise.allSettled([...workflowIdsToDelete].filter(id => !used.has(id)).map(deleteComfyWorkflowPreset));
            if (removed.some(result => result.status === "rejected")) message.warning("配置已保存，部分未使用的旧工作流仍保留在本地。");
            onClose();
        } catch (error) { message.error((error as Error).message); }
        finally { setSaving(false); }
    };

    return (
        <Drawer
            open={open}
            width={640}
            title={t("config.channelEditor.title")}
            onClose={saving ? undefined : onClose}
            styles={{ body: { paddingTop: 16 } }}
            extra={
                <Space>
                    <Button disabled={saving} onClick={onClose}>{t("common.cancel")}</Button>
                    <Button type="primary" loading={saving} onClick={() => void save()}>
                        {t("common.save")}
                    </Button>
                </Space>
            }
        >
            {localChannel ? (
                <Alert
                    className="mb-4"
                    type="info"
                    showIcon
                    message={t("config.channelEditor.localNoticeTitle")}
                    description={t(draft.serviceType === "comfyui" ? "config.channelEditor.comfyCorsDescription" : "config.channelEditor.localNoticeDescription")}
                />
            ) : null}
            <div className="grid gap-4 md:grid-cols-2">
                <label className={isComfyUi ? "block md:col-span-2" : "block"}>
                    <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.name")}</span>
                    <Input value={draft.name} onChange={(event) => patch({ name: event.target.value })} />
                </label>
                {isComfyUi ? null : (
                    <label className="block">
                        <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.protocol")}</span>
                        <Select className="w-full" value={draft.apiFormat} options={apiFormatOptions} onChange={changeApiFormat} />
                    </label>
                )}
                <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.baseUrl")}</span>
                    <Input value={draft.baseUrl} onChange={(event) => patch({ baseUrl: event.target.value })} placeholder="https://api.example.com" />
                </label>
                {isComfyUi ? null : (
                    <label className="block md:col-span-2">
                        <span className="mb-1 block text-sm font-medium">
                            API Key {!apiKeyRequired ? <span className="font-normal text-stone-500">{t("config.channelEditor.localKeyOptional")}</span> : null}
                        </span>
                        <Input.Password value={draft.apiKey} onChange={(event) => patch({ apiKey: event.target.value })} placeholder={apiKeyRequired ? "sk-..." : t("config.channelEditor.localKeyPlaceholder")} />
                    </label>
                )}
            </div>
            <div className="mt-3 flex justify-end">
                <Button icon={<PlugZap className="size-4" />} loading={testingConnection} onClick={() => void testConnection()}>
                    {t("config.channelEditor.testConnection")}
                </Button>
            </div>

            <div className="mt-6 mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                    <div className="text-sm font-semibold">{t(isComfyUi ? "config.channelEditor.workflows" : "config.channelEditor.models")}</div>
                    <div className="mt-0.5 text-xs text-stone-500">{t(isComfyUi ? "config.channelEditor.comfyModelDescription" : "config.channelEditor.modelDescription", { count: draft.models.length })}</div>
                </div>
                {isComfyUi ? (
                    <Button type="primary" icon={<ListPlus className="size-4" />} onClick={addWorkflow}>
                        {t("config.channelEditor.addWorkflow")}
                    </Button>
                ) : (
                    <Button type="primary" icon={<ListPlus className="size-4" />} onClick={() => setSelectOpen(true)}>
                        {t("config.channelEditor.selectModels")}
                    </Button>
                )}
            </div>

            <div className="space-y-2 rounded-lg border border-stone-200 p-2 dark:border-stone-800">
                {draft.models.length ? (
                    draft.models.map((model, index) => (
                        <div key={isComfyUi ? `workflow-${index}` : model.name} className="flex flex-wrap items-center gap-3 rounded-md px-2 py-1.5 hover:bg-stone-50 dark:hover:bg-stone-900/40">
                            {isComfyUi ? (
                                <Input
                                    className="min-w-0 flex-1"
                                    size="small"
                                    value={model.name}
                                    onChange={(event) => updateWorkflowName(index, event.target.value)}
                                    onBlur={() => finalizeWorkflowName(index)}
                                    onPressEnter={(event) => (event.target as HTMLInputElement).blur()}
                                />
                            ) : (
                                <span className="min-w-0 flex-1 truncate text-sm" title={model.name}>
                                    {model.name}
                                </span>
                            )}
                            <div className="flex shrink-0 items-center gap-2">
                                <Segmented size="small" value={model.capability} options={isComfyUi ? comfyCapabilityOptions : capabilityOptions} onChange={(value) => setCapability(model.name, value as ModelCapability)} />
                                {isComfyUi ? (
                                    <Button size="small" icon={<FileUp className="size-3.5" />} type={model.workflowId ? "primary" : "default"} ghost={Boolean(model.workflowId)} onClick={() => setWorkflowTarget(model)}>
                                        {t(model.workflowId ? "config.channelEditor.workflowReady" : "config.channelEditor.workflow")}
                                    </Button>
                                ) : null}
                                <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} onClick={() => removeModel(model.name)} />
                            </div>
                        </div>
                    ))
                ) : (
                    <div className="px-2 py-8 text-center text-sm text-stone-500">{t("config.channelEditor.empty")}</div>
                )}
            </div>

            <ModelSelectModal open={selectOpen} channel={draft} selectedNames={draft.models.map((model) => model.name)} onConfirm={applySelection} onClose={() => setSelectOpen(false)} />

            {workflowTarget && workflowTarget.capability !== "text" ? (
                <ComfyWorkflowMapperModal
                    open
                    capability={workflowTarget.capability}
                    modelName={workflowTarget.name}
                    workflowId={workflowTarget.workflowId}
                    draftPreset={presets.get(workflowTarget.workflowId || "")}
                    baseUrl={draft.baseUrl}
                    apiKey={draft.apiKey}
                    onSave={preset => {
                        setPresets(previous => new Map(previous).set(preset.id, preset));
                        setWorkflow(workflowTarget.name, preset.id, preset.capability);
                    }}
                    onClear={() => setWorkflow(workflowTarget.name, undefined)}
                    onClose={() => setWorkflowTarget(null)}
                />
            ) : null}
        </Drawer>
    );
}
