import { useEffect, useState } from "react";
import { Modal } from "antd";
import { useTranslation } from "react-i18next";

import {
    CANVAS_SHORTCUT_ACTIONS,
    captureComboFromEvent,
    comboLabel,
    findShortcutConflicts,
    resetCanvasShortcuts,
    saveCanvasShortcuts,
    validateShortcutCombo,
    type CanvasShortcutAction,
    type CanvasShortcutMap,
} from "@/lib/canvas/canvas-shortcuts";

export function CanvasShortcutSettings({ open, shortcuts, onClose, onChange }: { open: boolean; shortcuts: CanvasShortcutMap; onClose: () => void; onChange: (map: CanvasShortcutMap) => void }) {
    const { t } = useTranslation();
    const [capturing, setCapturing] = useState<CanvasShortcutAction | null>(null);
    const [feedback, setFeedback] = useState("");

    useEffect(() => {
        if (!open) {
            setCapturing(null);
            setFeedback("");
        }
    }, [open]);

    useEffect(() => {
        if (!open || !capturing) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Escape") {
                setCapturing(null);
                setFeedback("");
                return;
            }
            const combo = captureComboFromEvent(event);
            if (!combo) return;
            const validation = validateShortcutCombo(combo);
            if (!validation.ok) {
                setFeedback(t("canvas.shortcutSettings.modifierRequired"));
                return;
            }
            const conflicts = findShortcutConflicts(shortcuts, capturing, [combo]);
            if (conflicts.length) {
                setFeedback(t("canvas.shortcutSettings.conflict", { action: t(`canvas.shortcutSettings.${conflicts[0].action}`) }));
                return;
            }
            const next: CanvasShortcutMap = { ...shortcuts, [capturing]: [combo] };
            saveCanvasShortcuts(next);
            onChange(next);
            setCapturing(null);
            setFeedback(t("canvas.shortcutSettings.saved"));
        };
        window.addEventListener("keydown", handleKeyDown, true);
        return () => window.removeEventListener("keydown", handleKeyDown, true);
    }, [capturing, onChange, open, shortcuts, t]);

    return (
        <Modal open={open} onCancel={onClose} footer={null} title={t("canvas.shortcutSettings.title")} width={520} destroyOnHidden>
            <div className="space-y-1.5 pt-1">
                {CANVAS_SHORTCUT_ACTIONS.map(({ action, labelKey }) => (
                    <div key={action} className="flex items-center justify-between gap-2 rounded-lg border border-stone-200 px-3 py-2 text-sm dark:border-stone-700">
                        <span>{t(labelKey)}</span>
                        <span className="flex items-center gap-2">
                            <span className="rounded bg-stone-100 px-2 py-0.5 font-mono text-xs text-stone-600 dark:bg-stone-800 dark:text-stone-300">
                                {capturing === action ? t("canvas.shortcutSettings.pressKeys") : shortcuts[action].map((combo) => comboLabel(combo)).join(" / ") || "-"}
                            </span>
                            <button type="button" className="rounded border border-stone-300 px-2 py-0.5 text-xs hover:bg-stone-100 dark:border-stone-600 dark:hover:bg-stone-800" onClick={() => setCapturing(action)}>
                                {t("canvas.shortcutSettings.change")}
                            </button>
                        </span>
                    </div>
                ))}
            </div>
            <div className="mt-3 flex items-center justify-between">
                <span className="text-xs text-amber-600">{feedback}</span>
                <button
                    type="button"
                    className="rounded border border-stone-300 px-3 py-1 text-xs hover:bg-stone-100 dark:border-stone-600 dark:hover:bg-stone-800"
                    onClick={() => {
                        const next = resetCanvasShortcuts();
                        onChange(next);
                        setCapturing(null);
                        setFeedback(t("canvas.shortcutSettings.resetDone"));
                    }}
                >
                    {t("canvas.shortcutSettings.reset")}
                </button>
            </div>
        </Modal>
    );
}
