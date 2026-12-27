import type { AiTextMessage } from "@/services/api/image";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import i18n from "@/i18n";
import { isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { getGenerationResourceNodes, hasStableVideoReferences } from "@/lib/canvas/canvas-resource-references";
import { resolveModelWorkflowId, type AiConfig } from "@/stores/use-config-store";

// Shared by preview, rendering and submission; keep media order independent of the viewport.
export type NodeGenerationContext = {
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
};

export type NodeGenerationInput = {
    nodeId: string;
    type: "text" | "image" | "video" | "audio";
    title: string;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
};

export async function shouldIncludeAllVideoReferences(config: AiConfig) {
    const workflowId = resolveModelWorkflowId(config, config.model);
    const preset = workflowId ? await getComfyWorkflowPreset(workflowId) : null;
    return Boolean(preset && isH3PromptEnhancedWorkflow(preset.workflow));
}

// Read the entire number first: a regex that backtracks into "1080p" can
// accidentally interpret "108" as the ordinal of a reference.
export function hasUnboundReferenceLabel(prompt: string, imagesOnly = false) {
    const text = prompt.replace(/@\[node:[^\]]+\]/g, " ");
    const labels = imagesOnly ? /(?:图片|\bimage)\s*\d+/gi : /(?:图片|视频|音频|\b(?:image|video|audio))\s*\d+/gi;
    for (const match of text.matchAll(labels)) {
        const tail = text.slice(match.index + match[0].length);
        if (!/^(?:\.\d|\s*(?:秒|分钟|帧|(?:s|secs?|seconds?|mins?|minutes?|frames?|fps|p|k|mp|k?hz)\b|[:：x×]\s*\d))/i.test(tail)) return true;
    }
    return false;
}

export function buildNodeGenerationContext(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string, includeAllConnected = false, inputs = buildNodeGenerationInputs(nodeId, nodes, connections)): NodeGenerationContext {
    const sourceNode = nodes.find((node) => node.id === nodeId);
    if (includeAllConnected || hasStableVideoReferences(sourceNode) || sourceNode?.type === CanvasNodeType.Image) {
        const sources = getGenerationResourceNodes(nodeId, nodes, connections, true);
        const stale = sources.find(({ type, metadata }) =>
            metadata?.status === "loading" || (type === CanvasNodeType.Video && metadata?.status === "error" && metadata.content));
        if (stale) throw new Error(i18n.t("canvas.referenceNotReady", { title: stale.title || stale.id }));
        const missing = sources.find((node) =>
            node.metadata?.missingMedia || (node.type !== CanvasNodeType.Text && !node.metadata?.content));
        if (missing) throw new Error(i18n.t("canvas.referenceResourceMissing", { title: missing.title || missing.id }));
    }
    if (!includeAllConnected && sourceNode?.type === CanvasNodeType.Config && Boolean(sourceNode.metadata?.composerContent?.trim())) {
        return buildComposerGenerationContext(inputs, prompt);
    }
    const upstreamText = inputs.map((input) => input.text).filter(Boolean).join("\n\n");
    if (upstreamText) prompt = `${prompt}\n\n${upstreamText}`;
    if (includeAllConnected || hasStableVideoReferences(sourceNode) || prompt.includes("@[node:")) {
        if (prompt.includes("@【")) throw new Error(i18n.t("canvas.disconnectedReference"));
        if (includeAllConnected && hasUnboundReferenceLabel(prompt)) {
            throw new Error(i18n.t("canvas.legacyReferenceLabel"));
        }
        const counts = { image: 0, video: 0, audio: 0, text: 0 };
        const labels = new Map(inputs.map((input) => [input.nodeId, generationLabel(input.type, counts[input.type]++)]));
        if (includeAllConnected) {
            for (const match of prompt.matchAll(/<Picture\s+(\d+)>/gi)) {
                if (Number(match[1]) < 1 || Number(match[1]) > counts.image) throw new Error(i18n.t("canvas.disconnectedReference"));
            }
        }
        prompt = prompt.replace(/@\[node:([^\]]+)\]/g, (_mention, id: string) => {
            const label = labels.get(id);
            if (!label) throw new Error(i18n.t("canvas.disconnectedReference"));
            return label;
        });
    }

    const referenceImages = inputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = inputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = inputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: inputs.filter((input) => input.type === "text").length,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

