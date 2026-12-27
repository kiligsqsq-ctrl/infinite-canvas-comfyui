const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource, stubs } = require("./canvas-harness.cjs");

// Independent stores, one simulated transactional database.
function fixture() {
    const data = new Map(), key = "infinite-canvas:canvas_store";
    let next = 0;
    const seq = () => "id" + ++next;
    const tick = () => new Promise(ok => setImmediate(ok));
    function newReq(read) {
        const request = {};
        queueMicrotask(() => { request.result = read(); request.onsuccess(); });
        return request;
    }
    const disk = {
        getItem: async k => structuredClone(data.get(k) ?? null),
        ready: async () => {}, driver: () => "idb", INDEXEDDB: "idb",
    };
    function transaction() {
        const changes = new Map(data);
        let aborted = false;
        const tx = {
            objectStore: () => ({
                get: k => newReq(() => structuredClone(data.get(k))),
                put: (v, k) => changes.set(k, structuredClone(v)),
                add(v, k) {
                    if (changes.has(k)) throw Error("exists");
                    changes.set(k, structuredClone(v));
                },
                delete: k => changes.delete(k),
            }),
            abort() { aborted = true; queueMicrotask(() => tx.onabort()); },
        };
        setImmediate(() => {
            if (aborted) return;
            data.clear();
            for (const [k, v] of changes) data.set(k, v);
            tx.oncomplete();
        });
        return tx;
    }
    const indexedDB = { open: () => newReq(() => ({ close() {}, transaction })) };
    const storage = loadSource("services/canvas-project-storage.ts", {
        localforage: { default: disk }, nanoid: { nanoid: seq },
    }, { indexedDB });
    const tab = () => loadSource("stores/canvas/use-canvas-store.ts", {
        ...stubs,
        zustand: require("../../web/node_modules/zustand"),
        "zustand/middleware": require("../../web/node_modules/zustand/middleware"),
        nanoid: { nanoid: seq },
        "@/lib/localforage-storage": { primaryLocalForageStorage: disk },
        "@/services/canvas-history-storage": { saveCanvasVersion: async () => {} },
        "@/services/canvas-project-storage": storage,
    });

    const body = id => data.get(key + ":project:" + id);
    return { data, tab, key, body, tick };
}

test("independent windows can alternate edits without losing foreign changes; same-ID conflicts cannot overwrite newer bodies", async () => {
    const { data, key, tab, body, tick } = fixture();
    const first = tab();
    await tick();
    const a = first.useCanvasStore.getState().createProject("A");
    const b = first.useCanvasStore.getState().createProject("B");
    await first.flushCanvasSave();
    const x = tab(), y = tab(), z = tab();
    await tick();
    await x.loadCanvasProject(a);
    await y.loadCanvasProject(b);
    await z.loadCanvasProject(a);
    for (let i = 1; i <= 4; i++) {
        x.useCanvasStore.getState().renameProject(a, "A" + i);
        await x.flushCanvasSave();
        y.useCanvasStore.getState().renameProject(b, "B" + i);
        await y.flushCanvasSave();
        assert.equal(y.useCanvasSaveStatus.getState().status, "saved");
        assert.deepEqual([body(a).title, body(b).title], ["A" + i, "B" + i]);
    }
    const c = x.useCanvasStore.getState().createProject("C");
    await x.flushCanvasSave();
    y.useCanvasStore.getState().deleteProjects([b]);
    await y.flushCanvasSave();
    assert.deepEqual(JSON.parse(data.get(key)).ids, [c, a]);
    z.useCanvasStore.getState().renameProject(a, "edit in Z");
    await z.flushCanvasSave();
    assert.equal(z.useCanvasSaveStatus.getState().status, "failed");
    assert.equal(body(a).title, "A4");
    assert.equal(z.useCanvasStore.getState().openProject(a).title, "edit in Z");
    assert.ok(!body(b));
    assert.ok(z.useCanvasSaveStatus.getState().conflict);
    await z.saveConflictCopies();
    const copy = JSON.parse(data.get(key)).ids[0];
    assert.equal(body(copy).title, "edit in Z（冲突副本）");
    assert.equal(body(a).title, "A4");
    assert.equal(z.useCanvasSaveStatus.getState().status, "saved");
});

test("refreshing an idle library sees other windows without writing, losing a local draft or racing navigation", async () => {
    const { data, tab, key, tick, body } = fixture();
    const writer = tab(), viewer = tab();
    await tick();
    const a = writer.useCanvasStore.getState().createProject("A");
    await writer.flushCanvasSave();
    const original = data.get(key);
    await viewer.refreshCanvasCatalog(() => false);
    assert.ok(!viewer.useCanvasStore.getState().openProject(a));
    await viewer.refreshCanvasCatalog(() => true);
    assert.equal(viewer.useCanvasStore.getState().openProject(a).title, "A");
    assert.equal(data.get(key), original);
    await viewer.loadCanvasProject(a);
    writer.useCanvasStore.getState().renameProject(a, "A-2");
    await writer.flushCanvasSave();
    await viewer.refreshCanvasCatalog(() => true);
    assert.equal((await viewer.loadCanvasProject(a)).title, "A-2");
    viewer.useCanvasStore.getState().renameProject(a, "draft");
    writer.useCanvasStore.getState().renameProject(a, "A-3");
    await writer.flushCanvasSave();
    await viewer.refreshCanvasCatalog(() => true);
    assert.equal(viewer.useCanvasStore.getState().openProject(a).title, "draft");
    await viewer.flushCanvasSave();
    assert.equal(body(a).title, "A-3");
    assert.equal(viewer.useCanvasSaveStatus.getState().conflict, true);
});
