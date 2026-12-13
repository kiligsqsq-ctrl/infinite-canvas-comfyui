import { buildNodeGenerationContext, buildNodeGenerationInputs, type NodeGenerationContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import i18n from "@/i18n";
import { buildImageReferencePromptText, imageReferenceLabel } from "@/lib/image-reference-prompt";
import { getH3PromptEnhancedReferences, isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { writesVideoInPlace } from "@/lib/canvas/video-node-result";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import { buildGenerationConfig, getGenerationCount } from "@/lib/canvas/canvas-generation-helpers";
import { videoInputWarnings, videoRequestSettings } from "@/services/api/video";
import { modelOptionLabel, resolveModelChannel, resolveModelWorkflowId, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type CanvasGenerationPreviewReference = {
    nodeId: string;
    type: "image" | "video" | "audio" | "text";
    label: string;
    title: string;
    previewUrl?: string;
    text?: string;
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
};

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
    const workflowId = resolveModelWorkflowId(config, generationConfig.model);
    const preset = workflowId ? await getComfyWorkflowPreset(workflowId) : null;
    const includeAllConnected = mode === "video" && Boolean(preset && isH3PromptEnhancedWorkflow(preset.workflow));
    const allInputs = buildNodeGenerationInputs(nodeId, nodes, connections);
    const context = buildNodeGenerationContext(nodeId, nodes, connections, prompt, includeAllConnected, allInputs);
    const inputs = includeAllConnected ? allInputs : selectedInputs(sourceNode, prompt, allInputs);
    const ownImage: NodeGenerationInput[] =
        !includeAllConnected && sourceNode?.type === CanvasNodeType.Image && sourceNode.metadata?.content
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
            label: previewLabel(input.type, index),
            title: input.title,
            previewUrl: "image" in input ? input.image?.dataUrl : "video" in input ? input.video?.url : "audio" in input ? input.audio?.url : undefined,
            text: "text" in input ? input.text : undefined,
        };
    });
    const referenceImages = combined.map((input) => input.image).filter((image): image is NonNullable<NodeGenerationInput["image"]> => Boolean(image));
    const finalPrompt = mode === "image" ? buildImageReferencePromptText(context.prompt, referenceImages) : context.prompt;
    const channel = resolveModelChannel(config, generationConfig.model);
    const h3 = includeAllConnected && preset ? getH3PromptEnhancedReferences(preset.workflow) : undefined;
    const workflow = preset
        ? {
              name: preset.name,
              outputNodeId: preset.mapping.outputNodeId,
              imageLimit: h3?.slots.image.length ?? preset.mapping.imageSlots.length,
              videoLimit: h3?.slots.video.length ?? preset.mapping.videoSlots.length,
              audioLimit: h3?.slots.audio.length ?? preset.mapping.audioSlots.length,
          }
        : undefined;
    const warnings = mode === "video" ? videoInputWarnings(generationConfig, counts) : [];
    if (h3?.error) warnings.push(h3.error);
    if (workflowId && !preset) warnings.push(i18n.t("canvas.generationPreview.workflowMissing"));
    if (!finalPrompt.trim() && (mode === "text" || mode === "audio")) warnings.push(i18n.t("canvas.generationPreview.promptMissing"));
    if (workflow) {
        if (mode === "video" && workflow.imageLimit + workflow.videoLimit + workflow.audioLimit > 0 && !counts.image && !counts.video && !counts.audio) {
            warnings.push(i18n.t("canvas.videoMediaRequired"));
        }
        if (counts.image > workflow.imageLimit) warnings.push(i18n.t("canvas.generationPreview.referenceOverflow", { kind: i18n.t("canvas.generationPreview.imageKind"), used: counts.image, limit: workflow.imageLimit }));
        if (counts.video > workflow.videoLimit) warnings.push(i18n.t("canvas.generationPreview.referenceOverflow", { kind: i18n.t("canvas.generationPreview.videoKind"), used: counts.video, limit: workflow.videoLimit }));
        if (counts.audio > workflow.audioLimit) warnings.push(i18n.t("canvas.generationPreview.referenceOverflow", { kind: i18n.t("canvas.generationPreview.audioKind"), used: counts.audio, limit: workflow.audioLimit }));
    }
    const output = preset?.workflow[preset.mapping.outputNodeId];
    const hasAudio = output?.class_type === "VHS_VideoCombine" ? Array.isArray(output.inputs.audio) : undefined;
    const parameters = previewParameters(mode, generationConfig, hasAudio);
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
        confirmedReferences: includeAllConnected ? context : undefined,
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