export function equalGenerationReferences(a: NodeGenerationContext, b: NodeGenerationContext) {
    return a.prompt === b.prompt && (["referenceImages", "referenceVideos", "referenceAudios"] as const).every((kind) => {
        const left = a[kind];
        const right = b[kind];
        return left.length === right.length && left.every((item, index) => {
            const other = right[index];
            const fields = Object.entries(item);
            return fields.length === Object.keys(other).length && fields.every(([key, value]) => Reflect.get(other, key) === value);
        });
    });
}

function buildComposerGenerationContext(inputs: NodeGenerationInput[], prompt: string): NodeGenerationContext {
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    let hasToken = false;
    let lastIndex = 0;
    let nextPrompt = "";

    for (const match of prompt.matchAll(/@\[node:([^\]]+)\]/g)) {
        if (match.index === undefined) continue;
        hasToken = true;
        nextPrompt += prompt.slice(lastIndex, match.index);
        const input = inputByNodeId.get(match[1]);
        if (!input) throw new Error(i18n.t("canvas.disconnectedReference"));
        let label = labelByNodeId.get(input.nodeId);
        if (!label) {
            label = generationLabel(input.type, counts[input.type]++);
            labelByNodeId.set(input.nodeId, label);
            if (input.type === "text") textBlocks.push(`【${label}】\n${input.text || ""}`);
            else selectedInputs.push(input);
        }
        nextPrompt += input.type === "text" ? `【${label}】` : label;
        lastIndex = match.index + match[0].length;
    }

    nextPrompt += prompt.slice(lastIndex);
    if (textBlocks.length) {
        const resolved = textBlocks.join("\n\n").replace(/@\[node:([^\]]+)\]/g, (_, id) => {
            const label = labelByNodeId.get(id);
            if (!label) throw new Error(i18n.t("canvas.disconnectedReference"));
            return label;
        });
        nextPrompt = `${nextPrompt.trim()}\n\n${resolved}`;
    }
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    if (!hasToken) {
        return {
            prompt,
            referenceImages: [],
            referenceVideos: [],
            referenceAudios: [],
            textCount: 0,
            imageCount: 0,
            videoCount: 0,
            audioCount: 0,
        };
    }

    return {
        prompt: nextPrompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

export function buildNodeGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): NodeGenerationInput[] {
    return getGenerationResourceNodes(nodeId, nodes, connections).flatMap((node): NodeGenerationInput[] => {
        const image = readReferenceImage(node);
        if (image) return [{ nodeId: node.id, type: "image" as const, title: node.title, image }];
        const video = readReferenceVideo(node);
        if (video) return [{ nodeId: node.id, type: "video" as const, title: node.title, video }];
        const audio = readReferenceAudio(node);
        if (audio) return [{ nodeId: node.id, type: "audio" as const, title: node.title, audio }];
        const text = readNodeTextInput(node);
        if (text) return [{ nodeId: node.id, type: "text" as const, title: node.title, text }];
        return [];
    });
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl } }))],
        },
    ];
}

export async function hydrateNodeGenerationContext(context: NodeGenerationContext) {
    const { imageToDataUrl } = await import("@/services/image-storage");
    return { ...context, referenceImages: await Promise.all(context.referenceImages.map(async (image) => ({ ...image, dataUrl: await imageToDataUrl(image) }))) };
}

function readNodeTextInput(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    return node.metadata?.prompt || "";
}

function generationLabel(type: NodeGenerationInput["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return seedanceReferenceLabel("video", index);
    if (type === "audio") return seedanceReferenceLabel("audio", index);
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function readReferenceImage(node: CanvasNodeData): ReferenceImage | null {
    if (node.type !== CanvasNodeType.Image || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.png`,
        type: node.metadata.mimeType || "image/png",
        dataUrl: node.metadata.content,
        storageKey: node.metadata.storageKey,
    };
}

function readReferenceVideo(node: CanvasNodeData): ReferenceVideo | null {
    if (node.type !== CanvasNodeType.Video || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp4`,
        type: node.metadata.mimeType || "video/mp4",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        bytes: node.metadata.bytes,
        width: node.metadata.naturalWidth,
        height: node.metadata.naturalHeight,
        durationMs: node.metadata.durationMs,
    };
}

function readReferenceAudio(node: CanvasNodeData): ReferenceAudio | null {
    if (node.type !== CanvasNodeType.Audio || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp3`,
        type: node.metadata.mimeType || "audio/mpeg",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        durationMs: node.metadata.durationMs,
    };
}
