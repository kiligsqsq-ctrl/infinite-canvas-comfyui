import { useState } from "react";
import { Modal } from "antd";
import { useTranslation } from "react-i18next";

export type CompareImage = { id: string; title: string; url: string };

// Image comparison, modelled after T8-penguin-canvas `ImageCompareNode` (slider / side-by-side).
export function CanvasImageCompareModal({ images, onClose }: { images: [CompareImage, CompareImage]; onClose: () => void }) {
    const { t } = useTranslation();
    const [mode, setMode] = useState<"side" | "slider">("slider");
    const [split, setSplit] = useState(50);
    const [first, second] = images;

    const modeButton = (active: boolean) =>
        `rounded-full border px-3 py-1 text-xs transition ${active ? "border-amber-500 text-amber-500" : "border-stone-300 text-stone-500 dark:border-stone-600 dark:text-stone-400"}`;

    return (
        <Modal open onCancel={onClose} footer={null} width={980} title={t("canvas.compare.title")} destroyOnHidden>
            <div className="mb-3 flex items-center gap-2">
                <button type="button" className={modeButton(mode === "slider")} onClick={() => setMode("slider")}>
                    {t("canvas.compare.slider")}
                </button>
                <button type="button" className={modeButton(mode === "side")} onClick={() => setMode("side")}>
                    {t("canvas.compare.sideBySide")}
                </button>
            </div>

            {mode === "side" ? (
                <div className="grid grid-cols-2 gap-3">
                    {[first, second].map((image) => (
                        <figure key={image.id} className="min-w-0">
                            <img src={image.url} alt={image.title} className="w-full rounded-lg bg-black object-contain" />
                            <figcaption className="mt-1 truncate text-center text-xs text-stone-500">{image.title}</figcaption>
                        </figure>
                    ))}
                </div>
            ) : (
                <div className="relative overflow-hidden rounded-lg bg-black" style={{ height: "min(70vh, 720px)" }}>
                    <img src={second.url} alt={second.title} className="absolute inset-0 h-full w-full object-contain" />
                    <img src={first.url} alt={first.title} className="absolute inset-0 h-full w-full object-contain" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} />
                    <div className="absolute inset-y-0 w-0.5 bg-amber-400" style={{ left: `${split}%` }} />
                    <input
                        type="range"
                        min={0}
                        max={100}
                        value={split}
                        onChange={(event) => setSplit(Number(event.target.value))}
                        aria-label={t("canvas.compare.title")}
                        className="absolute bottom-2 left-1/2 w-2/3 -translate-x-1/2 cursor-ew-resize"
                    />
                </div>
            )}
        </Modal>
    );
}
