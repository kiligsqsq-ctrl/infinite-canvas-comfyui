import { saveAs } from "file-saver";
import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { decodeChannelModel, defaultConfig, encodeChannelModel, modelOptionsFromChannels, preserveWorkflowNames, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import type { ComfyWorkflowPreset } from "@/types/comfy-workflow";
import { getComfyWorkflowPreset, insertWorkflowPresets, prepareWorkflowPreset } from "./comfy-workflow-storage";

type AppConfigFile = {
    app: "infinite-canvas";
    version: 1 | 2;
    exportedAt: string;
    config: AiConfig;
    workflows?: ComfyWorkflowPreset[];
};

function invalid(): never {
    throw new Error(i18n.t("config.invalidFile"));
}

function checkedConfig(value: AiConfig): AiConfig {
    if (!Array.isArray(value?.channels) || !value.channels.length) invalid();
    const ids = new Set<string>();
    for (const channel of value.channels) {
        if (
            !channel ||
            typeof channel.id !== "string" ||
            !channel.id.trim() ||
            channel.id !== channel.id.trim() ||
            channel.id.includes("::") ||
            ids.has(channel.id) ||
            typeof channel.name !== "string" ||
            typeof channel.baseUrl !== "string" ||
            typeof channel.apiKey !== "string" ||
            !["openai", "gemini", "ark"].includes(channel.apiFormat) ||
            !["api", "comfyui", undefined].includes(channel.serviceType) ||
            !Array.isArray(channel.models)
        )
            invalid();
        ids.add(channel.id);
        const aliases = channel.legacyWorkflows;
        if (aliases !== undefined && (!Array.isArray(aliases) || aliases.some(pair =>
            !Array.isArray(pair) || pair.length !== 2 || pair.some(s => typeof s !== "string" || !s.trim())))) invalid();
        const names = new Set<string>();
        for (const model of channel.models) {
            if (
                !model ||
                typeof model.name !== "string" ||
                !model.name.trim() ||
                model.name !== model.name.trim() ||
                names.has(model.name) ||
                !["image", "video", "audio", "text"].includes(model.capability) ||
                (model.workflowId !== undefined && (typeof model.workflowId !== "string" || !model.workflowId.trim() || model.workflowId !== model.workflowId.trim()))
            )
                invalid();
            names.add(model.name);
        }
    }
    for (const key of Object.keys(defaultConfig) as (keyof AiConfig)[]) {
        if (typeof defaultConfig[key] === "string" && value[key] !== undefined && typeof value[key] !== "string") invalid();
    }
    return { ...defaultConfig, ...value, channelMode: "local", models: modelOptionsFromChannels(value.channels) };
}

export async function exportAppConfig() {
    const { config } = useConfigStore.getState();
    const ids = new Set(config.channels.flatMap((channel) => channel.models.map((model) => model.workflowId)));
    const workflows: ComfyWorkflowPreset[] = [];
    for (const id of ids) {
        if (!id) continue;
        const preset = await getComfyWorkflowPreset(id, true);
        if (!preset) throw new Error("配置引用的工作流不存在，请重新导入工作流后再备份。");
        workflows.push(preset);
    }
    const data: AppConfigFile = { app: "infinite-canvas", version: 2, exportedAt: new Date().toISOString(), config, workflows };
    saveAs(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), "infinite-canvas-config.json");
}

// Zustand publishes state before localStorage can report a failed write.
// Roll back the active selection so the UI cannot submit an unsaved channel.
export function saveAppConfig(config: AiConfig, restored?: Map<string, string>) {
    const previous = useConfigStore.getState().config;
    try {
        const channels = preserveWorkflowNames(previous.channels, config.channels);
        if (restored) for (const channel of channels) {
            if (channel.legacyWorkflows) channel.legacyWorkflows = channel.legacyWorkflows.map(([name, id]) => [name, restored.get(id) ?? id]);
        }
        useConfigStore.setState({ config: { ...config, channels } });
    } catch (error) {
        try {
            useConfigStore.setState({ config: previous });
        } catch {
            /* The in-memory state is restored even if storage is still full. */
        }
        throw error;
    }
}

export async function importAppConfig(file: File) {
    let data: AppConfigFile;
    try {
        data = JSON.parse(await file.text()) as AppConfigFile;
    } catch {
        invalid();
    }
    if (data?.app !== "infinite-canvas" || ![1, 2].includes(data.version)) invalid();
    const config = checkedConfig(data.config);
    const models = config.channels.flatMap((channel) => channel.models);
    const required = new Set(models.flatMap((model) => (model.workflowId ? [model.workflowId] : [])));
    const pending: ComfyWorkflowPreset[] = [];
    const restored = new Map<string, string>();
    if (data.version === 2) {
        if (!Array.isArray(data.workflows) || data.workflows.length !== required.size) invalid();
        for (const source of data.workflows) {
            if (
                !source ||
                !required.has(source.id) ||
                restored.has(source.id) ||
                typeof source.name !== "string" ||
                typeof source.updatedAt !== "string" ||
                !source.updatedAt ||
                !["image", "audio", "video"].includes(source.capability) ||
                models.some((m) => m.workflowId === source.id && m.capability !== source.capability)
            )
                invalid();
            const preset = { ...prepareWorkflowPreset(source), updatedAt: source.updatedAt };
            const old = await getComfyWorkflowPreset(source.id, true);
            // Do not overwrite another project that happens to use this identifier.
            if (old && JSON.stringify(old) !== JSON.stringify(preset)) preset.id = "workflow:" + nanoid();
            if (!old || old.id !== preset.id) pending.push(preset);
            restored.set(source.id, preset.id);
        }
        for (const model of models) if (model.workflowId) model.workflowId = restored.get(model.workflowId);
        for (const key of ["model", "imageModel", "videoModel", "audioModel", "textModel"] as const) {
            const option = decodeChannelModel(config[key] || "");
            if (option?.workflowId && restored.has(option.workflowId)) {
                config[key] = encodeChannelModel(option.channelId, option.model, restored.get(option.workflowId));
            }
        }
        config.models = modelOptionsFromChannels(config.channels);
    }
    await insertWorkflowPresets(pending);
    saveAppConfig(config, restored);
    return { legacyWorkflows: data.version === 1 && required.size > 0 };
}
