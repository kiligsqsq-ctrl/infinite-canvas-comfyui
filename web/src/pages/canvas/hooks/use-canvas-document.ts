import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { App } from "antd";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import { hydrateAssistantImages, hydrateCanvasImages, resetInterruptedGeneration } from "@/lib/canvas/canvas-generation-helpers";
import { loadCanvasProject, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { registerVideoDeliveryWriter, useVideoDeliveries } from "@/stores/canvas/canvas-video-delivery";
import { useGenerationTaskStore } from "@/stores/use-generation-task-store";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ContextMenuState, ViewportTransform } from "@/types/canvas";
import { createEditHistory } from "@/lib/canvas/canvas-edit-history";
import { retainMedia } from "@/services/media-url-cache";

// Each canvas mounts with key={projectId}; history and pending saves belong only to that project.
export function useCanvasDocument(projectId: string, isNodeDragging: boolean) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const navigate = useNavigate();
    const hydrated = useCanvasStore((state) => state.hydrated);
    const openProject = useCanvasStore((state) => state.openProject);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const [nodes, setNodes] = useState<CanvasNodeData[]>([]);
    const [connections, setConnections] = useState<CanvasConnection[]>([]);
    const [chatSessions, setChatSessions] = useState<CanvasAssistantSession[]>([]);
    const [activeChatId, setActiveChatId] = useState<string | null>(null);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [backgroundMode, setBackgroundMode] = useState<CanvasBackgroundMode>("lines");
    const [showImageInfo, setShowImageInfo] = useState(false);
    const [projectLoaded, setProjectLoaded] = useState(false);
    useLayoutEffect(() => {
        if (projectLoaded) return registerVideoDeliveryWriter(projectId, setNodes, setConnections);
    }, [projectId, projectLoaded]);
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });
    const nodesRef = useRef(nodes);
    const connectionsRef = useRef(connections);
    const viewportRef = useRef(viewport);
    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        viewportRef.current = viewport;
    }, [nodes, connections, viewport]);

    const entry = useMemo(() => ({ nodes, connections, chatSessions, activeChatId, backgroundMode, showImageInfo }),
        [nodes, connections, chatSessions, activeChatId, backgroundMode, showImageInfo]);
    const history = useState(() => createEditHistory(entry))[0];
    // Rehydrating blobs and resetting local UI state is not a user edit. An idle viewer
    // must not advance the disk revision, including when a second window opens a project.
    const savedEntry = useRef(entry);
    const savedViewport = useRef(viewport);
    useLayoutEffect(() => retainMedia(() => [entry, history.snapshots()]), [entry, history]);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        if (!hydrated) return;
        setProjectLoaded(false);
        if (!openProject(projectId)) {
            navigate("/canvas", { replace: true });
            return;
        }

        let active = true;
        const restore = async () => {
            const project = await loadCanvasProject(projectId);
            if (!active) return;
            const activeIds = new Set(useGenerationTaskStore.getState().tasks.filter((task) => task.projectId === projectId && (task.status === "queued" || task.status === "running")).flatMap((task) => [task.originNodeId, task.runningNodeId, task.resultNodeId]));
            let migrated = false;
            const onMigrated = () => { migrated = true; };
            const restoredNodes = await hydrateCanvasImages(resetInterruptedGeneration(project.nodes).map((node, index) => activeIds.has(node.id) ? project.nodes[index] : node), onMigrated);
            const restoredSessions = await hydrateAssistantImages(project.chatSessions || [], onMigrated);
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
            savedViewport.current = project.viewport;
            savedEntry.current = {
                nodes: reconciledNodes,
                connections: (latest ?? project).connections,
                chatSessions: restoredSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            history.reset(savedEntry.current);
            // Only a legacy inline image promoted to a new storage key needs a write on open.
            if (migrated) updateProject(projectId, savedEntry.current);
            setHistoryState({ canUndo: false, canRedo: false });
            setProjectLoaded(true);
        };
        void restore().catch(error => {
            if (!active) return;
            message.error(error instanceof Error ? error.message : "无法打开画布，请检查本地数据。");
            navigate("/canvas", { replace: true });
        });
        return () => { active = false; };
    }, [hydrated, history, navigate, openProject, projectId, updateProject]);

    useEffect(() => {
        if (!projectLoaded || isNodeDragging) return;
        if ((Object.keys(entry) as (keyof typeof entry)[]).some(key => savedEntry.current[key] !== entry[key])) {
            savedEntry.current = entry;
            updateProject(projectId, entry);
        }
        if (history.same(entry)) return;
        setHistoryState({ canUndo: true, canRedo: false });
        historyCommitTimerRef.current = setTimeout(() => {
            history.commit(entry);
            historyCommitTimerRef.current = null;
        }, 180);
        return () => {
            if (historyCommitTimerRef.current) clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
        };
    }, [entry, history, isNodeDragging, projectId, projectLoaded, updateProject]);

    useEffect(() => {
        if (!projectLoaded) return;
        if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = null;
        const previous = savedViewport.current;
        if (previous.x === viewport.x && previous.y === viewport.y && previous.k === viewport.k) return;
        viewportSaveTimerRef.current = setTimeout(() => {
            savedViewport.current = viewportRef.current;
            updateProject(projectId, { viewport: viewportRef.current });
            viewportSaveTimerRef.current = null;
        }, 500);
    }, [projectId, projectLoaded, updateProject, viewport]);
    useEffect(() => () => {
        if (!viewportSaveTimerRef.current) return;
        clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = null;
        // A conflict fork may have switched the store back to the library already.
        const project = openProject(projectId);
        if (project && !project.summary) updateProject(projectId, { viewport: viewportRef.current });
    }, [openProject, projectId, updateProject]);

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


    const stepHistory = useCallback((direction: "undo" | "redo") => {
        const saving = Object.entries(useVideoDeliveries.getState()).some(([key, transfer]) =>
            transfer.status === "saving" && JSON.parse(key)[0] === projectId);
        const busy = useGenerationTaskStore.getState().tasks.some((task) =>
            task.projectId === projectId && (task.status === "queued" || task.status === "running"));
        if (saving || busy || isNodeDragging) {
            message.warning(t("canvas.historyBusy"));
            return;
        }
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
            history.commit(entry);
        }
        const target = history.step(direction, (snapshot) => ({ ...snapshot, nodes: resetInterruptedGeneration(snapshot.nodes) }));
        if (!target) return;
        setNodes(target.nodes);
        setConnections(target.connections);
        setChatSessions(target.chatSessions);
        setActiveChatId(target.activeChatId);
        setBackgroundMode(target.backgroundMode);
        setShowImageInfo(target.showImageInfo);
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setHistoryState(history.state());
    }, [entry, history, isNodeDragging, message, projectId, t]);
    const undoCanvas = useCallback(() => stepHistory("undo"), [stepHistory]);
    const redoCanvas = useCallback(() => stepHistory("redo"), [stepHistory]);

    return {
        nodes, setNodes, nodesRef, connections, setConnections, connectionsRef, viewport, setViewport, viewportRef,
        selectedNodeIds, setSelectedNodeIds, selectedConnectionId, setSelectedConnectionId, contextMenu, setContextMenu,
        backgroundMode, setBackgroundMode, showImageInfo, setShowImageInfo, projectLoaded, historyState, undoCanvas, redoCanvas,
    };
}
