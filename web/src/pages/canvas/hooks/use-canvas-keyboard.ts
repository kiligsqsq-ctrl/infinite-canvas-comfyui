import { useEffect } from "react";
import { matchesShortcut, type CanvasShortcutMap } from "@/lib/canvas/canvas-shortcuts";
import { useCanvasDocument } from "./use-canvas-document";



export function useCanvasKeyboard(
    canvas: ReturnType<typeof useCanvasDocument>,
    shortcuts: CanvasShortcutMap,
    actions: {
        copySelectedNodes: () => void;
        pasteCopiedNodes: () => boolean;
        pasteSystemClipboard: () => Promise<unknown>;
        deleteNodes: (ids: Set<string>) => void;
        deleteConnection: (id: string) => void;
        moveSelectedNodesBy: (dx: number, dy: number) => void;
        clearSelectionBox: () => void;
        escape: () => void;
    },
) {
    const { undoCanvas, redoCanvas, selectedNodeIds, selectedConnectionId, setSelectedNodeIds, setSelectedConnectionId, setContextMenu, nodesRef } = canvas;
    const { copySelectedNodes, pasteCopiedNodes, pasteSystemClipboard, deleteNodes, deleteConnection, moveSelectedNodesBy, clearSelectionBox, escape } = actions;
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (document.fullscreenElement || event.target instanceof HTMLMediaElement) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,select,[contenteditable='true'],[data-canvas-shortcuts-ignore],.ant-modal,.ant-drawer,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown")) return;

            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;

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
                clearSelectionBox();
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
                if (selectedNodeIds.size) {
                    event.preventDefault();
                    deleteNodes(new Set(selectedNodeIds));
                } else if (selectedConnectionId) {
                    event.preventDefault();
                    deleteConnection(selectedConnectionId);
                }
            }

            if (!isModifierShortcut && !event.altKey && (key === "arrowleft" || key === "arrowright" || key === "arrowup" || key === "arrowdown")) {
                if (!selectedNodeIds.size) return;
                event.preventDefault();
                const step = event.shiftKey ? 10 : 1;
                const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
                const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
                moveSelectedNodesBy(dx, dy);
                return;
            }

            if (event.key === "Escape") {
                escape();
            }
        };

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [copySelectedNodes, deleteConnection, deleteNodes, moveSelectedNodesBy, pasteCopiedNodes, pasteSystemClipboard, redoCanvas, selectedConnectionId, selectedNodeIds, shortcuts, clearSelectionBox, escape, undoCanvas, setSelectedNodeIds, setSelectedConnectionId, setContextMenu, nodesRef]);
}
