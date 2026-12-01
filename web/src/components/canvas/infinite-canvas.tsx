import React, { useCallback, useEffect, useRef, useState } from "react";

import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import type { ViewportTransform } from "@/types/canvas";

type InfiniteCanvasProps = {
    containerRef: React.RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    tool: "select" | "pan";
    backgroundMode?: CanvasBackgroundMode;
    performanceMode?: "auto" | "balanced" | "performance";
    onCanvasLongPress?: (clientX: number, clientY: number) => void;
    onViewportChange: (viewport: ViewportTransform) => void;
    onCanvasMouseDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
    onCanvasDeselect?: () => void;
    onCanvasDoubleClick?: (event: React.MouseEvent<HTMLDivElement>) => void;
    onContextMenu?: (event: React.MouseEvent) => void;
    onDrop?: (event: React.DragEvent<HTMLDivElement>) => void;
    children: React.ReactNode;
};

export function InfiniteCanvas({ containerRef, viewport, tool, backgroundMode = "lines", performanceMode = "auto", onCanvasLongPress, onViewportChange, onCanvasMouseDown, onCanvasDeselect, onCanvasDoubleClick, onContextMenu, onDrop, children }: InfiniteCanvasProps) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const panState = useRef({
        isPanning: false,
        pointerId: null as number | null,
        button: 0,
        startX: 0,
        startY: 0,
        initialX: 0,
        initialY: 0,
        hasMoved: false,
        startedOnBackground: false,
    });
    const scaleRef = useRef(viewport.k);
    const viewportRef = useRef(viewport);
    const frameRef = useRef<number | null>(null);
    const nextViewportRef = useRef<ViewportTransform | null>(null);
    // Two-finger pinch zoom on touch screens.
    const pointersRef = useRef(new Map<number, { x: number; y: number }>());
    const pinchRef = useRef<{ distance: number; viewport: ViewportTransform } | null>(null);
    // Long-press listener for the radial quick-add menu.
    const longPressRef = useRef<{ timer: number; startX: number; startY: number } | null>(null);
    const [isSpacePressed, setIsSpacePressed] = useState(false);
    const [isControlPressed, setIsControlPressed] = useState(false);
    const [isPanning, setIsPanning] = useState(false);

    // Keep the latest callbacks in a ref so the window listeners never need re-registering.
    // Re-registering them mid-pan made pointerup get lost and left the canvas stuck to the cursor.
    const callbacksRef = useRef({ onViewportChange, onCanvasDeselect });
    useEffect(() => {
        callbacksRef.current = { onViewportChange, onCanvasDeselect };
    }, [onCanvasDeselect, onViewportChange]);

    useEffect(() => {
        scaleRef.current = viewport.k;
        viewportRef.current = viewport;
    }, [viewport]);

    useEffect(
        () => () => {
            if (frameRef.current) cancelAnimationFrame(frameRef.current);
            if (longPressRef.current) window.clearTimeout(longPressRef.current.timer);
        },
        [],
    );

    // Ends the current pan: drop the pending animation frame, commit the last viewport once,
    // release pointer capture and restore the cursor. Used by pointerup, pointercancel, blur and Space/Ctrl release.
    const stopPan = useCallback(
        (commit = true) => {
            const state = panState.current;
            if (frameRef.current) {
                cancelAnimationFrame(frameRef.current);
                frameRef.current = null;
            }
            const pending = nextViewportRef.current;
            nextViewportRef.current = null;
            if (commit && pending) callbacksRef.current.onViewportChange(pending);
            if (state.pointerId != null) {
                try {
                    containerRef.current?.releasePointerCapture(state.pointerId);
                } catch {
                    // Ignore: capture may already be released.
                }
            }
            state.isPanning = false;
            state.pointerId = null;
            setIsPanning(false);
            document.body.style.cursor = "";
        },
        [containerRef],
    );

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Control") setIsControlPressed(true);
            if (event.code !== "Space") return;
            const target = event.target instanceof Element ? event.target : null;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']")) return;
            event.preventDefault();
            setIsSpacePressed(true);
        };

        const handleKeyUp = (event: KeyboardEvent) => {
            if (event.code === "Space") {
                const target = event.target instanceof Element ? event.target : null;
                if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']"))) event.preventDefault();
                setIsSpacePressed(false);
                stopPan();
            }
            if (event.key === "Control") {
                setIsControlPressed(false);
                stopPan();
            }
        };

        const handleBlur = () => {
            setIsSpacePressed(false);
            setIsControlPressed(false);
            pointersRef.current.clear();
            pinchRef.current = null;
            stopPan();
        };

        window.addEventListener("keydown", handleKeyDown);
        window.addEventListener("keyup", handleKeyUp);
        window.addEventListener("blur", handleBlur);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("keyup", handleKeyUp);
            window.removeEventListener("blur", handleBlur);
        };
    }, [stopPan]);

    const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-canvas-no-zoom],.ant-modal,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown")) return;

        // Use the latest viewport from the ref: props may lag one frame behind while panning.
        const latest = viewportRef.current;
        const delta = -event.deltaY;
        const factor = Math.pow(1.1, delta / 100);
        const newScale = Math.min(Math.max(latest.k * factor, 0.05), 5);
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return;

        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;
        const worldX = (mouseX - latest.x) / latest.k;
        const worldY = (mouseY - latest.y) / latest.k;

        callbacksRef.current.onViewportChange({
            x: mouseX - worldX * newScale,
            y: mouseY - worldY * newScale,
            k: newScale,
        });
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "touch") {
            pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
            if (pointersRef.current.size >= 2) {
                const points = Array.from(pointersRef.current.values()).slice(0, 2);
                pinchRef.current = { distance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y), viewport: { ...viewportRef.current } };
                event.preventDefault();
                return;
            }
        }
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-connection-create-menu]")) return;
        const isMiddleButton = event.button === 1;
        // Middle-button panning works everywhere, including media and panel elements that opt out of canvas zoom.
        if (target?.closest("[data-canvas-no-zoom]") && !isMiddleButton) return;
        const isBackgroundClick = !target?.closest("[data-node-id],[data-connection-id]");
        const temporaryTool = event.ctrlKey || isSpacePressed;
        const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
        const shouldPan = isMiddleButton || (event.button === 0 && activeTool === "pan");

        // Hold left button on empty canvas to open the radial quick-add menu.
        if (onCanvasLongPress && event.button === 0 && isBackgroundClick && !shouldPan) {
            const startX = event.clientX;
            const startY = event.clientY;
            const cancelLongPress = () => {
                if (longPressRef.current) {
                    window.clearTimeout(longPressRef.current.timer);
                    longPressRef.current = null;
                }
                window.removeEventListener("pointermove", handleMove);
                window.removeEventListener("pointerup", handleRelease);
            };
            const handleMove = (moveEvent: PointerEvent) => {
                if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 6) cancelLongPress();
            };
            const handleRelease = () => cancelLongPress();
            const timer = window.setTimeout(() => {
                longPressRef.current = null;
                window.removeEventListener("pointermove", handleMove);
                window.removeEventListener("pointerup", handleRelease);
                onCanvasLongPress(startX, startY);
            }, 500);
            longPressRef.current = { timer, startX, startY };
            window.addEventListener("pointermove", handleMove);
            window.addEventListener("pointerup", handleRelease);
        }

        if (shouldPan) {
            event.preventDefault();
            try {
                event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
                // Ignore: some elements cannot capture.
            }
            const latest = viewportRef.current;
            panState.current = {
                isPanning: true,
                pointerId: event.pointerId,
                button: event.button,
                startX: event.clientX,
                startY: event.clientY,
                initialX: latest.x,
                initialY: latest.y,
                hasMoved: false,
                startedOnBackground: isBackgroundClick,
            };
            setIsPanning(true);
            document.body.style.cursor = "grabbing";
            return;
        }

        if (event.button === 0 && isBackgroundClick) {
            event.preventDefault();
            try {
                event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
                // Ignore: some elements cannot capture.
            }
            onCanvasMouseDown?.(event);
        }
    };

    const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-canvas-no-zoom],[data-node-id],[data-connection-id]")) return;
        onCanvasDoubleClick?.(event);
    };

    useEffect(() => {
        const handlePointerMove = (event: PointerEvent) => {
            if (event.pointerType === "touch") {
                if (pointersRef.current.has(event.pointerId)) pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
                const pinch = pinchRef.current;
                if (pinch && pointersRef.current.size >= 2) {
                    const points = Array.from(pointersRef.current.values()).slice(0, 2);
                    const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
                    const rect = containerRef.current?.getBoundingClientRect();
                    if (rect && pinch.distance > 0 && distance > 0) {
                        const factor = distance / pinch.distance;
                        const newScale = Math.min(Math.max(pinch.viewport.k * factor, 0.05), 5);
                        const centerX = (points[0].x + points[1].x) / 2 - rect.left;
                        const centerY = (points[0].y + points[1].y) / 2 - rect.top;
                        const worldX = (centerX - pinch.viewport.x) / pinch.viewport.k;
                        const worldY = (centerY - pinch.viewport.y) / pinch.viewport.k;
                        callbacksRef.current.onViewportChange({ x: centerX - worldX * newScale, y: centerY - worldY * newScale, k: newScale });
                    }
                    return;
                }
            }
            if (!panState.current.isPanning) return;
            if (panState.current.pointerId != null && event.pointerId !== panState.current.pointerId) return;
            // Missed pointerup (e.g. released outside the window): the button mask tells us the button is already up.
            const released = panState.current.button === 1 ? (event.buttons & 4) === 0 : (event.buttons & 1) === 0;
            if (released) {
                stopPan();
                return;
            }

            const dx = event.clientX - panState.current.startX;
            const dy = event.clientY - panState.current.startY;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                panState.current.hasMoved = true;
            }

            nextViewportRef.current = {
                x: panState.current.initialX + dx,
                y: panState.current.initialY + dy,
                k: scaleRef.current,
            };
            if (frameRef.current) return;
            frameRef.current = requestAnimationFrame(() => {
                frameRef.current = null;
                const next = nextViewportRef.current;
                if (next) callbacksRef.current.onViewportChange(next);
            });
        };

        const handlePointerUp = (event: PointerEvent) => {
            pointersRef.current.delete(event.pointerId);
            if (pointersRef.current.size < 2) pinchRef.current = null;
            if (!panState.current.isPanning) return;
            if (panState.current.pointerId != null && event.pointerId !== panState.current.pointerId) return;

            const { hasMoved, startedOnBackground, button } = panState.current;
            stopPan();
            // Only a left click on the background clears the selection; middle-button pans must not deselect.
            if (!hasMoved && startedOnBackground && button === 0) callbacksRef.current.onCanvasDeselect?.();
        };

        const handlePointerCancel = () => {
            pointersRef.current.clear();
            pinchRef.current = null;
            stopPan();
        };

        window.addEventListener("pointermove", handlePointerMove);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", handlePointerCancel);
        window.addEventListener("blur", handlePointerCancel);
        return () => {
            window.removeEventListener("pointermove", handlePointerMove);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", handlePointerCancel);
            window.removeEventListener("blur", handlePointerCancel);
        };
    }, [stopPan]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        // Prevent canvas scrolling from moving the page while preserving native scrolling inside overlays and dialogs.
        const preventWheelScroll = (event: WheelEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("[data-canvas-no-zoom],.ant-modal,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown")) return;
            event.preventDefault();
        };
        // Swallow the middle-button default behaviour (autoscroll / paste on some platforms).
        const preventAuxClick = (event: MouseEvent) => {
            if (event.button === 1) event.preventDefault();
        };
        container.addEventListener("wheel", preventWheelScroll, { passive: false });
        container.addEventListener("auxclick", preventAuxClick);
        return () => {
            container.removeEventListener("wheel", preventWheelScroll);
            container.removeEventListener("auxclick", preventAuxClick);
        };
    }, [containerRef]);

    const temporaryTool = isControlPressed || isSpacePressed;
    const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
    const cursor = isPanning ? "grabbing" : activeTool === "pan" ? "grab" : undefined;

    return (
        <div
            ref={containerRef}
            className="relative h-full w-full select-none overflow-hidden"
            data-canvas-performance={performanceMode}
            style={{ background: theme.canvas.background, cursor }}
            onPointerDown={handlePointerDown}
            onDoubleClick={handleDoubleClick}
            onWheel={handleWheel}
            onAuxClick={(event) => event.preventDefault()}
            onContextMenu={onContextMenu}
            onDragOver={(event) => event.preventDefault()}
            onDrop={onDrop}
        >
            <CanvasGrid viewport={viewport} mode={backgroundMode} />
            <div
                className="absolute origin-top-left"
                style={{
                    transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.k})`,
                }}
            >
                {children}
            </div>
        </div>
    );
}

function CanvasGrid({ viewport, mode }: { viewport: ViewportTransform; mode: CanvasBackgroundMode }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    if (mode === "blank") return null;

    const gridSize = 48 * viewport.k;
    const x = viewport.x % gridSize;
    const y = viewport.y % gridSize;
    const dotSize = viewport.k < 0.12 ? 0.8 : 1.15;
    const backgroundImage =
        mode === "dots" ? `radial-gradient(circle, ${theme.canvas.dot} ${dotSize}px, transparent ${dotSize + 0.2}px)` : `linear-gradient(${theme.canvas.line} 1px, transparent 1px), linear-gradient(90deg, ${theme.canvas.line} 1px, transparent 1px)`;

    return (
        <div
            className="pointer-events-none absolute inset-0 opacity-40"
            style={{
                backgroundImage,
                backgroundSize: `${gridSize}px ${gridSize}px`,
                backgroundPosition: `${x}px ${y}px`,
            }}
        />
    );
}
