import { useEffect } from "react";
import type { LucideIcon } from "lucide-react";
import { AudioLines, Image as ImageIcon, Settings2, Type, Video } from "lucide-react";
import { useTranslation } from "react-i18next";
import { CanvasNodeType } from "@/types/canvas";

// Long-press radial menu, adapted from T8-penguin-canvas `radialMenu`: hold on empty canvas to add a node quickly.
const RADIAL_ITEMS: Array<{ type: CanvasNodeType; labelKey: string; icon: LucideIcon }> = [
    { type: CanvasNodeType.Image, labelKey: "canvas.radial.image", icon: ImageIcon },
    { type: CanvasNodeType.Text, labelKey: "canvas.radial.text", icon: Type },
    { type: CanvasNodeType.Video, labelKey: "canvas.radial.video", icon: Video },
    { type: CanvasNodeType.Audio, labelKey: "canvas.radial.audio", icon: AudioLines },
    { type: CanvasNodeType.Config, labelKey: "canvas.radial.config", icon: Settings2 },
];
const RADIUS = 92;

export function CanvasRadialMenu({ x, y, onSelect, onClose }: { x: number; y: number; onSelect: (type: CanvasNodeType) => void; onClose: () => void }) {
    const { t } = useTranslation();

    useEffect(() => {
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === "Escape") onClose();
        };
        window.addEventListener("keydown", closeOnEscape);
        return () => window.removeEventListener("keydown", closeOnEscape);
    }, [onClose]);

    return (
        <div className="fixed inset-0 z-[80]" onPointerDown={onClose} onContextMenu={(event) => event.preventDefault()}>
            <div className="absolute" style={{ left: x, top: y }} onPointerDown={(event) => event.stopPropagation()}>
                <div className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/15 bg-black/30 shadow-xl" style={{ width: RADIUS * 2 + 64, height: RADIUS * 2 + 64 }} />
                {RADIAL_ITEMS.map((item, index) => {
                    const angle = (Math.PI * 2 * index) / RADIAL_ITEMS.length - Math.PI / 2;
                    const Icon = item.icon;
                    return (
                        <button
                            key={item.type}
                            type="button"
                            className="absolute grid size-11 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-white/20 bg-stone-800 text-stone-100 shadow-lg transition hover:scale-110 hover:bg-amber-600"
                            style={{ left: Math.cos(angle) * RADIUS, top: Math.sin(angle) * RADIUS }}
                            title={t(item.labelKey)}
                            onClick={() => onSelect(item.type)}
                        >
                            <Icon className="size-5" />
                        </button>
                    );
                })}
                <div className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/50 px-2 py-1 text-[10px] text-white/80" style={{ top: RADIUS + 40 }}>
                    {t("canvas.radial.hint")}
                </div>
            </div>
        </div>
    );
}
