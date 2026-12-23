// Canvas snapshots are immutable. Compare the fields, not the wrapper created by React.
export function createEditHistory<T extends object>(initial: T) {
    let current = initial;
    const past: T[] = [];
    const future: T[] = [];
    const keys = Object.keys(initial) as (keyof T)[];
    const same = (next: T) => keys.every((key) => current[key] === next[key]);
    return {
        same,
        snapshots: () => [current, ...past, ...future],
        reset(next: T) {
            current = next;
            past.length = future.length = 0;
        },
        commit(next: T) {
            if (same(next)) return;
            past.push(current);
            if (past.length > 200) past.shift();
            future.length = 0;
            current = next;
        },
        step(direction: "undo" | "redo", restore: (entry: T) => T) {
            const undo = direction === "undo";
            const target = (undo ? past : future).pop();
            if (!target) return;
            (undo ? future : past).push(current);
            current = restore(target);
            return current;
        },
        state: () => ({ canUndo: past.length > 0, canRedo: future.length > 0 }),
    };
}
