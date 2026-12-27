import { useChooseVideoOutput } from "@/hooks/use-choose-video-output";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { requestEdit, requestGeneration, requestImageQuestion } from "@/services/api/image";
import { requestAudioGeneration, storeGeneratedAudio } from "@/services/api/audio";
import { isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { requestVideoGeneration, storeGeneratedVideo, videoInputWarnings } from "@/services/api/video";
import { applyDeliveredVideo, createVideoDelivery, deliverVideoNodes, generationWriters, hasPendingCanvasWork, recoverRecordedVideo, recoverTaskVideo, useVideoDeliveries, videoDeliveryKey } from "@/stores/canvas/canvas-video-delivery";
import { beginVideoNode, writesVideoInPlace } from "@/lib/canvas/video-node-result";
import { resolveModelWorkflowId, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { assertReceiptReferences, assertReceiptTarget, generationReceipt, snapshotReferences } from "@/lib/canvas/generation-snapshot";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import { uploadGeneratedImage } from "@/services/image-storage";
import { nanoid } from "nanoid";
import { fitNodeSize, nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { App } from "antd";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { buildNodeGenerationInputs, buildNodeGenerationContext, buildNodeResponseMessages, equalGenerationReferences, hasUnboundReferenceLabel, hydrateNodeGenerationContext, shouldIncludeAllVideoReferences, type NodeGenerationContext } from "@/lib/canvas/canvas-node-generation";
import { type CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { checkpointSubmission, needsVideoRecovery, preserveVideoJob, useGenerationTaskStore } from "@/stores/use-generation-task-store";
import { activeGenerationIds, createGenerationSession, failureStatus, type CanvasGenerationTerminalStatus } from "@/stores/canvas/generation-session";
export type { CanvasGenerationTerminalStatus } from "@/stores/canvas/generation-session";
import { buildCanvasGenerationPreview, canvasWorkflowRevision, type CanvasGenerationPreviewData } from "@/lib/canvas/canvas-generation-preview";
import { audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { buildGenerationConfig, findRetrySourceNode, generationReferenceUrls, getGenerationCount, isGenerationCanceled, resolveEditMask, resolveMetadataReferences, sourceNodeReferenceImages } from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeImage } from "@/types/canvas";
import type { Dispatch, SetStateAction } from "react";
import type { useCanvasDocument } from "./use-canvas-document";

type CanvasGenerationPreviewRequest = {
    nodeId: string;
    mode: CanvasNodeGenerationMode;
    prompt: string;
};

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

type GenerationCanvas = Pick<ReturnType<typeof useCanvasDocument>, "nodesRef" | "connectionsRef" | "setNodes" | "setSelectedNodeIds" | "setSelectedConnectionId">;

export function useCanvasGeneration(projectId: string, canvas: GenerationCanvas, setDialogNodeId: Dispatch<SetStateAction<string | null>>) {
    const { nodesRef, connectionsRef, setNodes, setSelectedNodeIds, setSelectedConnectionId } = canvas;
    const { message, modal } = App.useApp();
    const chooseVideo = useChooseVideoOutput();
    const { t } = useTranslation();
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [generationPreview, setGenerationPreview] = useState<CanvasGenerationPreviewData | null>(null);
    const [generationPreviewRequest, setGenerationPreviewRequest] = useState<CanvasGenerationPreviewRequest | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => Promise<void>) | null>(null);
    const [{ startGenerationRequest, finishGenerationRequest, finishGenerationController, stopGenerationByRunningId, taskIds }] =
        useState(() => createGenerationSession(projectId, id => nodesRef.current.find(node => node.id === id),
            id => setRunningNodeId(current => current === id ? null : current)));
    const previewSequence = useRef(0);

    const requestOptions = useCallback((controller: AbortController, workflowUpdatedAt?: string, workflowReview?: CanvasGenerationPreviewData["workflowReview"]) => {
        // Capture before an async cancel returns, even if the original canvas has since closed.
        const taskId = taskIds.get(controller);
        return {
            signal: controller.signal,
            workflowUpdatedAt,
            workflowReview,
            onJobState: (state: "queued" | "running") => {
                if (taskId && !controller.signal.aborted) useGenerationTaskStore.getState().setTaskStatus(taskId, state);
            },
            onCancelUnconfirmed: () => {
                if (taskId) useGenerationTaskStore.getState().setTaskStatus(taskId, "unconfirmed");
                message.warning(t("canvas.videoCancelUnconfirmed"));
            },
        };
    }, [message, t, taskIds]);

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            modal.confirm({
                title: t("canvas.projectPage.stopTitle"),
                content: t("canvas.projectPage.stopDescription"),
                okText: t("canvas.projectPage.stop"),
                cancelText: t("canvas.projectPage.continue"),
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [modal, stopGenerationByRunningId, t],
    );

    // Notify the browser when a generation task finishes while the page is in the background.
    const generationTasks = useGenerationTaskStore((state) => state.tasks);
    const activeVideoIds = useMemo(() => activeGenerationIds(projectId, generationTasks), [generationTasks, projectId]);
    const generationTasksRef = useRef(generationTasks);
    useEffect(() => {
        const previous = new Map(generationTasksRef.current.map(task => [task.id, task]));
        generationTasksRef.current = generationTasks;
        generationTasks.forEach((task) => {
            if (task.projectId !== projectId) return;
            const before = previous.get(task.id);
            const wasActive = before && (before.status === "queued" || before.status === "running");
            if (!wasActive) return;
            if (task.status === "completed") notifyGeneration(t("canvas.generationComplete"), task.title);
            else if (task.status === "failed") notifyGeneration(t("canvas.projectPage.generationFailed"), task.title);
        });
    }, [generationTasks, projectId, t]);

    const handlePreviewGeneration = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model, mode)) {
                openConfigDialog(true);
                return;
            }
            try {
                const sequence = ++previewSequence.current;
                const request = { nodeId, mode, prompt };
                const preview = await buildCanvasGenerationPreview({ ...request, nodes: nodesRef.current, connections: connectionsRef.current, config: effectiveConfig });
                if (sequence !== previewSequence.current) return;
                setGenerationPreviewRequest(request);
                setGenerationPreview(preview);
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("canvas.generationPreview.failed"));
            }
        },
        [effectiveConfig, isAiConfigReady, message, openConfigDialog, t],
    );

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, confirmedReferences?: NodeGenerationContext, workflowRevision?: string, workflowReview?: CanvasGenerationPreviewData["workflowReview"]) => {
            const { setNodes, setConnections } = generationWriters(projectId);
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            if (!sourceNode) return;
            const lastTask = useGenerationTaskStore.getState().tasks.find(task => task.projectId === projectId &&
                (task.resultNodeId === nodeId || task.originNodeId === nodeId));
            const unresolved = lastTask?.status === "unconfirmed" || (lastTask && needsVideoRecovery(lastTask));
            if (unresolved) {
                const proceed = await modal.confirm({
                    title: "上一次任务的结果尚未确认",
                    content: "后端可能仍在处理。建议先在任务列表找回结果。继续会另外提交一个新任务，可能重复生成或计费。",
                    okText: "确认新建任务", cancelText: "先不生成",
                });
                if (!proceed || nodesRef.current.find(item => item.id === nodeId) !== sourceNode) return;
            }
            if (mode === "video" && hasPendingCanvasWork(projectId, new Set([nodeId]))) {
                message.warning(t("canvas.videoBusy"));
                return;
            }
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model, mode)) {
                openConfigDialog(true);
                return;
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) return;
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                let terminalStatus: CanvasGenerationTerminalStatus = "completed";
                setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    // Upstream image nodes become references; without them this is text-to-image.
                    const upstreamNodes = connectionsRef.current
                        .filter((conn) => conn.toNodeId === nodeId)
                        .map((conn) => nodesRef.current.find((node) => node.id === conn.fromNodeId))
                        .filter((node): node is CanvasNodeData => Boolean(node));
                    const refs = upstreamNodes.flatMap((up) =>
                        typeof up.metadata?.content === "string" && up.metadata.content && up.type !== sourceNode.type
                            ? [{ id: up.id, name: `${up.title || up.id}.png`, type: up.metadata.mimeType || "image/png", dataUrl: up.metadata.content, storageKey: up.metadata.storageKey }]
                            : [],
                    );
                    const image = refs.length
                        ? await requestEdit({ ...generationConfig, count: "1" }, fullPrompt, refs, undefined, requestOptions(controller)).then((items) => items[0])
                        : await requestGeneration({ ...generationConfig, count: "1" }, fullPrompt, requestOptions(controller)).then((items) => items[0]);
                    const uploaded = await uploadGeneratedImage(image);
                    setNodes((prev) =>
                        prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)),
                    );
                    setDialogNodeId(null);
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        terminalStatus = failureStatus(error);
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller, terminalStatus);
                    setRunningNodeId(current => current === nodeId ? null : current);
                }
                return;
            }

            if (mode === "image" && sourceNode.type === CanvasNodeType.Image && !confirmedReferences) {
                // Old canvas prompts stored numbers without a node ID. Never guess which
                // image an old ordinal meant when moving from layout to connection order.
                const inputs = buildNodeGenerationInputs(nodeId, nodesRef.current, connectionsRef.current);
                if (inputs.filter(input => input.image).length > 1 && [prompt, ...inputs.map(input => input.text)].some(
                    value => hasUnboundReferenceLabel(value || "", true))) {
                    await handlePreviewGeneration(nodeId, mode, prompt);
                    return;
                }
            }
            if (mode === "video" && !confirmedReferences && resolveModelWorkflowId(generationConfig, generationConfig.model)) {
                // Numeric tags are positional; preview the current sources before accepting them.
                const inputs = buildNodeGenerationInputs(nodeId, nodesRef.current, connectionsRef.current);
                if ([prompt, ...inputs.map(input => input.text)].some(value => /<Picture\s+\d+>/i.test(value || ""))) {
                    await handlePreviewGeneration(nodeId, mode, prompt);
                    return;
                }
            }
            setRunningNodeId(nodeId);
            const runController = startGenerationRequest(nodeId, nodeId, nodeId);
            const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
            const editingTextNode = mode === "text" && Boolean(sourceTextContent);
            const workflowId = mode !== "text" ? resolveModelWorkflowId(generationConfig, generationConfig.model) : "";
            const capturedNodes = nodesRef.current;
            const capturedEdges = connectionsRef.current;
            let preset: Awaited<ReturnType<typeof getComfyWorkflowPreset>>;
            let generationContext: Awaited<ReturnType<typeof hydrateNodeGenerationContext>>;
            try {
                preset = workflowId ? await getComfyWorkflowPreset(workflowId) : null;
                if (workflowId && (!preset || preset.capability !== mode)) throw new Error(t("canvas.generationPreview.workflowMissing"));
                if (workflowRevision && workflowRevision !== canvasWorkflowRevision(generationConfig, preset?.updatedAt, sourceNode)) {
                    throw new Error(t("canvas.referencePreviewChanged"));
                }
                const includeAllConnected = mode === "video" && Boolean(preset && isH3PromptEnhancedWorkflow(preset.workflow));
                const context = buildNodeGenerationContext(nodeId, capturedNodes, capturedEdges, editingTextNode ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt }) : prompt, includeAllConnected);
                if (confirmedReferences && !equalGenerationReferences(confirmedReferences, context)) {
                    throw new Error(t("canvas.referencePreviewChanged"));
                }
                const selectedContext = snapshotReferences(confirmedReferences ?? context);
                if (preset && mode !== "video" && (selectedContext.referenceVideos.length || selectedContext.referenceAudios.length || (mode === "audio" && selectedContext.referenceImages.length))) {
                    throw new Error(t("canvas.generationPreview.unsupportedMedia"));
                }
                if (mode === "video") {
                    const [warning] = videoInputWarnings(generationConfig, {
                        image: selectedContext.referenceImages.length,
                        video: selectedContext.referenceVideos.length,
                        audio: selectedContext.referenceAudios.length,
                }, Boolean(preset?.mapping.fixedDuration && !preset.mapping.duration));
                    if (warning) throw new Error(warning);
                    if (includeAllConnected && !selectedContext.referenceImages.length && !selectedContext.referenceVideos.length && !selectedContext.referenceAudios.length) {
                        throw new Error(t("canvas.videoMediaRequired"));
                    }
                }
                const tasks = useGenerationTaskStore.getState().tasks;
                const active = activeGenerationIds(projectId, tasks);
                if ([...selectedContext.referenceImages, ...selectedContext.referenceVideos, ...selectedContext.referenceAudios].some(ref =>
                    (ref.id !== nodeId && active.has(ref.id)) || useVideoDeliveries.getState()[videoDeliveryKey(projectId, ref.id)])) {
                    throw new Error(t("canvas.videoNotSaved"));
                }
                for (const ref of selectedContext.referenceVideos) {
                    const upstream = nodesRef.current.find(node => node.id === ref.id);
                    const job = upstream?.metadata?.comfyVideoJob;
                    if (job && tasks.some(task => task.projectId === projectId && task.resultNodeId === ref.id &&
                        task.backendId === job.promptId && task.status === "unconfirmed")) {
                        throw new Error(t("canvas.referenceNotReady", { title: upstream.title || ref.id }));
                    }
                }
                // ComfyUI can upload the original stored Blob directly.
                generationContext = preset ? selectedContext : await hydrateNodeGenerationContext(selectedContext);
            } catch (error) {
                if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                finishGenerationController(runController, "failed");
                setRunningNodeId(null);
                return;
            }
            const effectivePrompt = generationContext.prompt.trim();
            if (runController.signal.aborted) {
                finishGenerationController(runController);
                setRunningNodeId(null);
                return;
            }
            const markSourceStatus = sourceNode?.type !== CanvasNodeType.Image && !editingTextNode;
            if (!effectivePrompt && (mode === "text" || mode === "audio")) {
                finishGenerationController(runController);
                setRunningNodeId(null);
                return;
            }
            let pendingChildIds: string[] = [];
            let terminalStatus: CanvasGenerationTerminalStatus = "completed";
            if (markSourceStatus) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...(node.type === CanvasNodeType.Config ? {} : { prompt }), status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));

            try {
                if (mode === "image") {
                    const count = getGenerationCount(generationConfig.count);
                    const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                    const isImageNode = sourceNode?.type === CanvasNodeType.Image;
                    const isEmptyImageNode = isImageNode && !sourceNode?.metadata?.content;
                    const { referenceImages } = generationContext;
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = {
                        ...buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages),
                        generationReceipt: generationReceipt(generationConfig, preset, generationContext),
                    };
                    const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : isImageNode ? CanvasNodeType.Image : CanvasNodeType.Text];
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                    const rootId = isEmptyImageNode ? nodeId : nanoid();
                    const imageIds = Array.from({ length: count }, () => nanoid());
                    pendingChildIds = [rootId];
                    const rootNode: CanvasNodeData = {
                        id: rootId,
                        type: CanvasNodeType.Image,
                        title: effectivePrompt.slice(0, 32) || "Generated Image",
                        position: {
                            x: isEmptyImageNode ? parentPosition.x : parentPosition.x + parentConfig.width + 96,
                            y: parentPosition.y + parentConfig.height / 2 - imageConfig.height / 2,
                        },
                        width: isEmptyImageNode ? sourceNode?.width || imageConfig.width : imageConfig.width,
                        height: isEmptyImageNode ? sourceNode?.height || imageConfig.height : imageConfig.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            images: imageIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "", storageKey: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" })),
                            ...generationMetadata,
                        },
                    };

                    setNodes((prev) => [
                        ...prev.map((node) =>
                            node.id === nodeId
                                ? isConfigNode
                                    ? {
                                          ...node,
                                          metadata: { ...node.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined },
                                      }
                                    : isEmptyImageNode
                                      ? {
                                            ...node,
                                            position: rootNode.position,
                                            width: rootNode.width,
                                            height: rootNode.height,
                                            title: rootNode.title,
                                            metadata: { ...node.metadata, ...rootNode.metadata, editMask: undefined, errorDetails: undefined },
                                        }
                                      : isImageNode
                                        ? {
                                              ...node,
                                              metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined },
                                          }
                                        : {
                                              ...node,
                                              type: CanvasNodeType.Text,
                                              title: prompt.slice(0, 32) || "Prompt",
                                              width: parentConfig.width,
                                              height: parentConfig.height,
                                              metadata: { ...node.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS, fontSize: 14, errorDetails: undefined },
                                          }
                                : node,
                        ),
                        ...(isEmptyImageNode ? [] : [rootNode]),
                    ]);
                    if (!isEmptyImageNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId }]);
                    setSelectedNodeIds(new Set([nodeId]));
                    setSelectedConnectionId(null);
                    setDialogNodeId(nodeId);

                    const controller = rootId === nodeId ? runController : startGenerationRequest(rootId, nodeId, nodeId, runController);
                    let hasSuccess = false;
                    let hasFailure = false;
                    let hasUnknown = false;
                    let firstError = "";
                    await Promise.all(
                        imageIds.map(async (imageId) => {
                            try {
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, effectivePrompt, referenceImages, undefined, requestOptions(controller, preset?.updatedAt, workflowReview)).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, effectivePrompt, requestOptions(controller, preset?.updatedAt, workflowReview)).then((items) => items[0]);
                                const uploaded = await uploadGeneratedImage(image);
                                const imageSize = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                                const item: CanvasNodeImage = { id: imageId, status: NODE_STATUS_SUCCESS, content: uploaded.url, storageKey: uploaded.storageKey, naturalWidth: uploaded.width, naturalHeight: uploaded.height, bytes: uploaded.bytes, mimeType: uploaded.mimeType };
                                setNodes((prev) =>
                                    prev.map((node) => {
                                        if (node.id !== rootId) return node;
                                        const images = node.metadata?.images?.map((image) => (image.id === imageId ? item : image)) || [];
                                        if (node.metadata?.primaryImageId) return { ...node, metadata: { ...node.metadata, images } };
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        return {
                                            ...node,
                                            position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                            ...imageSize,
                                            metadata: {
                                                ...node.metadata,
                                                content: item.content,
                                                storageKey: item.storageKey,
                                                naturalWidth: item.naturalWidth,
                                                naturalHeight: item.naturalHeight,
                                                bytes: item.bytes,
                                                mimeType: item.mimeType,
                                                images,
                                                primaryImageId: imageId,
                                            },
                                        };
                                    }),
                                );
                                hasSuccess = true;
                                if (isConfigNode) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)));
                                return true;
                            } catch (error) {
                                if (isGenerationCanceled(error)) return false;
                                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                if (failureStatus(error) === "unconfirmed") hasUnknown = true;
                                setNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, images: node.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)) } } : node)));
                            }
                            return false;
                        }),
                    );
                    if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                    if (controller.signal.aborted) {
                        setNodes((prev) => prev.map((node) => (node.id === nodeId && isConfigNode && node.metadata?.status === NODE_STATUS_LOADING ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node)));
                        return;
                    }
                    if (hasUnknown) terminalStatus = "unconfirmed";
                    else if (hasFailure && !hasSuccess) terminalStatus = "failed";
                    if (hasFailure) {
                        message.error(hasSuccess ? t("canvas.projectPage.partialFailed") : firstError || t("canvas.projectPage.generationFailed"));
                    }
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === nodeId && isConfigNode
                                ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.generationFailed") } }
                                : node.id === rootId
                                  ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.allFailed") } }
                                    : node,
                        ),
                    );
                    return;
                }

                if (mode === "video") {
                    const { model, size, videoSeconds, vquality, videoGenerateAudio, videoWatermark } = generationConfig;
                    if (runController.signal.aborted) return;
                    const spec = nodeSizeFromRatio(generationConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                    const inPlace = writesVideoInPlace(sourceNode);
                    if (inPlace) preserveVideoJob(projectId, sourceNode);
                    const videoId = inPlace ? nodeId : nanoid();
                    const deliveryId = nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const videoNode: CanvasNodeData = {
                        id: videoId,
                        type: CanvasNodeType.Video,
                        title: effectivePrompt.slice(0, 32) || "Generated Video",
                        position: inPlace ? sourceNode.position : { x: parent.x + (sourceNode.width || spec.width) + 96, y: parent.y },
                        width: inPlace ? sourceNode.width : spec.width,
                        height: inPlace ? sourceNode.height : spec.height,
                        metadata: {
                            prompt,
                            status: NODE_STATUS_LOADING,
                            model: generationConfig.model,
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            vquality: generationConfig.vquality,
                            generateAudio: generationConfig.videoGenerateAudio,
                            watermark: generationConfig.videoWatermark,
                            references: generationReferenceUrls(generationContext),
                            videoRetry: {
                                receipt: generationReceipt(generationConfig, preset, generationContext),
                                taskId: taskIds.get(runController),
                                editorPrompt: prompt,
                                deliveryId,
                                prompt: effectivePrompt,
                                workflowId: workflowId || undefined,
                                workflowUpdatedAt: preset?.updatedAt,
                                options: { model, size, videoSeconds, vquality, videoGenerateAudio, videoWatermark },
                                images: generationContext.referenceImages.map((image) => image.storageKey ? { ...image, dataUrl: "", url: undefined } : image),
                                videos: generationContext.referenceVideos.map((video) => video.storageKey ? { ...video, url: "" } : video),
                                audios: generationContext.referenceAudios.map((audio) => audio.storageKey ? { ...audio, url: "" } : audio),
                            },
                        },
                    };
                    pendingChildIds = [videoId];
                    setNodes((prev) =>
                        inPlace
                            ? prev.map((node) => (node.id === nodeId ? beginVideoNode(node, videoNode) : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), videoNode],
                    );
                    if (!inPlace) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: videoId }]);
                    const controller = inPlace ? runController : startGenerationRequest(videoId, nodeId, nodeId, runController);
                    const taskId = taskIds.get(controller);
                    if (taskId) useGenerationTaskStore.getState().setTaskOutput(taskId, videoId);
                    const delivery = createVideoDelivery(projectId, videoId, (video) => {
                        const videoSize = fitNodeSize(video.width || spec.width, video.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                        deliverVideoNodes(projectId, (prev) =>
                            prev.map((node) =>
                                node.id === videoId && node.metadata?.videoRetry?.deliveryId === deliveryId
                                    ? {
                                          ...applyDeliveredVideo(node, video),
                                          ...(inPlace && sourceNode.metadata?.content ? {} : {
                                              width: videoSize.width,
                                              height: videoSize.height,
                                              position: { x: node.position.x + node.width / 2 - videoSize.width / 2, y: node.position.y + node.height / 2 - videoSize.height / 2 },
                                          }),
                                      }
                                    : node,
                            ),
                        );
                    }, taskId);
                    try {
                        const result = await requestVideoGeneration(generationConfig, effectivePrompt, generationContext.referenceImages, generationContext.referenceVideos, generationContext.referenceAudios, {
                            ...requestOptions(controller, preset?.updatedAt, workflowReview),
                            beforeVideoSubmit: workflowId ? job => checkpointSubmission(taskId, videoId, { job, workflowId, workflowUpdatedAt: preset?.updatedAt, model }) : undefined,
                            onVideoOutput: delivery.onVideoOutput,
                            onVideoJob: (job) => {
                                if (taskId && workflowId) useGenerationTaskStore.getState().setTaskOutput(taskId, videoId, {
                                    job, workflowId, workflowUpdatedAt: preset?.updatedAt, model,
                                });
                                deliverVideoNodes(projectId, (prev) => prev.map((node) => node.id === videoId && node.metadata?.videoRetry?.deliveryId === deliveryId
                                    ? { ...node, metadata: { ...node.metadata, comfyVideoJob: job } } : node));
                            },
                        });
                        const saved = await storeGeneratedVideo(result);
                        if (controller.signal.aborted) return delivery.cancel();
                        if (!await delivery.succeed(saved)) message.warning("视频已下载，画布保存尚未确认，请在任务列表找回。");
                    } catch (error) {
                        if (controller.signal.aborted) delivery.cancel();
                        else delivery.fail();
                        const errorDetails = error instanceof Error ? error.message : String(error);
                        deliverVideoNodes(projectId, (prev) => prev.map((node) => node.id === videoId && node.metadata?.videoRetry?.deliveryId === deliveryId
                            ? { ...node, metadata: { ...node.metadata, status: controller.signal.aborted ? NODE_STATUS_IDLE : NODE_STATUS_ERROR, errorDetails } } : node));
                        throw error;
                    } finally {
                        if (videoId !== nodeId) finishGenerationRequest(videoId, controller);
                    }
                    return;
                }

                if (mode === "audio") {
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    const isEmptyAudioNode = sourceNode?.type === CanvasNodeType.Audio && !sourceNode.metadata?.content;
                    const audioId = isEmptyAudioNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const audioNode: CanvasNodeData = {
                        id: audioId,
                        type: CanvasNodeType.Audio,
                        title: effectivePrompt.slice(0, 32) || "Generated Audio",
                        position: isEmptyAudioNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
                        width: isEmptyAudioNode ? sourceNode.width : spec.width,
                        height: isEmptyAudioNode ? sourceNode.height : spec.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, ...buildAudioGenerationMetadata(generationConfig) },
                    };
                    pendingChildIds = [audioId];
                    setNodes((prev) =>
                        isEmptyAudioNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...audioNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), audioNode],
                    );
                    if (!isEmptyAudioNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: audioId }]);
                    const controller = startGenerationRequest(audioId, nodeId, nodeId, runController);
                    try {
                        const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, effectivePrompt, requestOptions(controller, preset?.updatedAt, workflowReview)), generationConfig.audioFormat);
                        setNodes((prev) => prev.map((node) => (node.id === audioId ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio), prompt: effectivePrompt, ...buildAudioGenerationMetadata(generationConfig) } } : node)));
                    } finally {
                        if (audioId !== nodeId) finishGenerationRequest(audioId, controller);
                    }
                    return;
                }

                let streamed = "";
                const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                const textCount = isConfigNode ? getGenerationCount(generationConfig.count) : 1;
                const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : CanvasNodeType.Text];
                const textConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
                const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                const childIds = isConfigNode || editingTextNode ? Array.from({ length: textCount }, () => nanoid()) : [];
                pendingChildIds = childIds;
                if (isConfigNode || editingTextNode) {
                    const childNodes: CanvasNodeData[] = childIds.map((id, index) => ({
                        id,
                        type: CanvasNodeType.Text,
                        title: effectivePrompt.slice(0, 32) || "Generated Text",
                        position: {
                            x: parentPosition.x + parentConfig.width + 96,
                            y: parentPosition.y + parentConfig.height / 2 - textConfig.height / 2 + (index - (textCount - 1) / 2) * (textConfig.height + 36),
                        },
                        width: textConfig.width,
                        height: textConfig.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, fontSize: 14, model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort },
                    }));
                    setNodes((prev) => [...prev.map((node) => (node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)), ...childNodes]);
                    setConnections((prev) => [...prev, ...childIds.map((childId) => ({ id: nanoid(), fromNodeId: nodeId, toNodeId: childId }))]);
                }

                const controller = runController;
                const textTargetIds = childIds.length ? childIds : [nodeId];
                textTargetIds.forEach((targetNodeId) => startGenerationRequest(targetNodeId, nodeId, nodeId, controller));
                const answers = await Promise.all(
                    textTargetIds.map((targetNodeId) => {
                        let localStreamed = "";
                        return requestImageQuestion(
                            generationConfig,
                            buildNodeResponseMessages({ ...generationContext, prompt: effectivePrompt }),
                            (text) => {
                                localStreamed = text;
                                streamed = text;
                                if (isConfigNode) return;
                                setNodes((prev) => prev.map((node) => (node.id === targetNodeId ? { ...node, type: CanvasNodeType.Text, metadata: { ...node.metadata, content: text, status: NODE_STATUS_LOADING } } : node)));
                            },
                            requestOptions(controller),
                        )
                            .then((answer) => ({ nodeId: targetNodeId, content: answer || localStreamed }))
                            .finally(() => {
                                if (targetNodeId !== nodeId) finishGenerationRequest(targetNodeId, controller);
                            });
                    }),
                );
                if (controller.signal.aborted) return;
                const answerByNodeId = new Map(answers.map((item) => [item.nodeId, item.content]));
                setNodes((prev) =>
                    prev.map((node) =>
                        childIds.includes(node.id)
                            ? { ...node, metadata: { ...node.metadata, content: answerByNodeId.get(node.id) || streamed, status: NODE_STATUS_SUCCESS } }
                            : node.id === nodeId && isConfigNode
                              ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } }
                              : node.id === nodeId && !editingTextNode
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Text,
                                      title: prompt.slice(0, 32) || "Generated Text",
                                      metadata: { ...node.metadata, content: answerByNodeId.get(node.id) || streamed, model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort, status: NODE_STATUS_SUCCESS },
                                  }
                                : node,
                    ),
                );
            } catch (error) {
                if (runController.signal.aborted || isGenerationCanceled(error)) return;
                terminalStatus = failureStatus(error);
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((node) => (node.id === nodeId || pendingChildIds.includes(node.id) ? (node.id === nodeId && !markSourceStatus ? node : { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } }) : node)),
                );
            } finally {
                finishGenerationController(runController, terminalStatus);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, handlePreviewGeneration, finishGenerationController, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, requestOptions, startGenerationRequest, t],
    );
    useEffect(() => {
        generateNodeRef.current = handleGenerateNode;
    }, [handleGenerateNode]);

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, imageId?: string) => {
            const { setNodes } = generationWriters(projectId);
            const transfer = useVideoDeliveries.getState()[videoDeliveryKey(projectId, node.id)];
            if (transfer) { transfer.retry?.(); return; }
            if (node.type === CanvasNodeType.Video && hasPendingCanvasWork(projectId, new Set([node.id]))) return;
            const videoRetry = node.type === CanvasNodeType.Video ? node.metadata?.videoRetry : undefined;
            const job = node.metadata?.comfyVideoJob;
            const prior = useGenerationTaskStore.getState().tasks.find(task => task.projectId === projectId &&
                task.resultNodeId === node.id && (videoRetry?.taskId ? task.id === videoRetry.taskId : !job || task.backendId === job.promptId));
            if (prior && needsVideoRecovery(prior)) {
                try { await recoverRecordedVideo(prior, effectiveConfig, chooseVideo); }
                catch (error) { message.warning((error as Error).message); }
                return;
            }
            if (prior?.status === "unconfirmed" || (job && node.metadata?.status !== "success" && (job.pendingClientId || job.outputReady !== false))) {
                if (!videoRetry || !node.metadata?.comfyVideoJob) {
                    message.warning("上次提交的结果尚未确认。请先核对后端任务，不会自动重新提交。");
                    return;
                }
                try { await recoverTaskVideo(projectId, node, effectiveConfig, chooseVideo); }
                catch (error) { message.warning((error as Error).message); }
                return;
            }
            if (node.type === CanvasNodeType.Video && !videoRetry) {
                message.warning(t("canvas.videoRetryUnavailable"));
                return;
            }
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            const savedImageMetadata = node.type === CanvasNodeType.Image ? node.metadata : undefined;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const generationConfig =
                videoRetry ? { ...effectiveConfig, ...videoRetry.options } :
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : { ...buildGenerationConfig(effectiveConfig, sourceNode, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model, videoRetry ? "video" : hasSavedImageMetadata ? "image" : undefined)) {
                openConfigDialog(true);
                return;
            }

            const receipt = videoRetry?.receipt ?? savedImageMetadata?.generationReceipt;
            if (receipt) {
                try { assertReceiptTarget(receipt, generationConfig); }
                catch (error) { message.error((error as Error).message); return; }
            }
            let context: Awaited<ReturnType<typeof hydrateNodeGenerationContext>> | null = null;
            if (!hasSavedImageMetadata && !videoRetry) {
                try {
                    const includeAllConnected = node.type === CanvasNodeType.Video && await shouldIncludeAllVideoReferences(generationConfig);
                    const retryPrompt = (includeAllConnected ? sourceNode.metadata?.composerContent : "") || sourceNode.metadata?.prompt || node.metadata?.prompt || "";
                    context = await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, retryPrompt, includeAllConnected));
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                    return;
                }
            }
            const prompt = (videoRetry?.prompt ?? receipt?.prompt ?? (savedImageMetadata?.prompt || context?.prompt || "")).trim();
            if (!prompt && !videoRetry) {
                message.warning(t("canvas.projectPage.retryPromptMissing"));
                return;
            }
            const generationType = savedImageMetadata?.generationType;
            const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
            const retryReferenceImages =
                hasSavedImageMetadata && savedImageMetadata ? await resolveMetadataReferences(savedImageMetadata) : useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(sourceNode)) : [];
            if (useReferenceImages && !retryReferenceImages) {
                message.error(t("canvas.projectPage.referenceMissing"));
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: item.metadata?.content ? undefined : t("canvas.projectPage.referenceMissing"), images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("canvas.projectPage.referenceMissing") } : image)) } } : item)));
                return;
            }
            const retryImages = retryReferenceImages || [];
            if (receipt) {
                try { assertReceiptReferences(receipt, videoRetry ?? { images: retryImages, videos: [], audios: [] }); }
                catch (error) { message.error((error as Error).message); return; }
            }

            setRunningNodeId(node.id);
            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined, images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_LOADING, errorDetails: undefined } : image)) } } : item)));
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
            let terminalStatus: CanvasGenerationTerminalStatus = "completed";

            try {
                if (node.type === CanvasNodeType.Text) {
                    if (!context) return;
                    let streamed = "";
                    const answer = await requestImageQuestion(
                        generationConfig,
                        buildNodeResponseMessages({ ...context, prompt }),
                        (text) => {
                            streamed = text;
                            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: text, status: NODE_STATUS_LOADING } } : item)));
                        },
                        requestOptions(controller),
                    );
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: answer || streamed, prompt, status: NODE_STATUS_SUCCESS } } : item)));
                    return;
                }
                if (node.type === CanvasNodeType.Video) {
                    if (!videoRetry) return;
                    const workflowId = resolveModelWorkflowId(generationConfig, generationConfig.model) || undefined;
                    const preset = workflowId ? await getComfyWorkflowPreset(workflowId) : null;
                    if (workflowId !== videoRetry.workflowId || (workflowId && (!preset || preset.updatedAt !== videoRetry.workflowUpdatedAt))) throw new Error(t("canvas.videoRetryUnavailable"));
                    if (controller.signal.aborted) return;
                    const taskId = taskIds.get(controller);
                    const deliveryId = nanoid();
                    preserveVideoJob(projectId, node);
                    setNodes((items) => items.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, videoRetry: { ...videoRetry, deliveryId, taskId }, comfyVideoJob: undefined } } : item));
                    const delivery = createVideoDelivery(projectId, node.id, (video) => deliverVideoNodes(projectId, (prev) =>
                        prev.map((item) => item.id === node.id && item.metadata?.videoRetry?.deliveryId === deliveryId
                            ? applyDeliveredVideo(item, video) : item)), taskId);
                    try {
                        const result = await requestVideoGeneration(generationConfig, prompt, videoRetry.images, videoRetry.videos, videoRetry.audios, {
                            ...requestOptions(controller, videoRetry.workflowUpdatedAt),
                            beforeVideoSubmit: workflowId ? job => checkpointSubmission(taskId, node.id, { job, workflowId, workflowUpdatedAt: videoRetry.workflowUpdatedAt, model: videoRetry.options.model }) : undefined,
                            onVideoOutput: delivery.onVideoOutput,
                            onVideoJob: (job) => {
                                if (taskId && workflowId) useGenerationTaskStore.getState().setTaskOutput(taskId, node.id, {
                                    job, workflowId, workflowUpdatedAt: videoRetry.workflowUpdatedAt, model: videoRetry.options.model,
                                });
                                setNodes((prev) => prev.map((item) => item.id === node.id && item.metadata?.videoRetry?.deliveryId === deliveryId
                                    ? { ...item, metadata: { ...item.metadata, comfyVideoJob: job } } : item));
                            },
                        });
                        const saved = await storeGeneratedVideo(result);
                        if (controller.signal.aborted) return delivery.cancel();
                        if (!await delivery.succeed(saved)) message.warning("视频已下载，画布保存尚未确认，请在任务列表找回。");
                    } catch (error) {
                        if (controller.signal.aborted) delivery.cancel();
                        else delivery.fail();
                        throw error;
                    }
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, prompt, requestOptions(controller)), generationConfig.audioFormat);
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(generationConfig) } } : item)));
                    return;
                }

                const mask = await resolveEditMask(savedImageMetadata);
                controller.signal.throwIfAborted();
                const image = useReferenceImages
                    ? await requestEdit(generationConfig, prompt, retryImages, mask, requestOptions(controller, receipt?.workflowUpdatedAt)).then((items) => items[0])
                    : await requestGeneration(generationConfig, prompt, requestOptions(controller, receipt?.workflowUpdatedAt)).then((items) => items[0]);
                const uploadedImage = await uploadGeneratedImage(image);
                const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                const retryImage: CanvasNodeImage = {
                    id: imageId || node.metadata?.primaryImageId || nanoid(),
                    status: NODE_STATUS_SUCCESS,
                    content: uploadedImage.url,
                    storageKey: uploadedImage.storageKey,
                    naturalWidth: uploadedImage.width,
                    naturalHeight: uploadedImage.height,
                    bytes: uploadedImage.bytes,
                    mimeType: uploadedImage.mimeType,
                };
                const generationMetadata = savedImageMetadata?.generationType
                    ? {
                          generationType: savedImageMetadata.generationType,
                          model: generationConfig.model,
                          size: generationConfig.size,
                          quality: generationConfig.quality,
                          ...(generationConfig.background ? { background: generationConfig.background } : {}),
                          count: savedImageMetadata.count || 1,
                          references: savedImageMetadata.references,
                      }
                    : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                setNodes((prev) =>
                    prev.map((item) => {
                        if (item.id !== node.id) return item;
                        const makePrimary = !imageId || !item.metadata?.content || item.metadata.primaryImageId === imageId;
                        const edge = imageId ? Math.max(item.width, item.height) : 0;
                        const imageSize = imageId && item.metadata?.freeResize ? { width: item.width, height: item.height } : imageId ? fitNodeSize(uploadedImage.width, uploadedImage.height, edge, edge) : fitNodeSize(uploadedImage.width, uploadedImage.height, imageConfig.width, imageConfig.height);
                        return {
                            ...item,
                            type: CanvasNodeType.Image,
                            ...(makePrimary ? { width: imageSize.width, height: imageSize.height, ...(imageId ? { position: { x: item.position.x + item.width / 2 - imageSize.width / 2, y: item.position.y + item.height / 2 - imageSize.height / 2 } } : {}) } : {}),
                            metadata: {
                                ...item.metadata,
                                ...(makePrimary ? imageMetadata(uploadedImage) : { status: NODE_STATUS_SUCCESS }),
                                images: item.metadata?.images?.map((current) => (current.id === retryImage.id ? retryImage : current)),
                                primaryImageId: makePrimary ? retryImage.id : item.metadata?.primaryImageId,
                                history: [
                                    ...(item.metadata?.history || []),
                                    ...(makePrimary && item.metadata?.content
                                        ? [{ content: item.metadata.content, storageKey: item.metadata.storageKey, mimeType: item.metadata.mimeType, naturalWidth: item.metadata.naturalWidth, naturalHeight: item.metadata.naturalHeight, bytes: item.metadata.bytes, createdAt: new Date().toISOString() }]
                                        : []),
                                ].slice(-8),
                                prompt,
                                ...generationMetadata,
                            },
                        };
                    }),
                );
            } catch (error) {
                if (controller.signal.aborted || isGenerationCanceled(error)) return;
                terminalStatus = failureStatus(error);
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.type !== CanvasNodeType.Video && item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails, images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)) } } : item)));
            } finally {
                finishGenerationRequest(node.id, controller, terminalStatus);
                setRunningNodeId(null);
            }
        },
        [chooseVideo, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, requestOptions, startGenerationRequest, t],
    );

    function closePreview() {
        previewSequence.current++;
        setGenerationPreview(null);
        setGenerationPreviewRequest(null);
    }
    function confirmPreview() {
        const request = generationPreviewRequest;
        closePreview();
        if (request) void handleGenerateNode(request.nodeId, request.mode, request.prompt, generationPreview?.confirmedReferences, generationPreview?.workflowRevision, generationPreview?.workflowReview);
    }

    return {
        runningNodeId, setRunningNodeId, activeVideoIds, startGenerationRequest, finishGenerationRequest, generateNodeRef,
        requestOptions, confirmStopGeneration, handleGenerateNode, handlePreviewGeneration, handleRetryNode,
        generationPreview, closePreview, confirmPreview,
    };
}

// Browser notification for finished generation tasks (permission requested on first finish).
function notifyGeneration(title: string, body: string) {
    if (typeof Notification === "undefined") return;
    if (Notification.permission === "granted") {
        try {
            new Notification(title, { body });
        } catch {
            // Notifications may be blocked by the platform; ignore.
        }
    } else if (Notification.permission === "default") {
        void Notification.requestPermission();
    }
}
