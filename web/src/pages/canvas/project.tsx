import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Group, Video } from "lucide-react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { requestEdit, requestGeneration, requestImageQuestion } from "@/services/api/image";
import { requestAudioGeneration, storeGeneratedAudio } from "@/services/api/audio";
import { requestVideoGeneration, storeGeneratedVideo, videoInputWarnings } from "@/services/api/video";
import { clearFailedVideoDelivery, applyDeliveredVideo, createVideoDelivery, deliverVideoNodes, generationWriters, registerVideoDeliveryWriter, useVideoDeliveries, videoDeliveryKey } from "@/stores/canvas/canvas-video-delivery";
import { beginVideoNode, restoreVideoVersion, writesVideoInPlace } from "@/lib/canvas/video-node-result";
import { defaultConfig, resolveModelWorkflowId, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { getComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
import { uploadImage } from "@/services/image-storage";
import { uploadMediaFile } from "@/services/file-storage";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { assetContentHash, hashBlob } from "@/lib/file-hash";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { cropDataUrl, splitDataUrl, upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { analyzeCanvas, fixCanvasDiagnostics, type CanvasDiagnostic } from "@/lib/canvas/canvas-diagnostics";
import { loadCanvasShortcuts, matchesShortcut, type CanvasShortcutMap } from "@/lib/canvas/canvas-shortcuts";
import { resolveCanvasPerformanceDecision } from "@/lib/canvas/canvas-performance";
import { fitNodeSize, nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { App, Button, Modal } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { ActiveConnectionPath, ConnectionPath } from "@/components/canvas/canvas-connections";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { CanvasGenerationPreviewModal } from "@/components/canvas/canvas-generation-preview-modal";
import { CanvasMissingMediaModal, findMissingCanvasMedia, type MissingCanvasMedia } from "@/components/canvas/canvas-missing-media-modal";
import { CanvasNodeHistoryModal } from "@/components/canvas/canvas-node-history-modal";
import { CanvasRadialMenu } from "@/components/canvas/canvas-radial-menu";
import { CanvasImageCompareModal, type CompareImage } from "@/components/canvas/canvas-image-compare-modal";
import { CanvasShortcutSettings } from "@/components/canvas/canvas-shortcut-settings";
import { CanvasNodeContextMenu } from "@/components/canvas/canvas-context-menu";
import { CanvasNodeAngleDialog, type CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import { CanvasNodeCropDialog, type CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import { CanvasNodeMaskEditDialog, type CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import { CanvasNodeSplitDialog, type CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import { CanvasNodeUpscaleDialog, type CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import { buildNodeGenerationContext, buildNodeGenerationInputs, buildNodeResponseMessages, equalGenerationReferences, hydrateNodeGenerationContext, shouldIncludeAllVideoReferences, type NodeGenerationContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { CanvasNodeHoverToolbar, CanvasNodeInfoModal } from "@/components/canvas/canvas-node-hover-toolbar";
import { InfiniteCanvas } from "@/components/canvas/infinite-canvas";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { CanvasNodePromptPanel, type CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CanvasSidePanel } from "@/components/canvas/canvas-side-panel";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { useCanvasOps } from "@/pages/canvas/hooks/use-canvas-ops";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { forgetGenerationStop, registerGenerationStop, stopRegisteredGeneration, useGenerationTaskStore } from "@/stores/use-generation-task-store";
import { usePluginHost } from "@/pages/canvas/hooks/use-plugin-host";
import { buildNodeMentionReferences, buildReferenceConnectionLabels, getGenerationResourceNodes, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { buildCanvasGenerationPreview, type CanvasGenerationPreviewData } from "@/lib/canvas/canvas-generation-preview";
import { applyNodeConfigPatch, audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { findContainingGroupId, findGroupDropTarget, getConnectionTargetAnchor, normalizeConnection, snapNodesIntoGroup } from "@/lib/canvas/canvas-node-geometry";
import {
    audioExtension,
    buildAngleLabel,
    buildAnglePrompt,
    buildGenerationConfig,
    findRetrySourceNode,
    generationReferenceUrls,
    getGenerationCount,
    getInputSummary,
    hydrateAssistantImages,
    hydrateCanvasImages,
    imageExtension,
    isAudioFile,
    isGenerationCanceled,
    resetInterruptedGeneration,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition, isBuiltinNodeType as isBuiltinType, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { CanvasPluginManagerModal } from "@/components/canvas/canvas-plugin-manager-modal";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { ConnectionCreateMenu, NodeCreateMenu, type CanvasUploadKind, type PendingConnectionCreate } from "@/components/canvas/canvas-create-menus";
import {
    CanvasNodeType,
    type CanvasAssistantImage,
    type CanvasAssistantSession,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasNodeHistoryItem,
    type CanvasNodeImage,
    type CanvasNodeMetadata,
    type CanvasNodeTypeId,
    type ConnectionHandle,
    type ContextMenuState,
    type Position,
    type SelectionBox,
    type ViewportTransform,
} from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio } from "@/types/media";

// Register built-in nodes in the shared registry once when the module loads.
registerBuiltinNodes();

type CanvasClipboard = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
};

type CanvasHistoryEntry = Pick<CanvasClipboard, "nodes" | "connections"> & {
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
};

type CanvasGenerationTerminalStatus = "completed" | "failed";

type CanvasGenerationPreviewRequest = {
    nodeId: string;
    mode: CanvasNodeGenerationMode;
    prompt: string;
};

const VIDEO_NODE_MAX_WIDTH = 420;
function remapCopiedPromptReferences(metadata: CanvasNodeData["metadata"], idMap: Map<string, string>) {
    if (!metadata) return undefined;
    const remap = (text?: string) => text?.replace(/@\[node:([^\]]+)\]/g, (token, id: string) => idMap.has(id) ? `@[node:${idMap.get(id)}]` : token);
    return { ...metadata, content: remap(metadata.content), prompt: remap(metadata.prompt), composerContent: remap(metadata.composerContent), groupId: metadata.groupId ? idMap.get(metadata.groupId) : undefined, videoRetry: undefined, comfyVideoJob: undefined };
}
const VIDEO_NODE_MAX_HEIGHT = 420;
// Stable empty reference array prevents `... || []` from invalidating CanvasNode's React.memo on every render.
const EMPTY_REFERENCES: CanvasResourceReference[] = [];
const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

function activeGenerationIds(projectId: string, tasks = useGenerationTaskStore.getState().tasks) {
    return new Set(tasks.filter((task) => task.projectId === projectId && (task.status === "queued" || task.status === "running"))
        .flatMap((task) => [task.runningNodeId, task.resultNodeId]));
}

function generationModeForNode(node?: CanvasNodeData): CanvasNodeGenerationMode {
    if (node?.metadata?.generationMode) return node.metadata.generationMode;
    if (node?.type === CanvasNodeType.Video) return "video";
    if (node?.type === CanvasNodeType.Audio) return "audio";
    if (node?.type === CanvasNodeType.Text) return "text";
    return "image";
}

export default function CanvasPage() {
    const [mounted, setMounted] = useState(false);
    const { id = "" } = useParams<{ id: string }>();

    useEffect(() => {
        setMounted(true);
    }, []);

    if (!mounted) return <CanvasRefreshShell />;

    return <InfiniteCanvasPage key={id} projectId={id} />;
}

// Port-kind compatibility, adapted from T8-penguin-canvas `portTypes`: media sources must feed a compatible target.
const CONNECTION_SOURCE_KINDS: Record<string, "image" | "video" | "audio" | "text"> = {
    [CanvasNodeType.Image]: "image",
    [CanvasNodeType.Video]: "video",
    [CanvasNodeType.Audio]: "audio",
    [CanvasNodeType.Text]: "text",
};
const CONNECTION_ACCEPTED_KINDS: Record<string, ReadonlyArray<"image" | "video" | "audio" | "text">> = {
    [CanvasNodeType.Image]: ["image", "text"],
    [CanvasNodeType.Video]: ["image", "video", "audio", "text"],
    [CanvasNodeType.Audio]: ["audio", "text"],
    // Text generation also accepts images as vision input (LLM image questions).
    [CanvasNodeType.Text]: ["text", "image"],
    [CanvasNodeType.Config]: ["image", "video", "audio", "text"],
};

function isConnectionKindCompatible(fromNode?: CanvasNodeData, toNode?: CanvasNodeData) {
    if (!fromNode || !toNode) return true;
    const accepted = CONNECTION_ACCEPTED_KINDS[String(toNode.type)];
    const sourceKind = CONNECTION_SOURCE_KINDS[String(fromNode.type)];
    // Unknown/plugin nodes and groups are not restricted.
    if (!accepted || !sourceKind) return true;
    return accepted.includes(sourceKind);
}

function InfiniteCanvasPage({ projectId }: { projectId: string }) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    // Subscribe to the registry version so plugin registration changes rerender the canvas.
    const nodeRegistryVersion = useNodeRegistryVersion((state) => state.version);
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const handledAssetIdRef = useRef("");
    const containerRef = useRef<HTMLDivElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const relinkInputRef = useRef<HTMLInputElement>(null);
    const relinkTargetRef = useRef<MissingCanvasMedia | null>(null);
    const uploadTargetRef = useRef<{ position?: Position; kind?: CanvasUploadKind } | null>(null);
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const historyRef = useRef<{ past: CanvasHistoryEntry[]; future: CanvasHistoryEntry[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistoryEntry | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    const didInitialCenterRef = useRef(false);
    const rafRef = useRef<number | null>(null);
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<{
        isDraggingNode: boolean;
        hasMoved: boolean;
        startX: number;
        startY: number;
        startK: number;
        initialSelectedNodes: { id: string; x: number; y: number }[];
    }>({
        isDraggingNode: false,
        hasMoved: false,
        startX: 0,
        startY: 0,
        startK: 1,
        initialSelectedNodes: [],
    });

    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const createProject = useCanvasStore((state) => state.createProject);
    const openProject = useCanvasStore((state) => state.openProject);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const renameProject = useCanvasStore((state) => state.renameProject);
    const deleteProjects = useCanvasStore((state) => state.deleteProjects);
    const beginGenerationTask = useGenerationTaskStore((state) => state.beginTask);
    const setGenerationTaskStatus = useGenerationTaskStore((state) => state.setTaskStatus);
    const currentProject = useCanvasStore((state) => state.projects.find((project) => project.id === projectId));
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [nodes, setNodes] = useState<CanvasNodeData[]>([]);
    const [connections, setConnections] = useState<CanvasConnection[]>([]);
    const [chatSessions, setChatSessions] = useState<CanvasAssistantSession[]>([]);
    const [activeChatId, setActiveChatId] = useState<string | null>(null);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [canvasTool, setCanvasTool] = useState<"select" | "pan">("select");
    const [size, setSize] = useState({ width: 1200, height: 720 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
    const [connectingParams, setConnectingParams] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [pendingConnectionCreate, setPendingConnectionCreate] = useState<PendingConnectionCreate | null>(null);
    const [mouseWorld, setMouseWorld] = useState<Position>({ x: 0, y: 0 });
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [nodeCreatePosition, setNodeCreatePosition] = useState<Position | null>(null);
    const [alignmentGuides, setAlignmentGuides] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] });
    const [historyNodeId, setHistoryNodeId] = useState<string | null>(null);
    const [canvasDiagnostics, setCanvasDiagnostics] = useState<CanvasDiagnostic[] | null>(null);
    const [radialMenu, setRadialMenu] = useState<{ x: number; y: number } | null>(null);
    const [compareImages, setCompareImages] = useState<[CompareImage, CompareImage] | null>(null);
    const [canvasShortcuts, setCanvasShortcuts] = useState<CanvasShortcutMap>(() => loadCanvasShortcuts());
    const [shortcutSettingsOpen, setShortcutSettingsOpen] = useState(false);
    const canvasShortcutsRef = useRef(canvasShortcuts);
    useEffect(() => {
        canvasShortcutsRef.current = canvasShortcuts;
    }, [canvasShortcuts]);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [isMiniMapOpen, setIsMiniMapOpen] = useState(false);
    const [backgroundMode, setBackgroundMode] = useState<CanvasBackgroundMode>("lines");
    const [showImageInfo, setShowImageInfo] = useState(false);
    const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [missingMediaOpen, setMissingMediaOpen] = useState(false);
    const [projectLoaded, setProjectLoaded] = useState(false);
    useLayoutEffect(() => {
        if (projectLoaded) return registerVideoDeliveryWriter(projectId, setNodes, setConnections);
    }, [projectId, projectLoaded]);
    const [toolbarNodeId, setToolbarNodeId] = useState<string | null>(null);
    const [nodeImageSettingsOpen, setNodeImageSettingsOpen] = useState(false);
    const [dialogNodeId, setDialogNodeId] = useState<string | null>(null);
    const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
    const [editRequestNonce, setEditRequestNonce] = useState(0);
    const [infoNodeId, setInfoNodeId] = useState<string | null>(null);
    const [pluginManagerOpen, setPluginManagerOpen] = useState(false);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    const [splitNodeId, setSplitNodeId] = useState<string | null>(null);
    const [upscaleNodeId, setUpscaleNodeId] = useState<string | null>(null);
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [generationPreview, setGenerationPreview] = useState<CanvasGenerationPreviewData | null>(null);
    const [generationPreviewRequest, setGenerationPreviewRequest] = useState<CanvasGenerationPreviewRequest | null>(null);
    const [titleEditing, setTitleEditing] = useState(false);
    const [titleDraft, setTitleDraft] = useState("");
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });
    const [expandedImageNodeId, setExpandedImageNodeId] = useState<string | null>(null);
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [isNodeResizing, setIsNodeResizing] = useState(false);
    const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);

    const nodesRef = useRef(nodes);
    const connectionsRef = useRef(connections);
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    const viewportRef = useRef(viewport);
    const focusAnimRef = useRef<number | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => Promise<void>) | null>(null);
    const connectingParamsRef = useRef(connectingParams);
    const connectionTargetNodeIdRef = useRef(connectionTargetNodeId);
    const selectionBoxRef = useRef(selectionBox);
    const pendingConnectionCreateRef = useRef(pendingConnectionCreate);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const generationTaskIdsRef = useRef(new Map<AbortController, string>());

    const createHistoryEntry = useCallback(
        (): CanvasHistoryEntry => ({
            nodes: nodesRef.current,
            connections: connectionsRef.current,
            chatSessions,
            activeChatId,
            backgroundMode,
            showImageInfo,
        }),
        [activeChatId, backgroundMode, chatSessions, showImageInfo],
    );


    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        const previous = generationRequestsRef.current.get(targetNodeId);
        if (previous?.controller !== controller) {
            previous?.controller.abort();
            if (previous && !Array.from(generationRequestsRef.current.values()).some((request) => request.targetNodeId !== targetNodeId && request.controller === previous.controller)) {
                const previousTaskId = generationTaskIdsRef.current.get(previous.controller);
                if (previousTaskId) { setGenerationTaskStatus(previousTaskId, "canceled"); forgetGenerationStop(previousTaskId); }
                generationTaskIdsRef.current.delete(previous.controller);
            }
        }
        generationRequestsRef.current.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller });
        if (!generationTaskIdsRef.current.has(controller)) {
            const originNode = nodesRef.current.find((node) => node.id === originNodeId);
            const taskId = beginGenerationTask({ projectId, runningNodeId: runningId, originNodeId, title: originNode?.title || t("canvas.taskCenter.untitled"), mode: generationModeForNode(originNode) });
            generationTaskIdsRef.current.set(controller, taskId);
            registerGenerationStop(taskId, () => {
                const ids = new Set(Array.from(generationRequestsRef.current.values()).filter((r) => r.controller === controller).map((r) => r.targetNodeId));
                controller.abort();
                deliverVideoNodes(projectId, (items) => items.map((node) => ids.has(node.id) && node.metadata?.status === NODE_STATUS_LOADING
                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, images: node.metadata.images?.map((image) => image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : image) } } : node));
            });
            queueMicrotask(() => {
                if (!controller.signal.aborted) setGenerationTaskStatus(taskId, "running");
            });
        }
        const taskId = generationTaskIdsRef.current.get(controller);
        if (taskId) useGenerationTaskStore.getState().setTaskOutput(taskId, targetNodeId);
        return controller;
    }, [beginGenerationTask, projectId, setGenerationTaskStatus, t]);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController, terminalStatus: CanvasGenerationTerminalStatus = "completed") => {
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller === controller) generationRequestsRef.current.delete(targetNodeId);
        if (Array.from(generationRequestsRef.current.values()).some((item) => item.controller === controller)) return;
        const taskId = generationTaskIdsRef.current.get(controller);
        if (!taskId) return;
        setGenerationTaskStatus(taskId, controller.signal.aborted ? "canceled" : terminalStatus);
        forgetGenerationStop(taskId);
        generationTaskIdsRef.current.delete(controller);
    }, [setGenerationTaskStatus]);

    const finishGenerationController = useCallback((controller: AbortController, terminalStatus: CanvasGenerationTerminalStatus = "completed") => {
        generationRequestsRef.current.forEach((request, targetNodeId) => {
            if (request.controller === controller) generationRequestsRef.current.delete(targetNodeId);
        });
        const taskId = generationTaskIdsRef.current.get(controller);
        if (!taskId) return;
        setGenerationTaskStatus(taskId, controller.signal.aborted ? "canceled" : terminalStatus);
        forgetGenerationStop(taskId);
        generationTaskIdsRef.current.delete(controller);
    }, [setGenerationTaskStatus]);

    const stopGenerationByRunningId = useCallback((runningId: string) => {
        const remote = useGenerationTaskStore.getState().tasks.filter((task) => task.projectId === projectId && (task.runningNodeId === runningId || task.resultNodeId === runningId) && (task.status === "queued" || task.status === "running"));
        for (const task of remote) stopRegisteredGeneration(task.id);
        const affectedNodeIds = new Set<string>();
        const affectedControllers = new Set<AbortController>();
        generationRequestsRef.current.forEach((request) => {
            if (request.runningNodeId !== runningId) return;
            request.controller.abort();
            affectedControllers.add(request.controller);
            generationRequestsRef.current.delete(request.targetNodeId);
            affectedNodeIds.add(request.targetNodeId);
            affectedNodeIds.add(request.originNodeId);
        });
        affectedControllers.forEach((controller) => {
            const taskId = generationTaskIdsRef.current.get(controller);
            if (taskId) { setGenerationTaskStatus(taskId, "canceled"); forgetGenerationStop(taskId); }
            generationTaskIdsRef.current.delete(controller);
        });
        setRunningNodeId((current) => (current === runningId ? null : current));
        if (!affectedNodeIds.size) return;
        setNodes((prev) =>
            prev.map((node) =>
                affectedNodeIds.has(node.id) && node.metadata?.status === NODE_STATUS_LOADING
                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined, images: node.metadata.images?.map((image) => (image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : image)) } }
                    : node,
            ),
        );
    }, [projectId, setGenerationTaskStatus, t]);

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

    useEffect(() => {
        if (!hydrated) return;
        setProjectLoaded(false);
        const project = openProject(projectId);
        if (!project) {
            navigate("/canvas", { replace: true });
            return;
        }

        let active = true;
        const restore = async () => {
            const activeIds = new Set(useGenerationTaskStore.getState().tasks.filter((task) => task.projectId === projectId && (task.status === "queued" || task.status === "running")).flatMap((task) => [task.originNodeId, task.runningNodeId, task.resultNodeId]));
            const restoredNodes = await hydrateCanvasImages(resetInterruptedGeneration(project.nodes).map((node, index) => activeIds.has(node.id) ? project.nodes[index] : node));
            const restoredSessions = await hydrateAssistantImages(project.chatSessions || []);
            if (!active) return;
            const latest = openProject(projectId);
            const initialById = new Map(project.nodes.map((node, index) => [node.id, { node, restored: restoredNodes[index] }]));
            const reconciledNodes = (latest ?? project).nodes.map((node) => {
                const original = initialById.get(node.id);
                return original?.node === node ? original.restored : node;
            });
            setNodes(reconciledNodes);
            setConnections((latest ?? project).connections);
            setChatSessions(restoredSessions);
            setActiveChatId(project.activeChatId || null);
            setBackgroundMode(project.backgroundMode);
            setShowImageInfo(project.showImageInfo || false);
            setViewport(project.viewport);
            historyRef.current = { past: [], future: [] };
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
            lastHistoryRef.current = {
                nodes: reconciledNodes,
                connections: (latest ?? project).connections,
                chatSessions: restoredSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            setHistoryState({ canUndo: false, canRedo: false });
            setProjectLoaded(true);
        };
        void restore();
        return () => { active = false; };
    }, [hydrated, navigate, openProject, projectId]);

    useEffect(() => {
        if (!projectLoaded || applyingHistoryRef.current || historyPausedRef.current) return;
        const next = createHistoryEntry();
        const previous = lastHistoryRef.current;
        if (
            previous?.nodes === next.nodes &&
            previous.connections === next.connections &&
            previous.chatSessions === next.chatSessions &&
            previous.activeChatId === next.activeChatId &&
            previous.backgroundMode === next.backgroundMode &&
            previous.showImageInfo === next.showImageInfo
        )
            return;

        if (historyCommitTimerRef.current) clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = setTimeout(() => {
            const current = createHistoryEntry();
            const last = lastHistoryRef.current;
            if (!last) return;
            historyRef.current.past = [...historyRef.current.past.slice(-199), last];
            historyRef.current.future = [];
            setHistoryState({ canUndo: true, canRedo: false });
            lastHistoryRef.current = current;
            historyCommitTimerRef.current = null;
        }, 180);

        return () => {
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
        };
    }, [activeChatId, backgroundMode, chatSessions, connections, createHistoryEntry, nodes, projectLoaded, showImageInfo, isNodeDragging]);

    useEffect(() => {
        if (!projectLoaded || isNodeDragging) return;
        updateProject(projectId, { nodes, connections, chatSessions, activeChatId, backgroundMode, showImageInfo });
    }, [activeChatId, backgroundMode, chatSessions, connections, nodes, projectId, projectLoaded, showImageInfo, updateProject, isNodeDragging]);

    useEffect(() => {
        if (!dialogNodeId) setNodeImageSettingsOpen(false);
    }, [dialogNodeId]);

    useEffect(() => {
        if (!projectLoaded) return;
        if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = setTimeout(() => {
            updateProject(projectId, { viewport: viewportRef.current });
            viewportSaveTimerRef.current = null;
        }, 500);
    }, [projectId, projectLoaded, updateProject, viewport]);
    useEffect(() => () => {
        if (!viewportSaveTimerRef.current) return;
        clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = null;
        updateProject(projectId, { viewport: viewportRef.current });
    }, [projectId, updateProject]);

    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        selectedNodeIdsRef.current = selectedNodeIds;
        viewportRef.current = viewport;
        connectingParamsRef.current = connectingParams;
        connectionTargetNodeIdRef.current = connectionTargetNodeId;
        pendingConnectionCreateRef.current = pendingConnectionCreate;
    }, [nodes, connections, selectedNodeIds, viewport, connectingParams, connectionTargetNodeId, pendingConnectionCreate]);

    useLayoutEffect(() => {
        selectionBoxRef.current = selectionBox;
    }, [selectionBox]);

    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;

        const updateSize = () => {
            const rect = el.getBoundingClientRect();
            setSize({ width: rect.width, height: rect.height });
            if (!didInitialCenterRef.current) {
                didInitialCenterRef.current = true;
                setViewport({ x: rect.width / 2, y: rect.height / 2, k: 1 });
            }
        };

        updateSize();
        const resizeObserver = new ResizeObserver(updateSize);
        resizeObserver.observe(el);
        return () => resizeObserver.disconnect();
    }, []);

    const screenToCanvas = useCallback((clientX: number, clientY: number) => {
        const rect = containerRef.current?.getBoundingClientRect();
        const currentViewport = viewportRef.current;
        const localX = clientX - (rect?.left || 0);
        const localY = clientY - (rect?.top || 0);

        return {
            x: (localX - currentViewport.x) / currentViewport.k,
            y: (localY - currentViewport.y) / currentViewport.k,
        };
    }, []);

    const getCanvasCenter = useCallback(() => {
        const rect = containerRef.current?.getBoundingClientRect();
        return screenToCanvas((rect?.left || 0) + (rect?.width || size.width) / 2, (rect?.top || 0) + (rect?.height || size.height) / 2);
    }, [screenToCanvas, size.height, size.width]);

    const setConnecting = useCallback((next: ConnectionHandle | null) => {
        connectingParamsRef.current = next;
        setConnectingParams(next);
        if (!next) {
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
        }
    }, []);

    const keepNodeToolbar = useCallback(
        (nodeId: string) => {
            if (nodeDraggingRef.current || nodeImageSettingsOpen || !selectedNodeIdsRef.current.has(nodeId)) return;
            setToolbarNodeId(nodeId);
        },
        [nodeImageSettingsOpen],
    );

    const hideNodeToolbar = useCallback(() => {}, []);

    const connectNodes = useCallback(
        (current: ConnectionHandle, targetNodeId: string) => {
            if (current.nodeId === targetNodeId) return;

            const connection = normalizeConnection(current.nodeId, targetNodeId, nodesRef.current, current.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const { fromNodeId, toNodeId } = connection;
            const fromNode = nodesRef.current.find((node) => node.id === fromNodeId);
            const toNode = nodesRef.current.find((node) => node.id === toNodeId);
            // Port-kind guard (adapted from T8 portTypes): audio/video sources must not feed image generation, etc.
            if (!isConnectionKindCompatible(fromNode, toNode)) {
                message.warning(t("canvas.incompatibleConnection"));
                return;
            }
            const exists = connectionsRef.current.some((conn) => conn.fromNodeId === fromNodeId && conn.toNodeId === toNodeId);
            if (!exists) {
                setConnections((prev) => [...prev, { id: `conn-${Date.now()}`, fromNodeId, toNodeId }]);
            }
            setContextMenu(null);
        },
        [message, t],
    );

    const createConnectedNode = useCallback(
        (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio, pending: PendingConnectionCreate) => {
            const metadata = type === CanvasNodeType.Config ? { model: effectiveConfig.imageModel || effectiveConfig.model, size: effectiveConfig.size, count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count) } : undefined;
            const newNode = createCanvasNode(type, pending.position, metadata);
            const connection = normalizeConnection(pending.connection.nodeId, newNode.id, [...nodesRef.current, newNode], pending.connection.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const allNodes = [...nodesRef.current, newNode];
            const fromNode = allNodes.find((node) => node.id === connection.fromNodeId);
            const toNode = allNodes.find((node) => node.id === connection.toNodeId);
            if (!isConnectionKindCompatible(fromNode, toNode)) {
                message.warning(t("canvas.incompatibleConnection"));
                return;
            }
            setNodes((prev) => [...prev, newNode]);
            setConnections((prev) => [...prev, { id: nanoid(), ...connection }]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio) setDialogNodeId(newNode.id);
            setPendingConnectionCreate(null);
            setConnecting(null);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, setConnecting, t],
    );

    const cancelPendingConnectionCreate = useCallback(() => {
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [setConnecting]);

    const getConnectionDropTarget = useCallback(
        (clientX: number, clientY: number, current: ConnectionHandle): ConnectionDropTarget => {
            const world = screenToCanvas(clientX, clientY);
            const scale = Math.max(viewportRef.current.k, 0.05);
            const padding = CONNECTION_NODE_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
            let isNearNode = false;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            [...nodesRef.current]
                .reverse()
                .forEach((node) => {
                    const anchor = getConnectionTargetAnchor(node, current);
                    const dx = world.x - anchor.x;
                    const dy = world.y - anchor.y;
                    const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                    const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                    const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

                    if (!hitsHandle && !hitsInside && !hitsExpanded) return;
                    isNearNode = true;
                    if (node.id === current.nodeId || !normalizeConnection(current.nodeId, node.id, nodesRef.current, current.handleType)) return;

                    const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                    if (priority < bestPriority) {
                        bestNodeId = node.id;
                        bestPriority = priority;
                    }
                });

            return { nodeId: bestNodeId, isNearNode };
        },
        [screenToCanvas],
    );

    const collapsedGroupIds = useMemo(() => new Set(nodes.filter((node) => node.type === CanvasNodeType.Group && node.metadata?.collapsed).map((node) => node.id)), [nodes]);

    const viewBounds = useMemo(() => {
        const padding = 280;
        const rect = containerRef.current?.getBoundingClientRect();
        const width = rect?.width || size.width;
        const height = rect?.height || size.height;
        const viewLeft = -viewport.x / viewport.k - padding;
        const viewTop = -viewport.y / viewport.k - padding;
        const viewRight = viewLeft + width / viewport.k + padding * 2;
        const viewBottom = viewTop + height / viewport.k + padding * 2;

        return { viewLeft, viewRight, viewTop, viewBottom };
    }, [size.height, size.width, viewport.k, viewport.x, viewport.y]);
    const visibleNodes = useMemo(() => nodes.filter((node) =>
        !(node.metadata?.groupId && collapsedGroupIds.has(node.metadata.groupId)) &&
        node.position.x + node.width > viewBounds.viewLeft && node.position.x < viewBounds.viewRight &&
        node.position.y + node.height > viewBounds.viewTop && node.position.y < viewBounds.viewBottom,
    ), [collapsedGroupIds, nodes, viewBounds]);

    const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
    // Cull only when the entire Bezier control hull is outside the padded view.
    const visibleConnections = useMemo(() => connections.filter((connection) => {
        const from = nodeById.get(connection.fromNodeId);
        const to = nodeById.get(connection.toNodeId);
        if (!from || !to) return false;
        const x = from.position.x + from.width;
        const y = from.position.y + from.height / 2;
        const end = to.position.x;
        const endY = to.position.y + to.height / 2;
        const bend = Math.max(Math.abs(x - end) / 2, 50);
        return Math.max(x + bend, end) >= viewBounds.viewLeft && Math.min(x, end - bend) <= viewBounds.viewRight &&
            Math.max(y, endY) >= viewBounds.viewTop && Math.min(y, endY) <= viewBounds.viewBottom;
    }), [connections, nodeById, viewBounds]);
    // The toolbar follows a single selected node selected by click, creation, marquee, or keyboard.
    // It stays hidden for multi-selection and while isNodeDragging is true.
    const singleSelectedNodeId = selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null;
    const toolbarNode = (toolbarNodeId ? nodeById.get(toolbarNodeId) || null : null) || (singleSelectedNodeId ? nodeById.get(singleSelectedNodeId) || null : null);
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const maskEditNode = maskEditNodeId ? nodeById.get(maskEditNodeId) || null : null;
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const upscaleNode = upscaleNodeId ? nodeById.get(upscaleNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const previewNode = previewNodeId ? nodeById.get(previewNodeId) || null : null;
    const hasMultipleSelectedNodes = selectedNodeIds.size > 1;
    const activeNodeId = hasMultipleSelectedNodes ? null : hoveredNodeId || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    const groupChildCountById = useMemo(() => {
        const map = new Map<string, number>();
        nodes.forEach((node) => {
            const groupId = node.metadata?.groupId;
            if (groupId) map.set(groupId, (map.get(groupId) || 0) + 1);
        });
        return map;
    }, [nodes]);
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();

        if (!activeNodeId) return { nodeIds, connectionIds };

        nodeIds.add(activeNodeId);
        connections.forEach((connection) => {
            if (connection.fromNodeId !== activeNodeId && connection.toNodeId !== activeNodeId) return;
            connectionIds.add(connection.id);
            nodeIds.add(connection.fromNodeId);
            nodeIds.add(connection.toNodeId);
        });

        return { nodeIds, connectionIds };
    }, [activeNodeId, connections]);

    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        nodes.forEach((node) => {
            if (node.type !== CanvasNodeType.Config) return;
            map.set(node.id, buildNodeGenerationInputs(node.id, nodes, connections));
        });
        return map;
    }, [connections, nodes]);
    const mentionReferencesByNodeId = useMemo(() => {
        const map = new Map<string, ReturnType<typeof buildNodeMentionReferences>>();
        nodes.forEach((node) => map.set(node.id, buildNodeMentionReferences(node, nodes, connections)));
        return map;
    }, [connections, nodes]);
    const referenceLabelsByConnectionId = useMemo(() => {
        const labels = new Map<string, string>();
        const targetNodeIds = new Set(connections.map((connection) => connection.toNodeId));
        targetNodeIds.forEach((nodeId) => buildReferenceConnectionLabels(nodeId, nodes, connections).forEach((label, connectionId) => labels.set(connectionId, label)));
        return labels;
    }, [connections, nodes]);
    const missingMedia = useMemo(() => findMissingCanvasMedia(nodes), [nodes]);
    const { applyOps } = useCanvasOps({
        projectId,
        title: currentProject?.title,
        nodesRef,
        connectionsRef,
        selectedNodeIdsRef,
        viewportRef,
        generateNodeRef,
        setNodes,
        setConnections,
        setSelectedNodeIds,
        setSelectedConnectionId,
        setViewport,
        setContextMenu,
    });

    const { pluginHost, renderPluginPanel, buildNodeToolbarItems } = usePluginHost({
        effectiveConfig,
        isAiConfigReady,
        openConfigDialog,
        theme,
        nodesRef,
        connectionsRef,
        viewportRef,
        setNodes,
        setDialogNodeId,
        applyOps,
    });
    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position) => {
            const targetPosition = position || getCanvasCenter();
            const configMetadata =
                type === CanvasNodeType.Config
                    ? {
                          model: effectiveConfig.imageModel || effectiveConfig.model,
                          size: effectiveConfig.size,
                          count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                      }
                    : undefined;
            const newNode = createCanvasNode(type, targetPosition, configMetadata);

            setNodes((prev) => [...prev, newNode]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            const definition = getNodeDefinition(type);
            // Display-only plugin nodes with hidePanel do not open a panel; custom Panels require autoOpenPanel on creation.
            // Plugin nodes declaring useBuiltinPanel open the built-in generation panel on creation, like image nodes.
            // Built-in image, video, and config nodes retain their existing open-on-create behavior.
            const wantsPanel = definition?.hidePanel
                ? false
                : definition?.Panel
                  ? Boolean(definition.autoOpenPanel)
                  : definition?.useBuiltinPanel
                    ? true
                    : isBuiltinType(type) && type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group;
            if (wantsPanel) setDialogNodeId(newNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, getCanvasCenter],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const allIds = new Set(ids);
            setNodes((prev) => {
                const next = prev.filter((node) => !allIds.has(node.id) || node.metadata?.locked);
                return next.map((node) => {
                    const groupId = node.metadata?.groupId;
                    if (groupId && allIds.has(groupId) && !node.metadata?.locked) return { ...node, metadata: { ...node.metadata, groupId: undefined } };
                    return node;
                });
            });
            const deletableIds = new Set(Array.from(allIds).filter((id) => !nodesRef.current.find((node) => node.id === id)?.metadata?.locked));
            setConnections((prev) => prev.filter((conn) => !deletableIds.has(conn.fromNodeId) && !deletableIds.has(conn.toNodeId)));
            setSelectedNodeIds(new Set());
            setSelectedConnectionId(null);
            setHoveredNodeId((current) => (current && allIds.has(current) ? null : current));
            setToolbarNodeId((current) => (current && allIds.has(current) ? null : current));
            setDialogNodeId((current) => (current && allIds.has(current) ? null : current));
            setEditingNodeId((current) => (current && allIds.has(current) ? null : current));
            setInfoNodeId((current) => (current && allIds.has(current) ? null : current));
            setCropNodeId((current) => (current && allIds.has(current) ? null : current));
            setMaskEditNodeId((current) => (current && allIds.has(current) ? null : current));
            setAngleNodeId((current) => (current && allIds.has(current) ? null : current));
            setPreviewNodeId((current) => (current && allIds.has(current) ? null : current));
            setRunningNodeId((current) => (current && allIds.has(current) ? null : current));
            setContextMenu((current) => (current?.type === "node" && allIds.has(current.nodeId) ? null : current));
        },
        [],
    );

    const deleteConnection = useCallback((connectionId: string) => {
        setConnections((prev) => prev.filter((conn) => conn.id !== connectionId));
        setSelectedConnectionId((current) => (current === connectionId ? null : current));
        setContextMenu((current) => (current?.type === "connection" && current.connectionId === connectionId ? null : current));
    }, []);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        setExpandedImageNodeId(null);
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setSelectionBox(null);
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
        setEditingNodeId(null);
    }, [cancelPendingConnectionCreate]);

    const clearCanvas = useCallback(() => {
        setNodes([]);
        setConnections([]);
        setInfoNodeId(null);
        setCropNodeId(null);
        setMaskEditNodeId(null);
        setAngleNodeId(null);
        setPreviewNodeId(null);
        setRunningNodeId(null);
        deselectCanvas();
        setClearConfirmOpen(false);
    }, [deselectCanvas]);

    const duplicateNode = useCallback((nodeId: string) => {
        const source = nodesRef.current.find((node) => node.id === nodeId);
        if (!source) return;

        const id = `${source.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const next: CanvasNodeData = {
            ...source,
            id,
            title: `${source.title} Copy`,
            position: { x: source.position.x + 36, y: source.position.y + 36 },
        };

        setNodes((prev) => [...prev, next]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        if (next.type !== CanvasNodeType.Group) setDialogNodeId(id);
    }, []);

    const copySelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const copiedNodes = nodesRef.current
            .filter((node) => selectedIds.has(node.id))
            .map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            }));

        if (!copiedNodes.length) return;

        clipboardRef.current = {
            nodes: copiedNodes,
            connections: connectionsRef.current.filter((connection) => selectedIds.has(connection.fromNodeId) && selectedIds.has(connection.toNodeId)).map((connection) => ({ ...connection })),
        };
    }, []);

    const pasteCopiedNodes = useCallback(() => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;

        const center = getCanvasCenter();
        const bounds = clipboard.nodes.reduce(
            (acc, node) => ({
                left: Math.min(acc.left, node.position.x),
                top: Math.min(acc.top, node.position.y),
                right: Math.max(acc.right, node.position.x + node.width),
                bottom: Math.max(acc.bottom, node.position.y + node.height),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const dx = center.x - (bounds.left + bounds.right) / 2;
        const dy = center.y - (bounds.top + bounds.bottom) / 2;
        const idMap = new Map<string, string>();
        const nextNodes = clipboard.nodes.map((node, index) => {
            const id = `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`;
            idMap.set(node.id, id);
            return {
                ...node,
                id,
                title: node.title.endsWith(" Copy") ? node.title : `${node.title} Copy`,
                position: {
                    x: node.position.x + dx,
                    y: node.position.y + dy,
                },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            };
        });

        const pastedNodes = nextNodes.map((node) => ({ ...node, metadata: remapCopiedPromptReferences(node.metadata, idMap) }));

        const nextConnections = clipboard.connections.flatMap((connection, index) => {
            const fromNodeId = idMap.get(connection.fromNodeId);
            const toNodeId = idMap.get(connection.toNodeId);
            if (!fromNodeId || !toNodeId) return [];
            return [
                {
                    ...connection,
                    id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
                    fromNodeId,
                    toNodeId,
                },
            ];
        });

        setNodes((prev) => [...prev, ...pastedNodes]);
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
        return true;
    }, [getCanvasCenter]);

    const resetViewport = useCallback(() => {
        setViewport({ x: size.width / 2, y: size.height / 2, k: 1 });
        setContextMenu(null);
    }, [size.height, size.width]);

    const focusNode = useCallback(
        (nodeId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            const worldX = node.position.x + node.width / 2;
            const worldY = node.position.y + node.height / 2;
            const k = Math.min(Math.max(Math.min((size.width * 0.6) / node.width, (size.height * 0.6) / node.height), 0.05), 1);
            const target = { x: size.width / 2 - worldX * k, y: size.height / 2 - worldY * k, k };
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionId(null);
            setContextMenu(null);

            if (focusAnimRef.current) cancelAnimationFrame(focusAnimRef.current);
            const start = { ...viewportRef.current };
            const duration = 450;
            const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
            let startTime: number | null = null;
            const step = (now: number) => {
                if (startTime === null) startTime = now;
                const progress = Math.min((now - startTime) / duration, 1);
                const t = easeOutCubic(progress);
                setViewport({ x: start.x + (target.x - start.x) * t, y: start.y + (target.y - start.y) * t, k: start.k + (target.k - start.k) * t });
                focusAnimRef.current = progress < 1 ? requestAnimationFrame(step) : null;
            };
            focusAnimRef.current = requestAnimationFrame(step);
        },
        [size.height, size.width],
    );

    const lastLinkedNode = useRef("");
    useEffect(() => {
        const nodeId = searchParams.get("nodeId") || "";
        if (!nodeId) lastLinkedNode.current = "";
        else if (projectLoaded && size.width > 0 && size.height > 0 && lastLinkedNode.current !== nodeId) {
            lastLinkedNode.current = nodeId;
            focusNode(nodeId);
        }
    }, [focusNode, projectLoaded, searchParams, size.height, size.width]);

    useEffect(() => () => void (focusAnimRef.current && cancelAnimationFrame(focusAnimRef.current)), []);

    const setZoomScale = useCallback(
        (scale: number) => {
            const nextScale = Math.min(Math.max(scale, 0.05), 5);
            setViewport((prev) => ({
                x: size.width / 2 - ((size.width / 2 - prev.x) / prev.k) * nextScale,
                y: size.height / 2 - ((size.height / 2 - prev.y) / prev.k) * nextScale,
                k: nextScale,
            }));
            setContextMenu(null);
        },
        [size.height, size.width],
    );

    const applyHistory = useCallback((entry: CanvasHistoryEntry) => {
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
        }
        applyingHistoryRef.current = true;
        const restored = resetInterruptedGeneration(entry.nodes);
        setNodes(restored);
        setConnections(entry.connections);
        setChatSessions(entry.chatSessions);
        setActiveChatId(entry.activeChatId);
        setBackgroundMode(entry.backgroundMode);
        setShowImageInfo(entry.showImageInfo);
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setTimeout(() => {
            lastHistoryRef.current = { ...entry, nodes: restored };
            applyingHistoryRef.current = false;
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        });
    }, []);

    const historyBlocked = useCallback(() => {
        const saving = Object.entries(useVideoDeliveries.getState()).some(([key, transfer]) =>
            transfer.status === "saving" && JSON.parse(key)[0] === projectId);
        if (!saving && !activeGenerationIds(projectId).size) return false;
        message.warning(t("canvas.historyBusy"));
        return true;
    }, [message, projectId, t]);

    const undoCanvas = useCallback(() => {
        if (historyBlocked()) return;
        const previous = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!previous || !current) return;
        historyRef.current.future.push(current);
        applyHistory(previous);
    }, [applyHistory, historyBlocked]);

    const redoCanvas = useCallback(() => {
        if (historyBlocked()) return;
        const next = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!next || !current) return;
        historyRef.current.past.push(current);
        applyHistory(next);
    }, [applyHistory, historyBlocked]);

    // Nudge selected (unlocked) nodes with the arrow keys.
    const moveSelectedNodesBy = useCallback((dx: number, dy: number) => {
        const ids = selectedNodeIdsRef.current;
        if (!ids.size) return;
        setNodes((prev) => prev.map((node) => (ids.has(node.id) && !node.metadata?.locked ? { ...node, position: { x: node.position.x + dx, y: node.position.y + dy } } : node)));
    }, []);

    // Align or evenly distribute selected nodes.
    const alignSelectedNodes = useCallback((mode: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom" | "distribute-h" | "distribute-v") => {
        const ids = selectedNodeIdsRef.current;
        if (ids.size < 2) return;
        setNodes((prev) => {
            const selected = prev.filter((node) => ids.has(node.id) && !node.metadata?.locked);
            if (selected.length < 2) return prev;
            const left = Math.min(...selected.map((node) => node.position.x));
            const right = Math.max(...selected.map((node) => node.position.x + node.width));
            const top = Math.min(...selected.map((node) => node.position.y));
            const bottom = Math.max(...selected.map((node) => node.position.y + node.height));
            const centerX = (left + right) / 2;
            const centerY = (top + bottom) / 2;
            const updates = new Map<string, Position>();
            if (mode === "distribute-h") {
                const ordered = [...selected].sort((a, b) => a.position.x - b.position.x);
                const totalWidth = ordered.reduce((sum, node) => sum + node.width, 0);
                const gap = (right - left - totalWidth) / (ordered.length - 1);
                let cursor = left;
                ordered.forEach((node) => {
                    updates.set(node.id, { x: cursor, y: node.position.y });
                    cursor += node.width + gap;
                });
            } else if (mode === "distribute-v") {
                const ordered = [...selected].sort((a, b) => a.position.y - b.position.y);
                const totalHeight = ordered.reduce((sum, node) => sum + node.height, 0);
                const gap = (bottom - top - totalHeight) / (ordered.length - 1);
                let cursor = top;
                ordered.forEach((node) => {
                    updates.set(node.id, { x: node.position.x, y: cursor });
                    cursor += node.height + gap;
                });
            } else {
                selected.forEach((node) => {
                    const x = mode === "left" ? left : mode === "hcenter" ? centerX - node.width / 2 : mode === "right" ? right - node.width : node.position.x;
                    const y = mode === "top" ? top : mode === "vcenter" ? centerY - node.height / 2 : mode === "bottom" ? bottom - node.height : node.position.y;
                    updates.set(node.id, { x, y });
                });
            }
            return prev.map((node) => {
                const position = updates.get(node.id);
                return position ? { ...node, position } : node;
            });
        });
    }, []);

    // Toggle the locked flag for the selected nodes.
    const toggleLockSelectedNodes = useCallback(() => {
        const ids = selectedNodeIdsRef.current;
        if (!ids.size) return;
        const current = nodesRef.current.filter((node) => ids.has(node.id));
        const nextLocked = !current.every((node) => node.metadata?.locked);
        setNodes((prev) => prev.map((node) => (ids.has(node.id) ? { ...node, metadata: { ...node.metadata, locked: nextLocked } } : node)));
        setContextMenu(null);
    }, []);

    // Collapse or expand a group node, hiding its child nodes.
    const toggleGroupCollapsed = useCallback((groupId: string) => {
        setNodes((prev) => prev.map((node) => (node.id === groupId ? { ...node, metadata: { ...node.metadata, collapsed: !node.metadata?.collapsed } } : node)));
    }, []);

    const arrangeSelectedNodes = useCallback(() => {
        const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked);
        if (selected.length < 2) return;
        const gap = 48;
        const columns = Math.max(1, Math.ceil(Math.sqrt(selected.length)));
        const sorted = [...selected].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        const cellWidth = Math.max(...sorted.map((node) => node.width)) + gap;
        const cellHeight = Math.max(...sorted.map((node) => node.height)) + gap;
        const originX = Math.min(...sorted.map((node) => node.position.x));
        const originY = Math.min(...sorted.map((node) => node.position.y));
        const positions = new Map(sorted.map((node, index) => [node.id, { x: originX + (index % columns) * cellWidth, y: originY + Math.floor(index / columns) * cellHeight }]));
        setNodes((prev) => prev.map((node) => (positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node)));
    }, []);

    const restoreHistoryItem = useCallback(
        (item: CanvasNodeHistoryItem) => {
            if (!historyNodeId) return;
            if (useVideoDeliveries.getState()[videoDeliveryKey(projectId, historyNodeId)]?.status === "saving" || activeGenerationIds(projectId).has(historyNodeId)) return;
            clearFailedVideoDelivery(projectId, historyNodeId);
            setNodes((prev) =>
                prev.map((node) => {
                    if (node.id !== historyNodeId) return node;
                    if (node.type === CanvasNodeType.Video) {
                        if (!item.content || node.metadata?.status === NODE_STATUS_LOADING) return node;
                        return restoreVideoVersion(node, item);
                    }
                    const current = node.metadata?.content;
                    return {
                        ...node,
                        metadata: {
                            ...node.metadata,
                            content: item.content,
                            storageKey: item.storageKey,
                            mimeType: item.mimeType,
                            history: [
                                ...(current ? [{ content: current, storageKey: node.metadata?.storageKey, mimeType: node.metadata?.mimeType, createdAt: new Date().toISOString() }] : []),
                                ...(node.metadata?.history || []).filter((entry) => entry !== item),
                            ].slice(-8),
                        },
                    };
                }),
            );
        },
        [historyNodeId, projectId],
    );

    const createAndOpenProject = useCallback(() => {
        const id = createProject(t("canvas.defaultTitle", { count: useCanvasStore.getState().projects.length + 1 }));
        navigate(`/canvas/${id}`);
    }, [createProject, navigate, t]);

    const deleteCurrentProject = useCallback(() => {
        deleteProjects([projectId]);
        navigate("/canvas");
    }, [deleteProjects, navigate, projectId]);

    const exportCurrentProject = useCallback(async () => {
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) return message.error(t("canvas.projectPage.notFound"));
        const hide = message.loading(t("canvas.projectPage.exporting"), 0);
        try {
            await exportCanvasProjects([project], project.title || t("canvas.title"));
            message.success(t("canvas.projectPage.exported"));
        } catch (error) {
            console.error(error);
            message.error(t("canvas.sidePanel.exportFailed"));
        } finally {
            hide();
        }
    }, [message, projectId, t]);

    // Export the visible canvas as a PNG image.
    const exportCanvasImage = useCallback(async () => {
        const element = containerRef.current;
        if (!element) return;
        const hide = message.loading(t("canvas.exportingImage"), 0);
        try {
            const { default: html2canvas } = await import("html2canvas");
            const canvas = await html2canvas(element, { backgroundColor: theme.canvas.background, scale: 2, useCORS: true, logging: false });
            canvas.toBlob((blob) => {
                if (blob) saveAs(blob, `${currentProject?.title || "canvas"}.png`);
            }, "image/png");
            message.success(t("canvas.exportedImage"));
        } catch (error) {
            console.error(error);
            message.error(t("canvas.exportImageFailed"));
        } finally {
            hide();
        }
    }, [currentProject?.title, message, t, theme.canvas.background]);

    // Notify the browser when a generation task finishes while the page is in the background.
    const generationTasks = useGenerationTaskStore((state) => state.tasks);
    const activeVideoIds = useMemo(() => activeGenerationIds(projectId, generationTasks), [generationTasks, projectId]);
    const generationTasksRef = useRef(generationTasks);
    useEffect(() => {
        const previous = generationTasksRef.current;
        generationTasksRef.current = generationTasks;
        generationTasks.forEach((task) => {
            if (task.projectId !== projectId) return;
            const before = previous.find((item) => item.id === task.id);
            const wasActive = before && (before.status === "queued" || before.status === "running");
            if (!wasActive) return;
            if (task.status === "completed") notifyGeneration(t("canvas.generationComplete"), task.title);
            else if (task.status === "failed") notifyGeneration(t("canvas.projectPage.generationFailed"), task.title);
        });
    }, [generationTasks, projectId, t]);

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            setContextMenu(null);
            setNodeCreatePosition(null);
            setExpandedImageNodeId(null);
            setHoveredNodeId(null);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            setEditingNodeId(null);
            if (pendingConnectionCreateRef.current) cancelPendingConnectionCreate();
            if (event.button !== 0) return;

            const world = screenToCanvas(event.clientX, event.clientY);
            const nextSelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                additive: event.shiftKey,
                initialSelectedNodeIds: event.shiftKey ? Array.from(selectedNodeIdsRef.current) : [],
            };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            if (!event.shiftKey) {
                setSelectedNodeIds(new Set());
            }

            setSelectedConnectionId(null);
        },
        [cancelPendingConnectionCreate, screenToCanvas],
    );

    // Selection-only logic shared by the bubbling drag entry point and outer capture handler.
    // Returns the single target ID after the click, or null for multi-selection or deselection, to sync the toolbar.
    const selectNodeByEvent = useCallback((event: Pick<ReactMouseEvent, "shiftKey" | "metaKey" | "ctrlKey">, nodeId: string) => {
        const nextSelected = new Set(selectedNodeIdsRef.current);
        if (event.shiftKey || event.metaKey || event.ctrlKey) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        } else if (!nextSelected.has(nodeId)) {
            nextSelected.clear();
            nextSelected.add(nodeId);
        }
        setSelectedNodeIds(nextSelected);
        const soloId = nextSelected.size === 1 && nextSelected.has(nodeId) ? nodeId : null;
        setToolbarNodeId(soloId);
        return { nextSelected, soloId };
    }, []);

    // Capture-phase selection lets any inner element, including textarea or iframe, select the node and show its toolbar.
    // It only selects; body onMouseDown still starts dragging, so text selection inside editors does not drag the node.
    // Cache the capture result for the following bubbling drag handler to avoid applying shift-selection twice.
    const pendingSelectionRef = useRef<Set<string> | null>(null);
    const handleNodeSelectCapture = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            setContextMenu(null);
            setHoveredNodeId(null);
            setSelectedConnectionId(null);
            const { nextSelected } = selectNodeByEvent(event, nodeId);
            pendingSelectionRef.current = nextSelected;
        },
        [selectNodeByEvent],
    );

    const handleNodeMouseDown = useCallback((event: ReactMouseEvent, nodeId: string) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        if (nodesRef.current.find((node) => node.id === nodeId)?.metadata?.locked) return;
        // Capture already selected the node; this only starts dragging, with a fallback selection if capture did not run.
        const currentNodes = nodesRef.current;
        const nextSelected = pendingSelectionRef.current ?? selectNodeByEvent(event, nodeId).nextSelected;
        pendingSelectionRef.current = null;
        const dragIds = new Set(nextSelected);
        currentNodes.forEach((node) => {
            if (!nextSelected.has(node.id)) return;
            if (node.type === CanvasNodeType.Group) {
                currentNodes.forEach((child) => {
                    if (child.metadata?.groupId === node.id) dragIds.add(child.id);
                });
            }
        });
        dragRef.current = {
            isDraggingNode: true,
            hasMoved: false,
            startX: event.clientX,
            startY: event.clientY,
            startK: viewportRef.current.k,
            initialSelectedNodes: currentNodes.filter((node) => dragIds.has(node.id)).map((node) => ({ id: node.id, x: node.position.x, y: node.position.y })),
        };
        historyPausedRef.current = true;
        nodeDraggingRef.current = true;
        setIsNodeDragging(true);
    }, []);

    const finishNodeDrag = useCallback((clientX?: number, clientY?: number) => {
        if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        setAlignmentGuides({ x: [], y: [] });
        if (!dragRef.current.isDraggingNode) return;

        const wasClick = !dragRef.current.hasMoved && dragRef.current.initialSelectedNodes.length === 1;
        const clickedNodeId = dragRef.current.initialSelectedNodes[0]?.id;
        const currentViewport = viewportRef.current;
        // Keep the scale captured at drag start so zooming mid-drag does not make the nodes jump.
        const dragK = dragRef.current.startK || currentViewport.k;
        const dx = clientX == null ? 0 : (clientX - dragRef.current.startX) / dragK;
        const dy = clientY == null ? 0 : (clientY - dragRef.current.startY) / dragK;
        const initialPositions = dragRef.current.initialSelectedNodes;

        historyPausedRef.current = false;
        nodeDraggingRef.current = false;
        setIsNodeDragging(false);
        setDropTargetGroupId(null);
        if (dragRef.current.hasMoved && clientX != null && clientY != null) {
            const movedIds = new Set(initialPositions.map((item) => item.id));
            setNodes((prev) => {
                const moved = prev.map((node) => {
                    const initial = initialPositions.find((item) => item.id === node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetGroup = findGroupDropTarget(movedIds, moved);
                if (targetGroup) return snapNodesIntoGroup(movedIds, moved, targetGroup);
                return moved.map((node) => {
                    if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
                    const groupId = findContainingGroupId(node, moved);
                    if (node.metadata?.groupId === groupId) return node;
                    return { ...node, metadata: { ...node.metadata, groupId } };
                });
            });
        }

        dragRef.current.isDraggingNode = false;
        dragRef.current.hasMoved = false;
        dragRef.current.initialSelectedNodes = [];
        if (wasClick && clickedNodeId) {
            const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
            const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
            if (clickedNode?.type === CanvasNodeType.Text) {
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedDefinition?.hidePanel) {
                // Clicking a display-only plugin node selects it without opening a lower panel.
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedNode?.type !== CanvasNodeType.Group) {
                setDialogNodeId(clickedNodeId);
            }
        }
    }, []);

    const handleGlobalMouseMove = useCallback(
        (event: MouseEvent) => {
            const currentViewport = viewportRef.current;

            if (dragRef.current.isDraggingNode) {
                const dragK = dragRef.current.startK || currentViewport.k;
                const dx = (event.clientX - dragRef.current.startX) / dragK;
                const dy = (event.clientY - dragRef.current.startY) / dragK;
                const initialPositions = dragRef.current.initialSelectedNodes;
                if (Math.abs(event.clientX - dragRef.current.startX) > 3 || Math.abs(event.clientY - dragRef.current.startY) > 3) {
                    dragRef.current.hasMoved = true;
                }

                const movedIds = new Set(initialPositions.map((item) => item.id));
                const previewNodes = nodesRef.current.map((node) => {
                    const initial = initialPositions.find((item) => item.id === node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                // Snap to nearby node edges/centers and show alignment guides; hold Alt to disable snapping.
                const snap = event.altKey ? { dx, dy, guidesX: [] as number[], guidesY: [] as number[] } : computeAlignmentSnap(previewNodes, movedIds, dx, dy, 6 / currentViewport.k);
                setAlignmentGuides({ x: snap.guidesX, y: snap.guidesY });
                setDropTargetGroupId(findGroupDropTarget(movedIds, previewNodes)?.id || null);

                if (rafRef.current) cancelAnimationFrame(rafRef.current);
                rafRef.current = requestAnimationFrame(() => {
                    setNodes((prev) =>
                        prev.map((node) => {
                            const initial = initialPositions.find((item) => item.id === node.id);
                            return initial ? { ...node, position: { x: initial.x + snap.dx, y: initial.y + snap.dy } } : node;
                        }),
                    );
                    rafRef.current = null;
                });
                return;
            }

            if (connectingParamsRef.current && !pendingConnectionCreateRef.current) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, connectingParamsRef.current);
                connectionTargetNodeIdRef.current = dropTarget.nodeId;
                setConnectionTargetNodeId(dropTarget.nodeId);
                setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            }
        },
        [finishNodeDrag, getConnectionDropTarget, screenToCanvas],
    );

    const handleGlobalPointerMove = useCallback(
        (event: PointerEvent) => {
            const currentSelection = selectionBoxRef.current;
            if (!currentSelection) return;

            if (event.buttons === 0) {
                selectionBoxRef.current = null;
                setSelectionBox(null);
                return;
            }

            const world = screenToCanvas(event.clientX, event.clientY);
            const rectX = Math.min(currentSelection.startWorldX, world.x);
            const rectY = Math.min(currentSelection.startWorldY, world.y);
            const rectW = Math.abs(world.x - currentSelection.startWorldX);
            const rectH = Math.abs(world.y - currentSelection.startWorldY);
            const nextSelected = new Set<string>(currentSelection.additive ? currentSelection.initialSelectedNodeIds : []);

            nodesRef.current
                .forEach((node) => {
                    const intersects = rectX < node.position.x + node.width && rectX + rectW > node.position.x && rectY < node.position.y + node.height && rectY + rectH > node.position.y;

                    if (intersects) nextSelected.add(node.id);
                });

            const nextSelectionBox = { ...currentSelection, currentWorldX: world.x, currentWorldY: world.y };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            setSelectedNodeIds(nextSelected);
        },
        [screenToCanvas],
    );

    const handleGlobalMouseUp = useCallback(
        (event: MouseEvent) => {
            finishNodeDrag(event.clientX, event.clientY);

            selectionBoxRef.current = null;
            setSelectionBox(null);

            if (pendingConnectionCreateRef.current) return;

            const currentConnection = connectingParamsRef.current;
            if (currentConnection) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, currentConnection);
                if (dropTarget.nodeId) {
                    connectNodes(currentConnection, dropTarget.nodeId);
                    setConnecting(null);
                } else if (dropTarget.isNearNode) {
                    setConnecting(null);
                } else {
                    setMouseWorld(screenToCanvas(event.clientX, event.clientY));
                    setPendingConnectionCreate({ connection: currentConnection, position: screenToCanvas(event.clientX, event.clientY) });
                }
            }
        },
        [connectNodes, finishNodeDrag, getConnectionDropTarget, screenToCanvas, setConnecting],
    );

    useEffect(() => {
        const handlePointerUp = (event: PointerEvent) => {
            finishNodeDrag(event.clientX, event.clientY);
            // Pointer events keep firing with pointer capture even outside the window; always clear the marquee here.
            selectionBoxRef.current = null;
            setSelectionBox(null);
        };
        const cancelNodeDrag = () => finishNodeDrag();
        // Releasing the mouse outside the window never sends a mouseup here, so end drags/marquee when the pointer leaves.
        const handleWindowMouseOut = (event: MouseEvent) => {
            if (event.relatedTarget) return;
            if (dragRef.current.isDraggingNode) finishNodeDrag();
            if (selectionBoxRef.current) {
                selectionBoxRef.current = null;
                setSelectionBox(null);
            }
        };
        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("mouseup", handleGlobalMouseUp);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", cancelNodeDrag);
        window.addEventListener("blur", cancelNodeDrag);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        window.addEventListener("mouseout", handleWindowMouseOut);
        return () => {
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("mouseup", handleGlobalMouseUp);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", cancelNodeDrag);
            window.removeEventListener("blur", cancelNodeDrag);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
            window.removeEventListener("mouseout", handleWindowMouseOut);
        };
    }, [finishNodeDrag, handleGlobalMouseMove, handleGlobalMouseUp, handleGlobalPointerMove]);

    const createImageFileNode = useCallback(async (file: File, position: Position) => {
        const image = await uploadImage(file);
        void archiveCanvasUpload(file, {
            kind: "image",
            title: file.name,
            coverUrl: image.url,
            tags: [],
            source: "Canvas",
            data: { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType },
        });
        const size = fitNodeSize(image.width, image.height);
        const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newNode: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: file.name,
            position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
            width: size.width,
            height: size.height,
            metadata: imageMetadata(image),
        };

        setNodes((prev) => [...prev, newNode]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, []);

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video");
        void archiveCanvasUpload(file, {
            kind: "video",
            title: file.name,
            coverUrl: "",
            tags: [],
            source: "Canvas",
            data: { url: video.url, storageKey: video.storageKey, width: video.width || 0, height: video.height || 0, bytes: video.bytes, mimeType: video.mimeType },
        });
        const size = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Video,
                title: file.name,
                position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
                width: size.width,
                height: size.height,
                metadata: videoMetadata(video),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, []);

    const createAudioFileNode = useCallback(async (file: File, position: Position) => {
        const audio = await uploadMediaFile(file, "audio");
        void archiveCanvasUpload(file, {
            kind: "audio",
            title: file.name,
            coverUrl: "",
            tags: [],
            source: "Canvas",
            data: { url: audio.url, storageKey: audio.storageKey, bytes: audio.bytes, mimeType: audio.mimeType, durationMs: audio.durationMs },
        });
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
        const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Audio,
                title: file.name,
                position: { x: position.x - spec.width / 2, y: position.y - spec.height / 2 },
                width: spec.width,
                height: spec.height,
                metadata: audioMetadata(audio),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, []);

    const createTextNodeFromClipboard = useCallback(
        (text: string) => {
            const trimmed = text.trim();
            if (!trimmed) return false;

            const node = {
                ...createCanvasNode(CanvasNodeType.Text, getCanvasCenter(), { content: trimmed, status: NODE_STATUS_SUCCESS }),
                title: trimmed.slice(0, 32) || t("canvas.projectPage.clipboardText"),
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
            setContextMenu(null);
            setDialogNodeId(node.id);
            return true;
        },
        [getCanvasCenter, t],
    );

    const pasteSystemClipboard = useCallback(async () => {
        if (!navigator.clipboard) return;

        const items = await navigator.clipboard.read();
        const imageItem = items.find((item) => item.types.some((type) => type.startsWith("image/")));
        if (imageItem) {
            const imageType = imageItem.types.find((type) => type.startsWith("image/"));
            if (!imageType) return;
            const blob = await imageItem.getType(imageType);
            const file = new File([blob], "clipboard-image.png", { type: imageType });
            void createImageFileNode(file, getCanvasCenter());
            message.success(t("canvas.projectPage.clipboardImageAdded"));
            return;
        }

        const text = await navigator.clipboard.readText();
        if (createTextNodeFromClipboard(text)) message.success(t("canvas.projectPage.clipboardTextAdded"));
    }, [createImageFileNode, createTextNodeFromClipboard, getCanvasCenter, message, t]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (document.fullscreenElement || event.target instanceof HTMLMediaElement) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,select,[contenteditable='true'],[data-canvas-shortcuts-ignore],.ant-modal,.ant-drawer,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown")) return;

            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;
            const shortcuts = canvasShortcutsRef.current;

            if (isModifierShortcut && key === "c" && window.getSelection()?.toString()) return;

            if (matchesShortcut(event, shortcuts.undo)) {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }

            if (matchesShortcut(event, shortcuts.redo)) {
                event.preventDefault();
                redoCanvas();
                return;
            }

            if (matchesShortcut(event, shortcuts.selectAll)) {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionId(null);
                setContextMenu(null);
                setSelectionBox(null);
                return;
            }

            if (matchesShortcut(event, shortcuts.copy)) {
                event.preventDefault();
                copySelectedNodes();
                return;
            }

            if (matchesShortcut(event, shortcuts.paste)) {
                event.preventDefault();
                if (!pasteCopiedNodes()) void pasteSystemClipboard();
                return;
            }

            if (matchesShortcut(event, shortcuts.delete)) {
                if (selectedNodeIdsRef.current.size) {
                    event.preventDefault();
                    deleteNodes(new Set(selectedNodeIdsRef.current));
                } else if (selectedConnectionId) {
                    event.preventDefault();
                    deleteConnection(selectedConnectionId);
                }
            }

            if (!isModifierShortcut && !event.altKey && (key === "arrowleft" || key === "arrowright" || key === "arrowup" || key === "arrowdown")) {
                if (!selectedNodeIdsRef.current.size) return;
                event.preventDefault();
                const step = event.shiftKey ? 10 : 1;
                const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
                const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
                moveSelectedNodesBy(dx, dy);
                return;
            }

            if (event.key === "Escape") {
                setSelectedNodeIds(new Set());
                setSelectedConnectionId(null);
                setContextMenu(null);
                setNodeCreatePosition(null);
                setSelectionBox(null);
                setConnecting(null);
                setHoveredNodeId(null);
                setToolbarNodeId(null);
                setDialogNodeId(null);
                setEditingNodeId(null);
                setInfoNodeId(null);
                setCropNodeId(null);
                setMaskEditNodeId(null);
                setPendingConnectionCreate(null);
            }
        };

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [copySelectedNodes, deleteConnection, deleteNodes, moveSelectedNodesBy, pasteCopiedNodes, pasteSystemClipboard, redoCanvas, selectedConnectionId, setConnecting, undoCanvas]);

    const handleConnectStart = useCallback(
        (event: ReactMouseEvent, nodeId: string, handleType: "source" | "target") => {
            if (event.button !== 0) return;
            event.stopPropagation();
            setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            setConnecting({ nodeId, handleType });
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
            setSelectedConnectionId(null);
        },
        [screenToCanvas, setConnecting],
    );

    const handleNodeResize = useCallback((nodeId: string, width: number, height: number, position?: Position) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId && !node.metadata?.locked ? { ...node, width, height, position: position || node.position } : node)));
    }, []);

    const handleNodeResizeStart = useCallback(() => {
        setIsNodeResizing(true);
        setExpandedImageNodeId(null);
    }, []);
    const handleNodeResizeEnd = useCallback(() => setIsNodeResizing(false), []);

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if (freeResize || node.type !== CanvasNodeType.Image) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, []);

    const handleNodeContentChange = useCallback((nodeId: string, content: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, content } } : node)));
    }, []);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, title } : node)));
    }, []);

    const toggleBatchExpanded = useCallback((nodeId: string) => {
        setExpandedImageNodeId((current) => (current === nodeId ? null : nodeId));
    }, []);

    const setBatchPrimary = useCallback((nodeId: string, imageId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const image = node.metadata?.images?.find((item) => item.id === imageId);
                if (!image?.content) return node;
                const edge = Math.max(node.width, node.height);
                const size = node.metadata?.freeResize ? { width: node.width, height: node.height } : fitNodeSize(image.naturalWidth, image.naturalHeight, edge, edge);
                return {
                    ...node,
                    position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 },
                    ...size,
                    metadata: {
                        ...node.metadata,
                        content: image.content,
                        storageKey: image.storageKey,
                        naturalWidth: image.naturalWidth,
                        naturalHeight: image.naturalHeight,
                        bytes: image.bytes,
                        mimeType: image.mimeType,
                        primaryImageId: image.id,
                    },
                };
            }),
        );
    }, []);

    const duplicateBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content) return;
        const id = nanoid();
        const edge = Math.max(node.width, node.height);
        const size = fitNodeSize(image.naturalWidth, image.naturalHeight, edge, edge);
        const copy: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: node.title,
            position: { x: node.position.x + node.width * 2 + 96, y: node.position.y + node.height / 2 - size.height / 2 },
            ...size,
            metadata: {
                content: image.content,
                storageKey: image.storageKey,
                naturalWidth: image.naturalWidth,
                naturalHeight: image.naturalHeight,
                bytes: image.bytes,
                mimeType: image.mimeType,
                status: NODE_STATUS_SUCCESS,
                prompt: node.metadata?.prompt,
                generationType: node.metadata?.generationType,
                model: node.metadata?.model,
                size: node.metadata?.size,
                quality: node.metadata?.quality,
                background: node.metadata?.background,
                references: node.metadata?.references,
            },
        };
        setNodes((prev) => [...prev, copy]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const openTextEditor = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Text) return;
        setSelectedNodeIds(new Set([node.id]));
        setSelectedConnectionId(null);
        setDialogNodeId(node.id);
        setEditingNodeId(node.id);
        setEditRequestNonce((value) => value + 1);
    }, []);

    const handleNodePromptChange = useCallback((nodeId: string, prompt: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt } } : node)));
    }, []);

    const handleConfigNodeChange = useCallback((nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node)));
    }, []);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        if (useVideoDeliveries.getState()[videoDeliveryKey(projectId, node.id)]) return void message.warning(t("canvas.videoNotSaved"));
        if ((node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) || !node.metadata?.content) return;
        saveAs(node.metadata.content, `canvas-${node.type}-${node.id}.${node.type === CanvasNodeType.Video ? "mp4" : node.type === CanvasNodeType.Audio ? audioExtension(node.metadata.mimeType) : imageExtension(node.metadata.content)}`);
    }, [message, projectId, t]);

    const downloadBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content) return;
        saveAs(image.content, `canvas-image-${node.id}-${image.id}.${imageExtension(image.content)}`);
    }, []);

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (useVideoDeliveries.getState()[videoDeliveryKey(projectId, node.id)]) return void message.warning(t("canvas.videoNotSaved"));
            const storageKey = node.metadata?.storageKey;
            if (storageKey && useAssetStore.getState().assets.some((item) => "storageKey" in item.data && item.data.storageKey === storageKey)) {
                message.info(t("canvas.projectPage.assetExists"));
                return;
            }
            if (node.type === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error(t("canvas.projectPage.noTextToSave"));
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasText"), coverUrl: "", tags: [], source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id, projectId } });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Audio) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noAudioToSave"));
                addAsset({
                    kind: "audio",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasAudio"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "audio/mpeg", durationMs: node.metadata.durationMs },
                    metadata: { source: "canvas", nodeId: node.id, projectId, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noVideoToSave"));
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasVideo"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, projectId, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (!node.metadata?.content) return message.error(t("canvas.projectPage.noImageToSave"));
            const dataUrl = node.metadata.storageKey ? "" : node.metadata.content;
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasImage"),
                coverUrl: node.metadata.content,
                tags: [],
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: node.metadata.storageKey,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    bytes: node.metadata.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: node.metadata.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, projectId, prompt: node.metadata?.prompt },
            });
            message.success(t("common.addedToAssets"));
        },
        [addAsset, message, t, projectId],
    );

    const createImageReversePromptNodes = useCallback(
        (node: CanvasNodeData) => {
            if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                message.warning(t("canvas.projectPage.emptyReverse"));
                return;
            }

            const gap = 96;
            const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
            const configSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
            const centerY = node.position.y + node.height / 2;
            const textNode = {
                ...createCanvasNode(CanvasNodeType.Text, { x: node.position.x + node.width + gap + textSpec.width / 2, y: centerY }, { content: t("canvas.projectPage.reversePreset"), prompt: t("canvas.projectPage.reversePreset"), status: NODE_STATUS_SUCCESS, fontSize: 14 }),
                title: t("canvas.projectPage.reverseTitle"),
            };
            const configNode = {
                ...createCanvasNode(
                    CanvasNodeType.Config,
                    { x: textNode.position.x + textNode.width + gap + configSpec.width / 2, y: centerY },
                    {
                        generationMode: "text",
                        model: effectiveConfig.textModel || effectiveConfig.model || defaultConfig.textModel,
                        count: 1,
                        composerContent: t("canvas.reverseComposer", { imageId: node.id, textId: textNode.id }),
                    },
                ),
                title: t("canvas.projectPage.reverseConfigTitle"),
            };

            setNodes((prev) => [...prev, textNode, configNode]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: configNode.id }, { id: nanoid(), fromNodeId: textNode.id, toNodeId: configNode.id }]);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
            setContextMenu(null);
        },
        [effectiveConfig.model, effectiveConfig.textModel, message, t],
    );

    const cropImageNode = useCallback(async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
        if (!node.metadata?.content) return;
        const cropped = await cropDataUrl(node.metadata.content, crop);
        const image = await uploadImage(cropped);
        const width = Math.min(node.width, Math.max(220, image.width));
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Cropped Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width,
            height: width * (image.height / image.width),
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
        setCropNodeId(null);
    }, []);

    const splitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
            if (!node.metadata?.content) return;
            setSplitNodeId(null);
            const pieces = await splitDataUrl(node.metadata.content, params);
            const gap = 16;
            const cellWidth = node.width / params.columns;
            const cellHeight = node.height / params.rows;
            const startX = node.position.x + node.width + 96;
            const startY = node.position.y;
            const childNodes = await Promise.all(
                pieces.map(async (piece) => {
                    const image = await uploadImage(piece.dataUrl);
                    const id = nanoid();
                    return {
                        id,
                        type: CanvasNodeType.Image,
                        title: t("canvas.projectPage.splitTitle", { name: node.title || t("assets.kinds.image"), row: piece.row + 1, column: piece.column + 1 }),
                        position: { x: startX + piece.column * (cellWidth + gap), y: startY + piece.row * (cellHeight + gap) },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            prompt: node.metadata?.prompt,
                        },
                    } satisfies CanvasNodeData;
                }),
            );
            setNodes((prev) => [...prev, ...childNodes]);
            setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }))]);
            setSelectedNodeIds(new Set(childNodes.map((child) => child.id)));
            setSelectedConnectionId(null);
            setDialogNodeId(null);
            message.success(t("canvas.projectPage.splitSuccess", { count: childNodes.length }));
        },
        [message, t],
    );

    const maskEditImageNode = useCallback(
        async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
            const { setNodes, setConnections } = generationWriters(projectId);
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1", size: node.metadata?.size || "auto" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const userPrompt = payload.prompt.trim();
            const prompt = t("canvas.projectPage.maskPrompt", { prompt: userPrompt });
            const childId = nanoid();
            const source = { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey };
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [source]);
            setMaskEditNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: userPrompt.slice(0, 32) || t("canvas.projectPage.maskResult"),
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: node.width,
                    height: node.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionId(null);
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            let terminalStatus: CanvasGenerationTerminalStatus = "completed";
            try {
                const image = await requestEdit(generationConfig, prompt, [source], { id: `${node.id}-mask`, name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl }, { signal: controller.signal }).then((items) => items[0]);
                const uploaded = await uploadImage(image.dataUrl);
                const size = fitNodeSize(uploaded.width, uploaded.height, node.width, node.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                terminalStatus = "failed";
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.maskFailed");
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller, terminalStatus);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    const upscaleImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageUpscaleParams) => {
        if (!node.metadata?.content) return;
        setUpscaleNodeId(null);
        const upscaled = await upscaleDataUrl(node.metadata.content, params);
        const image = await uploadImage(upscaled);
        const size = fitNodeSize(image.width, image.height);
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Upscaled Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width: size.width,
            height: size.height,
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
    }, []);

    const generateAngleNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
            const { setNodes, setConnections } = generationWriters(projectId);
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const title = buildAngleLabel(params);
            const prompt = buildAnglePrompt(params);
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [
                { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey },
            ]);
            setAngleNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            let terminalStatus: CanvasGenerationTerminalStatus = "completed";
            try {
                const image = await requestEdit(
                    generationConfig,
                    prompt,
                    [{ id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey }],
                    undefined,
                    { signal: controller.signal },
                ).then((items) => items[0]);
                const uploaded = await uploadImage(image.dataUrl);
                const size = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                terminalStatus = "failed";
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller, terminalStatus);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, openConfigDialog, startGenerationRequest, t],
    );

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, []);

    const handleUploadRequest = useCallback((position?: Position, kind?: CanvasUploadKind) => {
        uploadTargetRef.current = { position, kind };
        const input = imageInputRef.current;
        if (!input) return;
        input.accept = kind === "image" ? "image/*" : kind === "video" ? "video/*" : kind === "audio" ? "audio/*,.mp3,.wav" : "image/*,video/*,audio/*,.mp3,.wav";
        input.click();
    }, []);

    const requestMissingMediaRelink = useCallback((item: MissingCanvasMedia) => {
        relinkTargetRef.current = item;
        const input = relinkInputRef.current;
        if (!input) return;
        input.accept = item.kind === "image" ? "image/*" : item.kind === "video" ? "video/*" : "audio/*,.mp3,.wav";
        input.click();
    }, []);

    const handleRelinkInputChange = useCallback(async (event: ReactChangeEvent<HTMLInputElement>) => {
        const target = relinkTargetRef.current;
        const file = event.target.files?.[0];
        if (!target || !file) return;
        const matches = target.kind === "image" ? file.type.startsWith("image/") : target.kind === "video" ? file.type.startsWith("video/") : isAudioFile(file);
        if (!matches) {
            message.error(t("canvas.missingMedia.typeMismatch", { kind: t(`canvas.nodeTypes.${target.kind}`) }));
            event.target.value = "";
            return;
        }
        try {
            if (target.kind === "image") {
                const image = await uploadImage(file);
                setNodes((current) => current.map((node) => {
                    if (node.id !== target.nodeId) return node;
                    const images = node.metadata?.images?.map((item) => item.id === target.imageId ? { ...item, status: NODE_STATUS_SUCCESS, content: image.url, storageKey: image.storageKey, naturalWidth: image.width, naturalHeight: image.height, bytes: image.bytes, mimeType: image.mimeType, missingMedia: false } : item);
                    const primaryImageId = node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id;
                    const replacesPrimary = !target.imageId || target.imageId === primaryImageId;
                    return { ...node, title: replacesPrimary ? file.name || node.title : node.title, metadata: { ...node.metadata, ...(replacesPrimary ? imageMetadata(image) : {}), images, missingMedia: replacesPrimary ? false : node.metadata?.missingMedia } };
                }));
            } else {
                const media = await uploadMediaFile(file, target.kind);
                setNodes((current) => current.map((node) => node.id === target.nodeId ? { ...node, title: file.name || node.title, metadata: { ...node.metadata, ...(target.kind === "video" ? videoMetadata(media) : audioMetadata(media)), missingMedia: false } } : node));
            }
            message.success(t("canvas.missingMedia.relinked"));
            if (missingMedia.length <= 1) setMissingMediaOpen(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("canvas.missingMedia.relinkFailed"));
        } finally {
            relinkTargetRef.current = null;
            event.target.value = "";
        }
    }, [message, missingMedia.length, t]);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const target = uploadTargetRef.current;
            const files = Array.from(event.target.files || []).filter((file) => {
                if (target?.kind === "image") return file.type.startsWith("image/");
                if (target?.kind === "video") return file.type.startsWith("video/");
                if (target?.kind === "audio") return isAudioFile(file);
                return file.type.startsWith("image/") || file.type.startsWith("video/") || isAudioFile(file);
            });
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const basePosition =
                target?.position ||
                screenToCanvas(
                    (containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2,
                    (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2,
                );
            const STAGGER = 40; // Offset between multiple imported files.

            for (let i = 0; i < files.length; i++) {
                const offsetPos = { x: basePosition.x + i * STAGGER, y: basePosition.y + i * STAGGER };
                const file = files[i];
                if (isAudioFile(file)) {
                    void createAudioFileNode(file, offsetPos);
                } else if (file.type.startsWith("video/")) {
                    void createVideoFileNode(file, offsetPos);
                } else {
                    void createImageFileNode(file, offsetPos);
                }
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas, size.height, size.width],
    );

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            const files = Array.from(event.dataTransfer.files).filter(
                (item) => item.type.startsWith("image/") || item.type.startsWith("video/") || isAudioFile(item),
            );
            if (!files.length) return;

            const basePos = screenToCanvas(event.clientX, event.clientY);
            const STAGGER = 40;
            for (let i = 0; i < files.length; i++) {
                const pos = { x: basePos.x + i * STAGGER, y: basePos.y + i * STAGGER };
                const f = files[i];
                if (isAudioFile(f)) {
                    void createAudioFileNode(f, pos);
                } else if (f.type.startsWith("video/")) {
                    void createVideoFileNode(f, pos);
                } else {
                    void createImageFileNode(f, pos);
                }
            }
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas],
    );

    const startTitleEditing = useCallback(() => {
        setTitleDraft(currentProject?.title || t("canvas.projectPage.untitledCanvas"));
        setTitleEditing(true);
    }, [currentProject?.title, t]);

    const finishTitleEditing = useCallback(() => {
        const nextTitle = titleDraft.trim();
        if (nextTitle) renameProject(projectId, nextTitle);
        setTitleEditing(false);
    }, [projectId, renameProject, titleDraft]);

    const preventCanvasContextMenu = useCallback((event: ReactMouseEvent) => {
        if ((event.target as HTMLElement).closest("[data-node-id]")) return;
        event.preventDefault();
        setContextMenu(null);
    }, []);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, confirmedReferences?: NodeGenerationContext) => {
            const { setNodes, setConnections } = generationWriters(projectId);
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            if (!sourceNode) return;
            if (mode === "video" && (activeGenerationIds(projectId).has(nodeId) || useVideoDeliveries.getState()[videoDeliveryKey(projectId, nodeId)]?.status === "saving")) {
                message.warning(t("canvas.videoBusy"));
                return;
            }
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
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
                        ? await requestEdit({ ...generationConfig, count: "1" }, fullPrompt, refs, undefined, { signal: controller.signal }).then((items) => items[0])
                        : await requestGeneration({ ...generationConfig, count: "1" }, fullPrompt, { signal: controller.signal }).then((items) => items[0]);
                    const uploaded = await uploadImage(image.dataUrl);
                    setNodes((prev) =>
                        prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)),
                    );
                    setDialogNodeId(null);
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        terminalStatus = "failed";
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller, terminalStatus);
                }
                return;
            }

            setRunningNodeId(nodeId);
            const runController = startGenerationRequest(nodeId, nodeId, nodeId);
            const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
            const editingTextNode = mode === "text" && Boolean(sourceTextContent);
            let generationContext: Awaited<ReturnType<typeof hydrateNodeGenerationContext>>;
            try {
                const includeAllConnected = mode === "video" && await shouldIncludeAllVideoReferences(generationConfig);
                const context = buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, editingTextNode ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt }) : prompt, includeAllConnected);
                if (confirmedReferences && (!includeAllConnected || !equalGenerationReferences(confirmedReferences, context))) {
                    throw new Error(t("canvas.referencePreviewChanged"));
                }
                const selectedContext = confirmedReferences ?? context;
                if (mode === "video") {
                    const [warning] = videoInputWarnings(generationConfig, {
                        image: selectedContext.referenceImages.length,
                        video: selectedContext.referenceVideos.length,
                        audio: selectedContext.referenceAudios.length,
                    });
                    if (warning) throw new Error(warning);
                    if (includeAllConnected && !selectedContext.referenceImages.length && !selectedContext.referenceVideos.length && !selectedContext.referenceAudios.length) {
                        throw new Error(t("canvas.videoMediaRequired"));
                    }
                }
                if (selectedContext.referenceVideos.some((video) => useVideoDeliveries.getState()[videoDeliveryKey(projectId, video.id)])) {
                    throw new Error(t("canvas.videoNotSaved"));
                }
                // ComfyUI can upload the original stored Blob directly.
                generationContext = mode === "video" && resolveModelWorkflowId(generationConfig, generationConfig.model) ? selectedContext : await hydrateNodeGenerationContext(selectedContext);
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
                    const sourceReference =
                        isImageNode && sourceNode?.metadata?.content
                            ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata.mimeType || "image/png", dataUrl: sourceNode.metadata.content, storageKey: sourceNode.metadata.storageKey }]
                            : [];
                    const referenceImages = sourceReference.length ? sourceReference : generationContext.referenceImages;
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages);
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
                                            metadata: { ...node.metadata, ...rootNode.metadata, errorDetails: undefined },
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
                    let firstError = "";
                    await Promise.all(
                        imageIds.map(async (imageId) => {
                            try {
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, effectivePrompt, referenceImages, undefined, { signal: controller.signal }).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, effectivePrompt, { signal: controller.signal }).then((items) => items[0]);
                                const uploaded = await uploadImage(image.dataUrl);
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
                    if (hasFailure && !hasSuccess) terminalStatus = "failed";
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
                    const workflowId = resolveModelWorkflowId(generationConfig, model);
                    const preset = workflowId ? await getComfyWorkflowPreset(workflowId) : null;
                    if (runController.signal.aborted) return;
                    const spec = nodeSizeFromRatio(generationConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                    const inPlace = writesVideoInPlace(sourceNode);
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
                                taskId: generationTaskIdsRef.current.get(runController),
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
                    const taskId = generationTaskIdsRef.current.get(controller);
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
                            signal: controller.signal,
                            onVideoOutput: delivery.onVideoOutput,
                            onCancelUnconfirmed: () => {
                                if (taskId) useGenerationTaskStore.getState().setTaskStatus(taskId, "unconfirmed");
                                message.warning(t("canvas.videoCancelUnconfirmed"));
                            },
                            onVideoJob: (job) => {
                                if (taskId) useGenerationTaskStore.getState().setTaskOutput(taskId, videoId, job.promptId);
                                deliverVideoNodes(projectId, (prev) => prev.map((node) => node.id === videoId && node.metadata?.videoRetry?.deliveryId === deliveryId
                                    ? { ...node, metadata: { ...node.metadata, comfyVideoJob: job } } : node));
                            },
                        });
                        const saved = await storeGeneratedVideo(result);
                        if (controller.signal.aborted) return delivery.cancel();
                        delivery.succeed(saved);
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
                        const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, effectivePrompt, { signal: controller.signal }), generationConfig.audioFormat);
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
                            { signal: controller.signal },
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
                terminalStatus = "failed";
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
        [effectiveConfig, finishGenerationController, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, startGenerationRequest, t],
    );
    useEffect(() => {
        generateNodeRef.current = handleGenerateNode;
    }, [handleGenerateNode]);

    const handlePreviewGeneration = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            try {
                const request = { nodeId, mode, prompt };
                const preview = await buildCanvasGenerationPreview({ ...request, nodes: nodesRef.current, connections: connectionsRef.current, config: effectiveConfig });
                setGenerationPreviewRequest(request);
                setGenerationPreview(preview);
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("canvas.generationPreview.failed"));
            }
        },
        [effectiveConfig, isAiConfigReady, message, openConfigDialog, t],
    );

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, imageId?: string) => {
            const { setNodes } = generationWriters(projectId);
            const transfer = useVideoDeliveries.getState()[videoDeliveryKey(projectId, node.id)];
            if (transfer) { transfer.retry?.(); return; }
            if (node.type === CanvasNodeType.Video && activeGenerationIds(projectId).has(node.id)) return;
            const videoRetry = node.type === CanvasNodeType.Video ? node.metadata?.videoRetry : undefined;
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
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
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
            const prompt = (videoRetry?.prompt ?? (savedImageMetadata?.prompt || context?.prompt || "")).trim();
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
                        { signal: controller.signal },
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
                    const taskId = generationTaskIdsRef.current.get(controller);
                    const deliveryId = nanoid();
                    setNodes((items) => items.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, videoRetry: { ...videoRetry, deliveryId, taskId }, comfyVideoJob: undefined } } : item));
                    const delivery = createVideoDelivery(projectId, node.id, (video) => deliverVideoNodes(projectId, (prev) =>
                        prev.map((item) => item.id === node.id && item.metadata?.videoRetry?.deliveryId === deliveryId
                            ? applyDeliveredVideo(item, video) : item)), taskId);
                    try {
                        const result = await requestVideoGeneration(generationConfig, prompt, videoRetry.images, videoRetry.videos, videoRetry.audios, {
                            signal: controller.signal,
                            onVideoOutput: delivery.onVideoOutput,
                            onCancelUnconfirmed: () => {
                                if (taskId) useGenerationTaskStore.getState().setTaskStatus(taskId, "unconfirmed");
                                message.warning(t("canvas.videoCancelUnconfirmed"));
                            },
                            onVideoJob: (job) => {
                                if (taskId) useGenerationTaskStore.getState().setTaskOutput(taskId, node.id, job.promptId);
                                setNodes((prev) => prev.map((item) => item.id === node.id && item.metadata?.videoRetry?.deliveryId === deliveryId
                                    ? { ...item, metadata: { ...item.metadata, comfyVideoJob: job } } : item));
                            },
                        });
                        const saved = await storeGeneratedVideo(result);
                        if (controller.signal.aborted) return delivery.cancel();
                        delivery.succeed(saved);
                    } catch (error) {
                        if (controller.signal.aborted) delivery.cancel();
                        else delivery.fail();
                        throw error;
                    }
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, prompt, { signal: controller.signal }), generationConfig.audioFormat);
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(generationConfig) } } : item)));
                    return;
                }

                const image = useReferenceImages
                    ? await requestEdit(generationConfig, prompt, retryImages, undefined, { signal: controller.signal }).then((items) => items[0])
                    : await requestGeneration(generationConfig, prompt, { signal: controller.signal }).then((items) => items[0]);
                const uploadedImage = await uploadImage(image.dataUrl);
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
                        const makePrimary = !imageId || !item.metadata?.content;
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
                                        ? [{ content: item.metadata.content, storageKey: item.metadata.storageKey, mimeType: item.metadata.mimeType, createdAt: new Date().toISOString() }]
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
                terminalStatus = "failed";
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.type !== CanvasNodeType.Video && item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails, images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)) } } : item)));
            } finally {
                finishGenerationRequest(node.id, controller, terminalStatus);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, startGenerationRequest, t],
    );

    const deleteBatchImage = useCallback((nodeId: string, imageId: string) => {
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if ((node?.metadata?.images?.length || 0) <= 2) setExpandedImageNodeId(null);
        setNodes((prev) =>
            prev.map((item) => {
                if (item.id !== nodeId) return item;
                const images = item.metadata?.images?.filter((image) => image.id !== imageId) || [];
                return { ...item, metadata: { ...item.metadata, images, count: images.length, primaryImageId: item.metadata?.primaryImageId === imageId ? images[0]?.id : item.metadata?.primaryImageId } };
            }),
        );
    }, []);

    const retryBatchImage = useCallback((node: CanvasNodeData, imageId: string) => void handleRetryNode(node, imageId), [handleRetryNode]);

    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData) => {
            const prompt = (node.metadata?.content || node.metadata?.prompt || "").trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.emptyTextImage"));
                return;
            }
            const sourceNode = nodesRef.current.find((item) => item.id === node.id);
            if (!sourceNode) return;
            const nodeSize = getNodeSpec(CanvasNodeType.Config);
            const configNode = createCanvasNode(
                CanvasNodeType.Config,
                {
                    x: sourceNode.position.x + sourceNode.width + 96 + nodeSize.width / 2,
                    y: sourceNode.position.y + sourceNode.height / 2,
                },
                {
                    prompt: "",
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: effectiveConfig.size,
                    count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                },
            );
            const connection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: configNode.id };
            const nextNodes = nodesRef.current.map((item) => (item.id === sourceNode.id ? { ...item, metadata: { ...item.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS } } : item)).concat(configNode);
            const nextConnections = [...connectionsRef.current, connection];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, t],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage) => {
            const storedImage = image.storageKey ? { url: image.dataUrl, storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" } : await uploadImage(image.dataUrl);
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: center.x - config.width / 2, y: center.y - config.height / 2 },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
        },
        [screenToCanvas, size.height, size.width],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string) => {
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, center, { content: text, status: NODE_STATUS_SUCCESS }),
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
        },
        [screenToCanvas, size.height, size.width],
    );

    const handleAssetInsert = useCallback(
        (payload: InsertAssetPayload) => {
            if (payload.kind === "text") {
                insertAssistantText(payload.content, payload.title);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Video,
                        title: payload.title,
                        position: { x: center.x - nextSize.width / 2, y: center.y - nextSize.height / 2 },
                        width: nextSize.width,
                        height: nextSize.height,
                        metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "audio") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Audio,
                        title: payload.title,
                        position: { x: center.x - spec.width / 2, y: center.y - spec.height / 2 },
                        width: spec.width,
                        height: spec.height,
                        metadata: audioMetadata({ url: payload.url, storageKey: payload.storageKey || "", bytes: 0, mimeType: "audio/mpeg" }),
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else {
                insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey });
            }
            setAssetPickerOpen(false);
        },
        [insertAssistantImage, insertAssistantText, screenToCanvas, size.height, size.width],
    );

    // Insert an asset chosen from "My Assets" after the project finishes loading (?assetId=...).
    useEffect(() => {
        if (!projectLoaded) return;
        const assetId = searchParams.get("assetId");
        if (!assetId || handledAssetIdRef.current === assetId) return;
        const asset = useAssetStore.getState().assets.find((item) => item.id === assetId);
        if (!asset) return;
        handledAssetIdRef.current = assetId;
        handleAssetInsert(assetToInsertPayload(asset));
        navigate(`/canvas/${projectId}`, { replace: true });
    }, [handleAssetInsert, navigate, projectId, projectLoaded, searchParams]);

    const canvasPerformance = useMemo(
        () =>
            resolveCanvasPerformanceDecision("auto", {
                nodeCount: nodes.length,
                edgeCount: connections.length,
                heavyMediaCount: nodes.filter((node) => node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio).length,
                hardwareConcurrency: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined,
                deviceMemoryGb: typeof navigator !== "undefined" ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined,
                prefersReducedMotion: typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)").matches : false,
            }),
        [connections.length, nodes],
    );

    const checkCanvas = useCallback(() => {
        setCanvasDiagnostics(analyzeCanvas(nodesRef.current, connectionsRef.current));
    }, []);

    // Two selected images -> context-menu comparison.
    const compareSelectedImages = useMemo(() => {
        const selected = nodes.filter((node) => selectedNodeIds.has(node.id) && node.type === CanvasNodeType.Image && node.metadata?.content);
        return selected.length === 2 ? selected : [];
    }, [nodes, selectedNodeIds]);

    // Template insertion, adapted from T8-penguin-canvas `canvasTemplates`.
    const insertCanvasTemplate = useCallback(
        (template: "text-to-image" | "image-to-video") => {
            const center = getCanvasCenter();
            const text = createCanvasNode(CanvasNodeType.Text, { x: center.x - 380, y: center.y - 90 }, { content: t("canvas.templates.prompt"), status: NODE_STATUS_SUCCESS });
            const image = createCanvasNode(CanvasNodeType.Image, { x: center.x, y: center.y - 90 });
            const nodesToAdd = [text, image];
            const connectionsToAdd: CanvasConnection[] = [{ id: nanoid(), fromNodeId: text.id, toNodeId: image.id }];
            if (template === "image-to-video") {
                const video = createCanvasNode(CanvasNodeType.Video, { x: center.x + 380, y: center.y - 90 });
                nodesToAdd.push(video);
                connectionsToAdd.push({ id: nanoid(), fromNodeId: image.id, toNodeId: video.id });
            }
            setNodes((prev) => [...prev, ...nodesToAdd]);
            setConnections((prev) => [...prev, ...connectionsToAdd]);
            setSelectedNodeIds(new Set(nodesToAdd.map((node) => node.id)));
            setSelectedConnectionId(null);
            message.success(t("canvas.templates.inserted"));
        },
        [getCanvasCenter, message, setConnections, setNodes, t],
    );

    // Radial quick-add, adapted from T8-penguin-canvas `radialMenu`.
    const createRadialNode = useCallback((type: CanvasNodeType) => {
        if (!radialMenu) return;
        const position = screenToCanvas(radialMenu.x, radialMenu.y);
        const node = createCanvasNode(type, position);
        setNodes((prev) => [...prev, node]);
        setSelectedNodeIds(new Set([node.id]));
        setSelectedConnectionId(null);
        setRadialMenu(null);
        if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group) setDialogNodeId(node.id);
    }, [radialMenu, screenToCanvas, setNodes]);

    // Selected-node fragments (export/import), adapted from T8's workflow fragment resources.
    const fragmentInputRef = useRef<HTMLInputElement>(null);

    const exportSelectionFragment = useCallback(() => {
        const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id));
        if (!selected.length) {
            message.warning(t("canvas.fragmentEmpty"));
            return;
        }
        const ids = new Set(selected.map((node) => node.id));
        const connections = connectionsRef.current.filter((connection) => ids.has(connection.fromNodeId) && ids.has(connection.toNodeId));
        const payload = { version: 1, nodes: selected, connections };
        saveAs(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), `canvas-fragment-${Date.now()}.json`);
    }, [message, t]);

    const importSelectionFragment = useCallback(
        async (file?: File) => {
            if (!file) return;
            try {
                const parsed = JSON.parse(await file.text()) as { nodes?: CanvasNodeData[]; connections?: CanvasConnection[] };
                const incomingNodes = (Array.isArray(parsed?.nodes) ? parsed.nodes : []).filter((node): node is CanvasNodeData => Boolean(node && typeof node === "object" && typeof node.type === "string" && typeof node.id === "string" && node.position && Number.isFinite(node.position.x) && Number.isFinite(node.position.y)));
                const incomingConnections = Array.isArray(parsed?.connections) ? parsed.connections : [];
                if (!incomingNodes.length) {
                    message.warning(t("canvas.fragmentEmpty"));
                    return;
                }
                const idMap = new Map<string, string>();
                incomingNodes.forEach((node) => idMap.set(node.id, nanoid()));
                const center = getCanvasCenter();
                const minX = Math.min(...incomingNodes.map((node) => node.position.x));
                const minY = Math.min(...incomingNodes.map((node) => node.position.y));
                const clonedNodes = incomingNodes.map((node) => ({
                    ...node,
                    id: idMap.get(node.id)!,
                    position: { x: node.position.x - minX + center.x, y: node.position.y - minY + center.y },
                    metadata: node.metadata ? { ...remapCopiedPromptReferences(node.metadata, idMap), status: NODE_STATUS_IDLE, errorDetails: undefined } : node.metadata,
                }));
                const clonedConnections = incomingConnections.flatMap((connection) => {
                    const fromNodeId = idMap.get(connection.fromNodeId);
                    const toNodeId = idMap.get(connection.toNodeId);
                    return fromNodeId && toNodeId ? [{ id: nanoid(), fromNodeId, toNodeId }] : [];
                });
                setNodes((prev) => [...prev, ...clonedNodes]);
                setConnections((prev) => [...prev, ...clonedConnections]);
                setSelectedNodeIds(new Set(clonedNodes.map((node) => node.id)));
                setSelectedConnectionId(null);
                message.success(t("canvas.fragmentImported", { count: clonedNodes.length }));
            } catch {
                message.error(t("canvas.fragmentInvalid"));
            }
        },
        [getCanvasCenter, message, setConnections, setNodes, t],
    );

    const fixCanvasIssues = useCallback(() => {
        if (!canvasDiagnostics?.length) return;
        const result = fixCanvasDiagnostics(nodesRef.current, connectionsRef.current, canvasDiagnostics);
        if (result.fixedCount) {
            setNodes(result.nodes);
            setConnections(result.connections);
            message.success(t("canvas.check.fixed", { count: result.fixedCount }));
        }
        setCanvasDiagnostics(null);
    }, [canvasDiagnostics, message, setConnections, setNodes, t]);

    // The store guards pending disk writes; this covers a viewport change still waiting to be queued.
    useEffect(() => {
        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            if (!viewportSaveTimerRef.current) return;
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", handleBeforeUnload);
        return () => window.removeEventListener("beforeunload", handleBeforeUnload);
    }, []);

    // Memoize every callback and render function passed to CanvasNode.
    // CanvasNode uses React.memo, but new prop references would invalidate it on every render and rerender every node
    // during click, hover, or viewport changes, which is especially expensive for Markdown. These useCallback values
    // and their memoized map/handler dependencies remain stable during interaction, so unchanged nodes do not rerender.
    const handleNodeHoverStart = useCallback((nodeId: string) => {
        if (nodeDraggingRef.current) return;
        setHoveredNodeId(nodeId);
    }, []);
    const handleNodeHoverEnd = useCallback((nodeId: string) => {
        setHoveredNodeId((current) => (current === nodeId ? null : current));
    }, []);
    const handleNodeViewImage = useCallback((node: CanvasNodeData) => setPreviewNodeId(node.id), []);
    const handleNodeRetry = useCallback((node: CanvasNodeData) => void handleRetryNode(node), [handleRetryNode]);
    const handleNodeContextMenu = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId });
    }, []);

    // Numbered references for the node prompt panel (图片1..N / 视频1..N / 音频1..N).
    // Uses the same resource list as generation, so what the panel shows is exactly what gets sent to the workflow.
    const buildNodeReferences = useCallback((nodeId: string) => {
        const upstream = getGenerationResourceNodes(nodeId, nodesRef.current, connectionsRef.current);
        const counters = { image: 0, video: 0, audio: 0 };
        return upstream.flatMap((node) => {
            if (!node.metadata?.content) return [];
            const kind: "image" | "video" | "audio" | null = node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : node.type === CanvasNodeType.Image ? "image" : null;
            if (!kind) return [];
            counters[kind] += 1;
            return [{ kind, index: counters[kind], url: node.metadata.content }];
        });
    }, []);

    const renderNodePanel = useCallback(
        (panelNode: CanvasNodeData) =>
            getNodeDefinition(panelNode.type)?.Panel ? (
                renderPluginPanel(panelNode)
            ) : panelNode.type === CanvasNodeType.Config ? (
                <CanvasConfigComposer
                    value={panelNode.metadata?.composerContent ?? panelNode.metadata?.prompt ?? ""}
                    inputs={configInputsById.get(panelNode.id) || []}
                    onChange={(composerContent) => handleConfigNodeChange(panelNode.id, { composerContent })}
                    onClose={() => setDialogNodeId(null)}
                />
            ) : (
                <CanvasNodePromptPanel
                    node={panelNode}
                    isRunning={runningNodeId === panelNode.id || (panelNode.type === CanvasNodeType.Video && activeVideoIds.has(panelNode.id))}
                    mentionReferences={mentionReferencesByNodeId.get(panelNode.id) || EMPTY_REFERENCES}
                    references={buildNodeReferences(panelNode.id)}
                    onPromptChange={handleNodePromptChange}
                    onConfigChange={handleConfigNodeChange}
                    onGenerate={handleGenerateNode}
                    onPreview={handlePreviewGeneration}
                    onStop={confirmStopGeneration}
                    modeOverride={getNodeDefinition(panelNode.type)?.useBuiltinPanel?.mode}
                    onImageSettingsOpenChange={(open) => {
                        setNodeImageSettingsOpen(open);
                        if (open) setToolbarNodeId(null);
                    }}
                />
            ),
        [activeVideoIds, buildNodeReferences, configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, handleNodePromptChange, handlePreviewGeneration, mentionReferencesByNodeId, renderPluginPanel, runningNodeId],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => (
            <CanvasConfigNodePanel
                node={contentNode}
                isRunning={runningNodeId === contentNode.id}
                inputSummary={getInputSummary(configInputsById.get(contentNode.id) || [])}
                onConfigChange={handleConfigNodeChange}
                onComposerToggle={() => setDialogNodeId((current) => (current === contentNode.id ? null : contentNode.id))}
                onStop={confirmStopGeneration}
                onPreview={(nodeId) => {
                    const target = nodesRef.current.find((item) => item.id === nodeId);
                    void handlePreviewGeneration(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                }}
                onGenerate={(nodeId) => {
                    const target = nodesRef.current.find((item) => item.id === nodeId);
                    void handleGenerateNode(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                }}
            />
        ),
        [configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, handlePreviewGeneration, runningNodeId],
    );

    if (!projectLoaded) return <CanvasRefreshShell />;

    return (
        <main className="flex h-full min-h-0 overflow-hidden" style={{ background: theme.canvas.background, color: theme.node.text }}>
            <CanvasSidePanel nodes={nodes} selectedNodeIds={selectedNodeIds} onFocusNode={focusNode} onPreviewNode={setPreviewNodeId} onInsertAsset={handleAssetInsert} />
            <section className="relative min-w-0 flex-1 overflow-hidden">
                <CanvasTopBar
                    title={currentProject?.title || t("canvas.projectPage.untitledCanvas")}
                    titleDraft={titleDraft}
                    isTitleEditing={titleEditing}
                    onTitleDraftChange={setTitleDraft}
                    onStartTitleEditing={startTitleEditing}
                    onFinishTitleEditing={finishTitleEditing}
                    onCancelTitleEditing={() => setTitleEditing(false)}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    onHome={() => navigate("/")}
                    onProjects={() => navigate("/canvas")}
                    onCreateProject={createAndOpenProject}
                    onDeleteProject={deleteCurrentProject}
                    onExportProject={exportCurrentProject}
                    onExportImage={() => void exportCanvasImage()}
                    onImportImage={() => handleUploadRequest()}
                    onOpenPlugins={() => setPluginManagerOpen(true)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    projectId={projectId}
                    onCancelTask={stopGenerationByRunningId}
                    onFocusTask={focusNode}
                    onRetryTask={(originNodeId, taskId) => {
                        const node = nodesRef.current.find((item) => item.id === originNodeId);
                        const task = useGenerationTaskStore.getState().tasks.find((item) => item.id === taskId);
                        if ((task?.mode === "video" || node?.type === CanvasNodeType.Video) && node?.metadata?.videoRetry?.taskId !== taskId) {
                            message.warning(t("canvas.videoRetryUnavailable"));
                            return;
                        }
                        if (node) void handleRetryNode(node);
                    }}
                    missingMediaCount={missingMedia.length}
                    onOpenMissingMedia={() => setMissingMediaOpen(true)}
                    onCheckCanvas={checkCanvas}
                    onInsertTemplate={insertCanvasTemplate}
                    onExportFragment={exportSelectionFragment}
                    onImportFragment={() => fragmentInputRef.current?.click()}
                    onOpenShortcutSettings={() => setShortcutSettingsOpen(true)}
                />

                <InfiniteCanvas
                    containerRef={containerRef}
                    viewport={viewport}
                    tool={canvasTool}
                    performanceMode={canvasPerformance.effective}
                    backgroundMode={backgroundMode}
                    onViewportChange={(next) => {
                        setViewport(next);
                        setContextMenu(null);
                    }}
                    onCanvasMouseDown={handleCanvasMouseDown}
                    onCanvasDeselect={deselectCanvas}
                    onCanvasDoubleClick={(event) => {
                        setContextMenu(null);
                        setNodeCreatePosition(screenToCanvas(event.clientX, event.clientY));
                    }}
                    onCanvasLongPress={(clientX, clientY) => setRadialMenu({ x: clientX, y: clientY })}
                    onContextMenu={preventCanvasContextMenu}
                    onDrop={handleDrop}
                >
                    <svg className="absolute left-0 top-0 h-[10000px] w-[10000px] overflow-visible" style={{ pointerEvents: "none", transform: "translateZ(0)", zIndex: 0 }}>
                        {visibleConnections
                            .map((connection) => {
                                const from = nodeById.get(connection.fromNodeId);
                                const to = nodeById.get(connection.toNodeId);
                                if (!from || !to) return null;

                                return (
                                    <ConnectionPath
                                        key={connection.id}
                                        connection={connection}
                                        from={from}
                                        to={to}
                                        active={selectedConnectionId === connection.id || relatedHighlight.connectionIds.has(connection.id)}
                                        label={referenceLabelsByConnectionId.get(connection.id)}
                                        onSelect={() => {
                                            setSelectedConnectionId(connection.id);
                                            setSelectedNodeIds(new Set());
                                            setContextMenu(null);
                                        }}
                                        onContextMenu={(event) => {
                                            setSelectedConnectionId(connection.id);
                                            setSelectedNodeIds(new Set());
                                            setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId: connection.id });
                                        }}
                                        onDelete={deleteConnection}
                                    />
                                );
                            })}
                        {connectingParams ? <ActiveConnectionPath node={nodeById.get(connectingParams.nodeId)} handle={connectingParams} mouseWorld={mouseWorld} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} /> : null}
                    </svg>

                    {visibleNodes.map((node) => (
                        <CanvasNode
                            key={node.id}
                            data={node}
                            scale={viewport.k}
                            isSelected={selectedNodeIds.has(node.id)}
                            isRelated={relatedHighlight.nodeIds.has(node.id)}
                            isFocusRelated={activeNodeId === node.id}
                            isConnectionTarget={connectionTargetNodeId === node.id}
                            isConnecting={Boolean(connectingParams)}
                            editRequestNonce={editingNodeId === node.id ? editRequestNonce : 0}
                            showPanel={dialogNodeId === node.id && !selectionBox && !getNodeDefinition(node.type)?.hidePanel}
                            groupChildCount={groupChildCountById.get(node.id) || 0}
                            isGroupDropTarget={dropTargetGroupId === node.id}
                            batchExpanded={expandedImageNodeId === node.id}
                            showImageInfo={showImageInfo}
                            mentionReferences={mentionReferencesByNodeId.get(node.id) || EMPTY_REFERENCES}
                            pluginHost={pluginHost}
                            registryVersion={nodeRegistryVersion}
                            renderPanel={renderNodePanel}
                            renderNodeContent={renderNodeContentPanel}
                            onMouseDown={handleNodeMouseDown}
                            onSelectCapture={handleNodeSelectCapture}
                            onHoverStart={handleNodeHoverStart}
                            onHoverEnd={handleNodeHoverEnd}
                            onConnectStart={handleConnectStart}
                            onResizeStart={handleNodeResizeStart}
                            onResize={handleNodeResize}
                            onResizeEnd={handleNodeResizeEnd}
                            onContentChange={handleNodeContentChange}
                            onTitleChange={handleNodeTitleChange}
                            onToggleBatch={toggleBatchExpanded}
                            onSetBatchPrimary={setBatchPrimary}
                            onDuplicateBatchImage={duplicateBatchImage}
                            onDownloadBatchImage={downloadBatchImage}
                            onRetryBatchImage={retryBatchImage}
                            onDeleteBatchImage={deleteBatchImage}
                            onRetry={handleNodeRetry}
                            onGenerateImage={generateImageFromTextNode}
                            onViewImage={handleNodeViewImage}
                            onContextMenu={handleNodeContextMenu}
                            onToggleGroupCollapsed={toggleGroupCollapsed}
                        />
                    ))}

                    {selectionBox ? (
                        <svg
                            className="pointer-events-none absolute z-[100] overflow-visible"
                            style={{
                                left: Math.min(selectionBox.startWorldX, selectionBox.currentWorldX),
                                top: Math.min(selectionBox.startWorldY, selectionBox.currentWorldY),
                                width: Math.abs(selectionBox.currentWorldX - selectionBox.startWorldX),
                                height: Math.abs(selectionBox.currentWorldY - selectionBox.startWorldY),
                            }}
                        >
                            <rect width="100%" height="100%" fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.55} strokeWidth={1 / viewport.k} strokeDasharray={`${6 / viewport.k} ${4 / viewport.k}`} />
                        </svg>
                    ) : null}
                    {alignmentGuides.x.length || alignmentGuides.y.length ? (
                        <svg className="pointer-events-none absolute z-[110] overflow-visible" style={{ left: 0, top: 0 }}>
                            {alignmentGuides.x.map((x) => (
                                <line key={`guide-x-${x}`} x1={x} y1={-100000} x2={x} y2={100000} stroke={theme.canvas.selectionStroke} strokeWidth={1 / viewport.k} opacity={0.7} />
                            ))}
                            {alignmentGuides.y.map((y) => (
                                <line key={`guide-y-${y}`} x1={-100000} y1={y} x2={100000} y2={y} stroke={theme.canvas.selectionStroke} strokeWidth={1 / viewport.k} opacity={0.7} />
                            ))}
                        </svg>
                    ) : null}
                    {pendingConnectionCreate ? <ConnectionCreateMenu pending={pendingConnectionCreate} scale={viewport.k} onCreate={(type) => createConnectedNode(type, pendingConnectionCreate)} onClose={cancelPendingConnectionCreate} /> : null}
                    {nodeCreatePosition ? (
                        <NodeCreateMenu
                            position={nodeCreatePosition}
                            scale={viewport.k}
                            onCreate={(type) => {
                                createNode(type, nodeCreatePosition);
                                setNodeCreatePosition(null);
                            }}
                            onUpload={(kind) => {
                                handleUploadRequest(nodeCreatePosition || undefined, kind);
                                setNodeCreatePosition(null);
                            }}
                            onClose={() => setNodeCreatePosition(null)}
                        />
                    ) : null}
                </InfiniteCanvas>

                <CanvasNodeHoverToolbar
                    node={isNodeDragging || isNodeResizing || nodeImageSettingsOpen || expandedImageNodeId ? null : toolbarNode}
                    viewport={viewport}
                    extraTools={toolbarNode ? buildNodeToolbarItems(toolbarNode) : undefined}
                    onKeep={keepNodeToolbar}
                    onLeave={hideNodeToolbar}
                    onInfo={(node) => setInfoNodeId(node.id)}
                    onEditText={openTextEditor}
                    onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
                    onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
                    onToggleDialog={(node) => setDialogNodeId((current) => (current === node.id ? null : node.id))}
                    onGenerateImage={generateImageFromTextNode}
                    onDownload={downloadNodeImage}
                    onSaveAsset={(node) => void saveNodeAsset(node)}
                    onMaskEdit={(node) => setMaskEditNodeId(node.id)}
                    onCrop={(node) => setCropNodeId(node.id)}
                    onSplit={(node) => setSplitNodeId(node.id)}
                    onUpscale={(node) => setUpscaleNodeId(node.id)}
                    onAngle={(node) => setAngleNodeId(node.id)}
                    onViewImage={(node) => setPreviewNodeId(node.id)}
                    onReversePrompt={createImageReversePromptNodes}
                    onRetry={(node) => void handleRetryNode(node)}
                    onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
                    onDelete={(node) => deleteNodes(new Set([node.id]))}
                />

                <CanvasToolbar
                    selectedCount={selectedNodeIds.size}
                    canvasTool={canvasTool}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    backgroundMode={backgroundMode}
                    showImageInfo={showImageInfo}
                    onAddImage={() => createNode(CanvasNodeType.Image)}
                    onAddVideo={() => createNode(CanvasNodeType.Video)}
                    onAddAudio={() => createNode(CanvasNodeType.Audio)}
                    onAddText={() => createNode(CanvasNodeType.Text)}
                    onAddConfig={() => createNode(CanvasNodeType.Config)}
                    onAddGroup={() => createNode(CanvasNodeType.Group)}
                    onAddExtensionNode={(type) => createNode(type)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    onUpload={() => handleUploadRequest()}
                    onDelete={() => deleteNodes(new Set(selectedNodeIds))}
                    onClear={() => setClearConfirmOpen(true)}
                    onCanvasToolChange={setCanvasTool}
                    onBackgroundModeChange={setBackgroundMode}
                    onShowImageInfoChange={setShowImageInfo}
                />

                {isMiniMapOpen ? <Minimap nodes={nodes} viewport={viewport} viewportSize={size} onViewportChange={setViewport} /> : null}

                <CanvasZoomControls scale={viewport.k} onScaleChange={setZoomScale} onReset={resetViewport} isMiniMapOpen={isMiniMapOpen} onToggleMiniMap={() => setIsMiniMapOpen((value) => !value)} />

                {contextMenu ? (
                    <CanvasNodeContextMenu
                        menu={contextMenu}
                        onClose={() => setContextMenu(null)}
                        onDuplicate={() => {
                            if (contextMenu.type !== "node") return;
                            duplicateNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onDelete={() => {
                            if (contextMenu.type === "node") {
                                deleteNodes(new Set([contextMenu.nodeId]));
                            } else {
                                deleteConnection(contextMenu.connectionId);
                            }
                            setContextMenu(null);
                        }}
                        locked={contextMenu.type === "node" ? Boolean(nodeById.get(contextMenu.nodeId)?.metadata?.locked) : false}
                        onToggleLock={toggleLockSelectedNodes}
                        canAlign={selectedNodeIds.size > 1}
                        onAlign={(mode) => {
                            alignSelectedNodes(mode);
                            setContextMenu(null);
                        }}
                        hasHistory={contextMenu.type === "node" ? Boolean(nodeById.get(contextMenu.nodeId)?.metadata?.history?.length) : false}
                        onOpenHistory={() => {
                            if (contextMenu.type === "node") {
                                setHistoryNodeId(contextMenu.nodeId);
                                setContextMenu(null);
                            }
                        }}
                        canArrange={selectedNodeIds.size > 1}
                        onArrange={() => {
                            arrangeSelectedNodes();
                            setContextMenu(null);
                        }}
                        canCompare={compareSelectedImages.length === 2}
                        onCompare={() => {
                            const [firstImage, secondImage] = compareSelectedImages;
                            if (firstImage && secondImage) {
                                setCompareImages([
                                    { id: firstImage.id, title: firstImage.title || firstImage.id, url: firstImage.metadata?.content || "" },
                                    { id: secondImage.id, title: secondImage.title || secondImage.id, url: secondImage.metadata?.content || "" },
                                ]);
                            }
                            setContextMenu(null);
                        }}
                    />
                ) : null}

                <input ref={imageInputRef} type="file" multiple accept="image/*,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" className="hidden" onChange={handleImageInputChange} />
                <input ref={relinkInputRef} type="file" className="hidden" onChange={handleRelinkInputChange} />

                <CanvasMissingMediaModal open={missingMediaOpen} items={missingMedia} onRelink={requestMissingMediaRelink} onClose={() => setMissingMediaOpen(false)} />
                <CanvasNodeHistoryModal node={historyNodeId ? nodeById.get(historyNodeId) || null : null} onRestore={restoreHistoryItem} onClose={() => setHistoryNodeId(null)} />

                <CanvasNodeInfoModal node={infoNode} open={Boolean(infoNode)} onClose={() => setInfoNodeId(null)} />
                <CanvasPluginManagerModal open={pluginManagerOpen} onClose={() => setPluginManagerOpen(false)} />
                <CanvasGenerationPreviewModal
                    data={generationPreview}
                    onClose={() => {
                        setGenerationPreview(null);
                        setGenerationPreviewRequest(null);
                    }}
                    onConfirm={() => {
                        const request = generationPreviewRequest;
                        setGenerationPreview(null);
                        setGenerationPreviewRequest(null);
                        if (request) void handleGenerateNode(request.nodeId, request.mode, request.prompt, generationPreview?.confirmedReferences);
                    }}
                />

                {cropNode?.metadata?.content ? <CanvasNodeCropDialog dataUrl={cropNode.metadata.content} open={Boolean(cropNode)} onClose={() => setCropNodeId(null)} onConfirm={(crop) => void cropImageNode(cropNode!, crop)} /> : null}

                {maskEditNode?.metadata?.content ? (
                    <CanvasNodeMaskEditDialog dataUrl={maskEditNode.metadata.content} open={Boolean(maskEditNode)} onClose={() => setMaskEditNodeId(null)} onConfirm={(payload) => void maskEditImageNode(maskEditNode!, payload)} />
                ) : null}

                {splitNode?.metadata?.content ? <CanvasNodeSplitDialog dataUrl={splitNode.metadata.content} open={Boolean(splitNode)} onClose={() => setSplitNodeId(null)} onConfirm={(params) => void splitImageNode(splitNode!, params)} /> : null}

                {upscaleNode?.metadata?.content ? (
                    <CanvasNodeUpscaleDialog dataUrl={upscaleNode.metadata.content} open={Boolean(upscaleNode)} onClose={() => setUpscaleNodeId(null)} onConfirm={(params) => void upscaleImageNode(upscaleNode!, params)} />
                ) : null}

                {angleNode?.metadata?.content ? <CanvasNodeAngleDialog dataUrl={angleNode.metadata.content} open={Boolean(angleNode)} onClose={() => setAngleNodeId(null)} onConfirm={(params) => void generateAngleNode(angleNode!, params)} /> : null}

                <Modal
                    title={t("canvas.projectPage.imageDetails")}
                    open={Boolean(previewNode?.metadata?.content)}
                    centered
                    onCancel={() => setPreviewNodeId(null)}
                    footer={null}
                    width="auto"
                    styles={{ body: { padding: 0, display: "flex", justifyContent: "center", alignItems: "center", maxHeight: "80vh" } }}
                >
                    {previewNode?.metadata?.content ? <img src={previewNode.metadata.content} alt={previewNode.title || t("assets.kinds.image")} style={{ maxWidth: "100%", maxHeight: "80vh", objectFit: "contain" }} /> : null}
                </Modal>

                <Modal
                    title={t("canvas.projectPage.clearTitle")}
                    open={clearConfirmOpen}
                    centered
                    onCancel={() => setClearConfirmOpen(false)}
                    footer={
                        <>
                            <Button onClick={() => setClearConfirmOpen(false)}>{t("common.cancel")}</Button>
                            <Button danger type="primary" onClick={clearCanvas}>
                                {t("canvas.projectPage.clear")}
                            </Button>
                        </>
                    }
                >
                    <p className="text-sm opacity-60">{t("canvas.projectPage.clearDescription")}</p>
                </Modal>

                <Modal open={canvasDiagnostics !== null} onCancel={() => setCanvasDiagnostics(null)} footer={null} title={t("canvas.check.title")} width={620} destroyOnHidden>
                    {canvasDiagnostics?.length ? (
                        <>
                            <ul className="max-h-[60vh] space-y-2 overflow-y-auto pt-1">
                                {canvasDiagnostics.map((diagnostic) => (
                                    <li key={diagnostic.id} className="flex items-start gap-2 rounded-lg border border-stone-200 p-2 text-sm dark:border-stone-700">
                                        <span className={`mt-0.5 shrink-0 text-xs font-medium ${diagnostic.severity === "error" ? "text-red-500" : diagnostic.severity === "warning" ? "text-amber-500" : "text-stone-400"}`}>
                                            {t(`canvas.check.level.${diagnostic.severity}`)}
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="font-medium">{diagnostic.title}</span>：{diagnostic.detail}
                                        </span>
                                        {diagnostic.nodeIds.length ? (
                                            <Button
                                                size="small"
                                                onClick={() => {
                                                    setCanvasDiagnostics(null);
                                                    focusNode(diagnostic.nodeIds[0]);
                                                }}
                                            >
                                                {t("canvas.check.focus")}
                                            </Button>
                                        ) : null}
                                    </li>
                                ))}
                            </ul>
                            {canvasDiagnostics.some((diagnostic) => diagnostic.fixability === "automatic") ? (
                                <div className="mt-3 flex justify-end">
                                    <Button type="primary" onClick={fixCanvasIssues}>
                                        {t("canvas.check.fix")}
                                    </Button>
                                </div>
                            ) : null}
                        </>
                    ) : (
                        <div className="py-8 text-center text-sm text-stone-500">{t("canvas.check.empty")}</div>
                    )}
                </Modal>

                {radialMenu ? <CanvasRadialMenu x={radialMenu.x} y={radialMenu.y} onSelect={createRadialNode} onClose={() => setRadialMenu(null)} /> : null}
                {compareImages ? <CanvasImageCompareModal images={compareImages} onClose={() => setCompareImages(null)} /> : null}
                <CanvasShortcutSettings open={shortcutSettingsOpen} shortcuts={canvasShortcuts} onClose={() => setShortcutSettingsOpen(false)} onChange={setCanvasShortcuts} />
                <input
                    ref={fragmentInputRef}
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void importSelectionFragment(file);
                        event.target.value = "";
                    }}
                />

                <AssetPickerModal open={assetPickerOpen} onInsert={handleAssetInsert} onClose={() => setAssetPickerOpen(false)} />
            </section>
        </main>
    );
}

type AssetPayload = Omit<Asset, "id" | "createdAt" | "updatedAt">;

// Archive media uploaded onto the canvas into My Assets, skipping files that are already stored.
async function archiveCanvasUpload(file: File, asset: AssetPayload) {
    const hash = await hashBlob(file);
    const store = useAssetStore.getState();
    if (hash && store.assets.some((item) => assetContentHash(item) === hash)) return;
    store.addAsset({ ...asset, metadata: { ...(asset.metadata || {}), source: "canvas-upload", contentHash: hash } } as AssetPayload);
}

function assetToInsertPayload(asset: Asset): InsertAssetPayload {
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title };
    if (asset.kind === "video") return { kind: "video", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, width: asset.data.width, height: asset.data.height };
    if (asset.kind === "audio") return { kind: "audio", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title };
    return { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title };
}

// Snap a dragged group to the edges/centers of other nodes and return the guides to draw.
function computeAlignmentSnap(nodes: CanvasNodeData[], movedIds: Set<string>, rawDx: number, rawDy: number, tolerance: number) {
    const moved = nodes.filter((node) => movedIds.has(node.id));
    if (!moved.length) return { dx: rawDx, dy: rawDy, guidesX: [] as number[], guidesY: [] as number[] };
    const others = nodes.filter((node) => !movedIds.has(node.id));
    const bbox = {
        left: Math.min(...moved.map((node) => node.position.x)),
        right: Math.max(...moved.map((node) => node.position.x + node.width)),
        top: Math.min(...moved.map((node) => node.position.y)),
        bottom: Math.max(...moved.map((node) => node.position.y + node.height)),
    };
    const candidatesX = [bbox.left, (bbox.left + bbox.right) / 2, bbox.right];
    const candidatesY = [bbox.top, (bbox.top + bbox.bottom) / 2, bbox.bottom];
    const otherXs: number[] = [];
    const otherYs: number[] = [];
    others.forEach((other) => {
        otherXs.push(other.position.x, other.position.x + other.width / 2, other.position.x + other.width);
        otherYs.push(other.position.y, other.position.y + other.height / 2, other.position.y + other.height);
    });
    let bestDx = 0;
    let bestDistX = tolerance + 1;
    let bestDy = 0;
    let bestDistY = tolerance + 1;
    otherXs.forEach((target) => {
        candidatesX.forEach((candidate) => {
            const dist = target - candidate;
            if (Math.abs(dist) < bestDistX) {
                bestDistX = Math.abs(dist);
                bestDx = dist;
            }
        });
    });
    otherYs.forEach((target) => {
        candidatesY.forEach((candidate) => {
            const dist = target - candidate;
            if (Math.abs(dist) < bestDistY) {
                bestDistY = Math.abs(dist);
                bestDy = dist;
            }
        });
    });
    const applyX = bestDistX <= tolerance;
    const applyY = bestDistY <= tolerance;
    const snappedX = candidatesX.map((value) => value + (applyX ? bestDx : 0));
    const snappedY = candidatesY.map((value) => value + (applyY ? bestDy : 0));
    const guidesX = applyX ? Array.from(new Set(otherXs.filter((target) => snappedX.some((value) => Math.abs(value - target) < 0.5)))) : [];
    const guidesY = applyY ? Array.from(new Set(otherYs.filter((target) => snappedY.some((value) => Math.abs(value - target) < 0.5)))) : [];
    return { dx: rawDx + (applyX ? bestDx : 0), dy: rawDy + (applyY ? bestDy : 0), guidesX, guidesY };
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
