import { buildNodeGenerationContext, buildNodeGenerationInputs, type NodeGenerationContext, type NodeGenerationInput } from "@/lib/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import i18n from "@/i18n";
import { buildImageReferencePromptText, imageReferenceLabel } from "@/lib/image-reference-prompt";
import { isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import type { WorkflowReferenceRoute } from "@/lib/canvas/comfy-reference-plan";
import { compileWorkflowPlan } from "@/lib/canvas/comfy-execution-plan";
import { validatePictureReferences, validateWorkflowMapping } from "@/lib/canvas/comfy-workflow-mapping";
import { writesVideoInPlace } from "@/lib/canvas/video-node-result";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import { buildGenerationConfig, getGenerationCount } from "@/lib/canvas/canvas-generation-helpers";
import { videoInputWarnings, videoRequestSettings } from "@/services/api/video";
import { comfyImageSettings } from "@/services/api/image";
import { modelOptionLabel, resolveModelChannel, resolveModelWorkflowId, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type CanvasGenerationPreviewReference = {
    nodeId: string;
    type: "image" | "video" | "audio" | "text";
    label: string;
    title: string;
    previewUrl?: string;
    text?: string;
    route?: WorkflowReferenceRoute;
};

export type CanvasGenerationPreviewData = {
    nodeId: string;
    mode: CanvasNodeGenerationMode;
    model: string;
    channelName: string;
    prompt: string;
    references: CanvasGenerationPreviewReference[];
    parameters: Array<{ label: string; value: string }>;
    outputDescription: string;
    workflow?: { name: string; outputNodeId: string; imageLimit: number; videoLimit: number; audioLimit: number };
    warnings: string[];
    confirmedReferences?: NodeGenerationContext;
    workflowRevision?: string;
};

export function canvasWorkflowRevision(config: AiConfig, updatedAt: string | undefined, source?: CanvasNodeData) {
    const image = source?.type === CanvasNodeType.Image ? source.metadata : undefined;
    const channel = resolveModelChannel(config, config.model);
    return JSON.stringify([resolveModelWorkflowId(config, config.model), updatedAt, config.model, config.size, config.videoSeconds, config.vquality,
        config.systemPrompt, channel.id, channel.serviceType, channel.baseUrl, channel.apiFormat,
        config.videoGenerateAudio, config.videoWatermark, config.audioFormat, config.audioSpeed,
        config.audioVoice, config.audioInstructions, config.background, config.quality, config.count, image?.storageKey ?? image?.content]);
}

export async function buildCanvasGenerationPreview({
    nodeId,
    mode,
    prompt,
    nodes,
    connections,
    config,
}: {
    nodeId: string;
    mode: CanvasNodeGenerationMode;
    prompt: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    config: AiConfig;
}): Promise<CanvasGenerationPreviewData> {
    const sourceNode = nodes.find((node) => node.id === nodeId);
    const generationConfig = buildGenerationConfig(config, sourceNode, mode);
    const workflowId = mode === "text" ? "" : resolveModelWorkflowId(generationConfig, generationConfig.model);
    const preset = workflowId ? await getComfyWorkflowPreset(workflowId) : null;
    const includeAllConnected = mode === "video" && Boolean(preset && isH3PromptEnhancedWorkflow(preset.workflow));
    const allInputs = buildNodeGenerationInputs(nodeId, nodes, connections);
    const context = buildNodeGenerationContext(nodeId, nodes, connections, prompt, includeAllConnected, allInputs);
    const inputs = includeAllConnected ? allInputs : selectedInputs(sourceNode, prompt, allInputs);
    const ownImage: NodeGenerationInput[] =
        mode === "image" && sourceNode?.type === CanvasNodeType.Image && sourceNode.metadata?.content
            ? [
                  {
                      nodeId: sourceNode.id,
                      type: "image",
                      title: sourceNode.title,
                      image: {
                          id: sourceNode.id,
                          name: sourceNode.title || `image-${sourceNode.id}.png`,
                          type: sourceNode.metadata.mimeType || "image/png",
                          dataUrl: sourceNode.metadata.content,
                          storageKey: sourceNode.metadata.storageKey,
                      },
                  },
              ]
            : [];
    const combined = ownImage.length ? [...ownImage, ...inputs.filter((input) => input.type === "text")] : inputs;
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    const references: CanvasGenerationPreviewReference[] = combined.map((input) => {
        const index = counts[input.type]++;
        return {
            nodeId: input.nodeId,
            type: input.type,
            label: mode === "video" && preset && input.type === "image" && /<Picture\s+\d+>/i.test(context.prompt)
                ? `<Picture ${index + 1}> · ${previewLabel(input.type, index)}` : previewLabel(input.type, index),
            title: input.title,
            previewUrl: "image" in input ? input.image?.dataUrl : "video" in input ? input.video?.url : "audio" in input ? input.audio?.url : undefined,
            text: "text" in input ? input.text : undefined,
        };
    });
    const referenceImages = combined.map((input) => input.image).filter((image): image is NonNullable<NodeGenerationInput["image"]> => Boolean(image));
    let finalPrompt = mode === "image" ? buildImageReferencePromptText(context.prompt, referenceImages) : context.prompt;
    let imageSize: string | undefined;
    const channel = resolveModelChannel(config, generationConfig.model);
    const workflow = preset
        ? {
              name: preset.name,
              outputNodeId: preset.mapping.outputNodeId,
              imageLimit: preset.mapping.imageSlots.length,
              videoLimit: preset.mapping.videoSlots.length,
              audioLimit: preset.mapping.audioSlots.length,
          }
        : undefined;
    const warnings = mode === "video" ? videoInputWarnings(generationConfig, counts) : [];

    if (workflowId && !preset) warnings.push(i18n.t("canvas.generationPreview.workflowMissing"));
    if (!finalPrompt.trim() && (mode === "text" || mode === "audio")) warnings.push(i18n.t("canvas.generationPreview.promptMissing"));
    if (preset) {
        try {
            if (preset.capability !== mode) throw new Error(i18n.t("canvas.generationPreview.wrongCapability"));
            validateWorkflowMapping(preset.workflow, preset.mapping, preset.capability);
            if (mode === "video") validatePictureReferences(finalPrompt, counts.image);
            if ((mode !== "video" && (counts.video || counts.audio)) || (mode === "audio" && counts.image)) {
                throw new Error(i18n.t("canvas.generationPreview.unsupportedMedia"));
            }
            const imageSettings = mode === "image" ? comfyImageSettings(generationConfig, finalPrompt) : undefined;
            if (imageSettings) {
                finalPrompt = imageSettings.prompt;
                imageSize = imageSettings.params.size;
            }
            const params = mode === "video"
                ? { ratio: generationConfig.size, seconds: Number(generationConfig.videoSeconds), resolution: videoRequestSettings(generationConfig).resolution }
                : imageSettings?.params ?? {};
            const { routes } = compileWorkflowPlan(preset, counts, finalPrompt, params);
            const indexes = { image: 0, video: 0, audio: 0 };
            for (const item of references) {
                if (item.type === "text") continue;
                const index = indexes[item.type]++;
                item.route = routes.find(route => route.kind === item.type && route.index === index);
            }
        } catch (error) {
            warnings.push(error instanceof Error ? error.message : i18n.t("canvas.generationPreview.failed"));
        }
    }
    const output = preset?.workflow[preset.mapping.outputNodeId];
    const hasAudio = output?.class_type === "VHS_VideoCombine" ? Array.isArray(output.inputs.audio) : undefined;
    const parameters = previewParameters(mode, generationConfig, hasAudio);
    if (imageSize) parameters[1].value = imageSize;
    if (mode === "video" && preset?.mapping.fixedDuration && !preset.mapping.duration) parameters[0].value = "使用工作流固定时长";
    return {
        nodeId,
        mode,
        model: modelOptionLabel(config, generationConfig.model),
        channelName: channel.name,
        prompt: finalPrompt,
        references,
        parameters,
        outputDescription: outputDescription(sourceNode, mode),
        workflow,
        warnings,
        confirmedReferences: mode === "text" ? undefined : context,
        workflowRevision: mode === "text" ? undefined : canvasWorkflowRevision(generationConfig, preset?.updatedAt, sourceNode),
    };
}

function selectedInputs(sourceNode: CanvasNodeData | undefined, prompt: string, inputs: NodeGenerationInput[]) {
    if (sourceNode?.type !== CanvasNodeType.Config || !sourceNode.metadata?.composerContent?.trim()) return inputs;
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selected: NodeGenerationInput[] = [];
    const seen = new Set<string>();
    for (const match of prompt.matchAll(/@\[node:([^\]]+)\]/g)) {
        const input = inputByNodeId.get(match[1]);
        if (input && !seen.has(input.nodeId)) {
            selected.push(input);
            seen.add(input.nodeId);
        }
    }
    return selected;
}

function previewLabel(type: CanvasGenerationPreviewReference["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return seedanceReferenceLabel("video", index);
    if (type === "audio") return seedanceReferenceLabel("audio", index);
    return i18n.t("canvas.generationPreview.textReference", { index: index + 1 });
}

function previewParameters(mode: CanvasNodeGenerationMode, config: AiConfig, hasAudio?: boolean) {
    const p = (key: string) => i18n.t(`canvas.generationPreview.parameter.${key}`);
    if (mode === "image") return [{ label: p("count"), value: String(getGenerationCount(config.count)) }, { label: p("size"), value: config.size }, { label: p("quality"), value: config.quality }];
    if (mode === "video") {
        const { seedance, mp, resolution } = videoRequestSettings(config);
        const quality = mp ? config.vquality === "custom" ? config.size : `${resolution} MP` : resolution;
        const rows = [
            { label: p("duration"), value: config.videoSeconds === "-1" && seedance ? i18n.t("settingsPanels.video.smart") : i18n.t("common.durationSeconds", { seconds: config.videoSeconds }) },
            { label: p("size"), value: config.size },
            { label: p("quality"), value: quality },
        ];
        const audio = seedance ? config.videoGenerateAudio === "true" : hasAudio;
        if (audio !== undefined) rows.push({ label: p("generateAudio"), value: i18n.t(audio ? "canvas.generationPreview.yes" : "canvas.generationPreview.no") });
        return rows;
    }
    if (mode === "audio") return [{ label: p("voice"), value: config.audioVoice }, { label: p("format"), value: config.audioFormat }, { label: p("speed"), value: config.audioSpeed }];
    return [{ label: p("count"), value: String(getGenerationCount(config.count)) }, { label: p("reasoning"), value: config.reasoningEffort }];
}

function outputDescription(node: CanvasNodeData | undefined, mode: CanvasNodeGenerationMode) {
    if (mode === "video" && writesVideoInPlace(node) && node?.metadata?.content) return i18n.t("canvas.videoReplacePreview");
    const emptyOwnNode = node?.type === mode && !node.metadata?.content;
    if (emptyOwnNode) return i18n.t("canvas.generationPreview.writeBack");
    return i18n.t("canvas.generationPreview.createBeside", { kind: i18n.t(`config.channelEditor.capabilities.${mode}`) });
}
