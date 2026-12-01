// Customizable canvas shortcuts, adapted from T8-penguin-canvas `keyboardShortcuts` (validation + conflict detection).
export type CanvasShortcutAction = "undo" | "redo" | "selectAll" | "copy" | "paste" | "delete";

export type CanvasShortcutCombo = {
    ctrl: boolean;
    shift: boolean;
    alt: boolean;
    key: string;
};

export type CanvasShortcutMap = Record<CanvasShortcutAction, CanvasShortcutCombo[]>;

export type CanvasShortcutConflict = { action: CanvasShortcutAction; combo: CanvasShortcutCombo };

export const CANVAS_SHORTCUT_STORAGE_KEY = "canvas-shortcuts-v1";

export const CANVAS_SHORTCUT_ACTIONS: Array<{ action: CanvasShortcutAction; labelKey: string }> = [
    { action: "undo", labelKey: "canvas.shortcutSettings.undo" },
    { action: "redo", labelKey: "canvas.shortcutSettings.redo" },
    { action: "selectAll", labelKey: "canvas.shortcutSettings.selectAll" },
    { action: "copy", labelKey: "canvas.shortcutSettings.copy" },
    { action: "paste", labelKey: "canvas.shortcutSettings.paste" },
    { action: "delete", labelKey: "canvas.shortcutSettings.delete" },
];

export const DEFAULT_CANVAS_SHORTCUTS: CanvasShortcutMap = {
    undo: [{ ctrl: true, shift: false, alt: false, key: "z" }],
    redo: [
        { ctrl: true, shift: false, alt: false, key: "y" },
        { ctrl: true, shift: true, alt: false, key: "z" },
    ],
    selectAll: [{ ctrl: true, shift: false, alt: false, key: "a" }],
    copy: [{ ctrl: true, shift: false, alt: false, key: "c" }],
    paste: [{ ctrl: true, shift: false, alt: false, key: "v" }],
    delete: [
        { ctrl: false, shift: false, alt: false, key: "delete" },
        { ctrl: false, shift: false, alt: false, key: "backspace" },
    ],
};

function cloneCombo(combo: CanvasShortcutCombo): CanvasShortcutCombo {
    return { ctrl: combo.ctrl, shift: combo.shift, alt: combo.alt, key: combo.key };
}

function cloneMap(map: CanvasShortcutMap): CanvasShortcutMap {
    return {
        undo: map.undo.map(cloneCombo),
        redo: map.redo.map(cloneCombo),
        selectAll: map.selectAll.map(cloneCombo),
        copy: map.copy.map(cloneCombo),
        paste: map.paste.map(cloneCombo),
        delete: map.delete.map(cloneCombo),
    };
}

function normalizeKey(key: string) {
    return key.toLowerCase() === " " ? "space" : key.toLowerCase();
}

export function comboKey(combo: CanvasShortcutCombo) {
    return `${combo.ctrl ? "ctrl+" : ""}${combo.alt ? "alt+" : ""}${combo.shift ? "shift+" : ""}${normalizeKey(combo.key)}`;
}

export function comboLabel(combo: CanvasShortcutCombo) {
    const parts: string[] = [];
    if (combo.ctrl) parts.push("Ctrl");
    if (combo.alt) parts.push("Alt");
    if (combo.shift) parts.push("Shift");
    const key = normalizeKey(combo.key);
    parts.push(key.length === 1 ? key.toUpperCase() : key === "space" ? "Space" : key.charAt(0).toUpperCase() + key.slice(1));
    return parts.join(" + ");
}

// Only modifier combos or dedicated keys are allowed, so plain typing never triggers an action.
export function validateShortcutCombo(combo: CanvasShortcutCombo): { ok: true } | { ok: false; reason: "modifierRequired" | "reserved" } {
    const key = normalizeKey(combo.key);
    if (!key || key === "control" || key === "shift" || key === "alt" || key === "meta") return { ok: false, reason: "reserved" };
    if (!combo.ctrl && !combo.alt && !combo.shift && !["delete", "backspace"].includes(key)) return { ok: false, reason: "modifierRequired" };
    return { ok: true };
}

export function findShortcutConflicts(map: CanvasShortcutMap, action: CanvasShortcutAction, combos: CanvasShortcutCombo[]): CanvasShortcutConflict[] {
    const keys = new Set(combos.map(comboKey));
    const conflicts: CanvasShortcutConflict[] = [];
    for (const [otherAction, otherCombos] of Object.entries(map) as Array<[CanvasShortcutAction, CanvasShortcutCombo[]]>) {
        if (otherAction === action) continue;
        for (const combo of otherCombos) {
            if (keys.has(comboKey(combo))) conflicts.push({ action: otherAction as CanvasShortcutAction, combo });
        }
    }
    return conflicts;
}

export function matchesShortcut(event: KeyboardEvent, combos: CanvasShortcutCombo[] | undefined) {
    if (!combos?.length) return false;
    const ctrl = event.metaKey || event.ctrlKey;
    const key = normalizeKey(event.key);
    return combos.some((combo) => combo.ctrl === ctrl && combo.shift === event.shiftKey && combo.alt === event.altKey && normalizeKey(combo.key) === key);
}

export function captureComboFromEvent(event: KeyboardEvent): CanvasShortcutCombo | null {
    const key = normalizeKey(event.key);
    if (!key) return null;
    return { ctrl: event.metaKey || event.ctrlKey, shift: event.shiftKey, alt: event.altKey, key };
}

export function loadCanvasShortcuts(): CanvasShortcutMap {
    const fallback = cloneMap(DEFAULT_CANVAS_SHORTCUTS);
    try {
        const raw = window.localStorage.getItem(CANVAS_SHORTCUT_STORAGE_KEY);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw) as Partial<CanvasShortcutMap>;
        const map = cloneMap(DEFAULT_CANVAS_SHORTCUTS);
        for (const action of Object.keys(DEFAULT_CANVAS_SHORTCUTS) as CanvasShortcutAction[]) {
            const value = parsed[action];
            if (!Array.isArray(value)) continue;
            const combos = value.filter((item): item is CanvasShortcutCombo => Boolean(item && typeof item === "object" && typeof item.key === "string"));
            if (combos.length) map[action] = combos;
        }
        return map;
    } catch {
        return fallback;
    }
}

export function saveCanvasShortcuts(map: CanvasShortcutMap) {
    try {
        window.localStorage.setItem(CANVAS_SHORTCUT_STORAGE_KEY, JSON.stringify(map));
    } catch {
        // Storage pressure must never break the canvas.
    }
}

export function resetCanvasShortcuts(): CanvasShortcutMap {
    const map = cloneMap(DEFAULT_CANVAS_SHORTCUTS);
    saveCanvasShortcuts(map);
    return map;
}
