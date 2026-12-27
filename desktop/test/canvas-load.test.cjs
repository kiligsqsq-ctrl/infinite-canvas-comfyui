const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource, stubs, mk, edge } = require("./canvas-harness.cjs");

function graph(length) {
    const nodes = Array.from({ length }, (_, i) => ({
        ...mk("n" + i, "video"), width: 360, height: 202,
        position: { x: (i % 100 - 50) * 444, y: (Math.floor(i / 100) - 50) * 324 },
    }));
    const edges = nodes.slice(1).map((node, i) => edge(nodes[i].id, node.id));
    nodes.push({ ...nodes[0], id: "group", width: 1e9, height: 1e9 });
    nodes[10].metadata.groupId = "group";
    edges.push(edge("n0", "n" + (length - 1)), edge("removed", "n1"));
    return { nodes, edges };
}

test("partitioned view agrees with the full scan including oversize groups, negative cells and long crossing edges", () => {
    const { buildCanvasViewportIndex } = loadSource("lib/canvas/canvas-viewport-index.ts", stubs);
    const { nodes, edges } = graph(10000);
    const map = new Map(nodes.map(node => [node.id, node]));
    const collapsed = new Set(["group"]);
    const query = buildCanvasViewportIndex(nodes, edges, map, collapsed);
    const full = buildCanvasViewportIndex(nodes, edges, map, collapsed, true);
    for (let i = 0; i < 160; i++) {
        const viewLeft = Math.floor(Math.sin(i) * 20000), viewTop = Math.floor(Math.cos(i) * 16500);
        const size = i === 5 ? 2e8 : 80 + i * 19;
        const bounds = { viewLeft, viewRight: viewLeft + size, viewTop, viewBottom: viewTop + size };
        const actual = query(bounds);
        assert.deepEqual(actual, full(bounds));
        assert.ok(!actual.visibleNodes.includes(nodes[10]));
    }
    const center = query({ viewLeft: -100, viewTop: -100, viewBottom: 100, viewRight: 100 });
    assert.ok(center.visibleConnections.includes(edges.at(-2)));
    assert.ok(center.visibleNodes.includes(nodes.at(-1)));
});

test("invisible videos do not decode, keep playhead on return, and release observation after unmount", () => {
    let report, detached = 0;
    class Observer {
        constructor(cb) { report = cb; }
        observe() {}
        unobserve() { detached++; }
        disconnect() {}
    }
    const document = Object.assign(new EventTarget(), { hidden: false });
    const { attachVisibleVideo } = loadSource("lib/canvas/visible-video.ts", {}, { document, IntersectionObserver: Observer });
    let pauses = 0;
    const element = Object.assign(new EventTarget(), {
        currentTime: 0, duration: 10, pause() { pauses++; },
        load() { this.currentTime = 0; }, removeAttribute(name) { delete this[name]; },
    });
    const attach = () => attachVisibleVideo(element, "blob:test");
    const seen = (visible) => report([{ target: element, isIntersecting: visible }]);
    const release = attach();
    seen(false);
    assert.equal(element.src, undefined);
    seen(true);
    assert.equal(element.src, "blob:test");
    element.currentTime = 5;
    document.fullscreenElement = element;
    seen(false);
    assert.equal(pauses, 0);
    document.fullscreenElement = null;
    document.dispatchEvent(new Event("fullscreenchange"));
    assert.equal(pauses, 1);
    assert.equal(element.src, undefined);
    seen(true);
    element.dispatchEvent(new Event("loadedmetadata"));
    assert.equal(element.currentTime, 5);
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(pauses, 2);
    release();
    assert.equal(detached, 1);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(element.src, undefined);
});

test("opening a heavy canvas reads in bounded batches and never fetches old videos or changes order", async () => {
    let count = 0, active = 0, peak = 0;
    const { hydrateCanvasImages } = loadSource("lib/canvas/canvas-generation-helpers.ts", {
        ...stubs, "@/lib/canvas/canvas-node-factory": {},
        "@/services/file-storage": { resolveMediaUrl: async key => {
            count++;
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setImmediate(resolve));
            active--;
            return "blob:" + key;
        } },
    });
    const nodes = graph(1500).nodes.slice(0, -1);
    for (const n of nodes) {
        n.metadata.storageKey = "video:" + n.id;
        n.metadata.history = Array.from({ length: 8 }, (_, i) => ({ storageKey: "old:" + n.id + ":" + i }));
    }
    const hydrated = await hydrateCanvasImages(nodes);
    assert.equal(count, nodes.length);
    assert.ok(peak >= 2 && peak <= 8);
    hydrated.forEach((node, i) => assert.equal(node.metadata.content, "blob:video:" + nodes[i].id));
});

test("opening a stored image is read-only; only legacy inline media requests persistence, once", async () => {
    let changes = 0, uploads = 0;
    const mark = () => { changes++; };
    const { hydrateCanvasImages, hydrateAssistantImages } = loadSource("lib/canvas/canvas-generation-helpers.ts", {
        ...stubs,
        "@/services/file-storage": {},
        "@/lib/canvas/canvas-node-factory": { imageMetadata: file => ({ content: file.url, storageKey: file.storageKey }) },
        "@/services/image-storage": {
            resolveImageUrl: async key => "blob:" + key,
            uploadImage: async () => ({ storageKey: "image:" + ++uploads, url: "blob:stored" }),
        },
    });
    const dataUrl = "data:image/png;base64,AAAA";
    const nodes = await hydrateCanvasImages([
        { type: "image", metadata: { storageKey: "image:existing" } },
        { type: "image", metadata: { content: dataUrl } },
    ], mark);
    const sessions = await hydrateAssistantImages([{ messages: [{ references: [{ dataUrl }] }] }], mark);
    assert.deepEqual([uploads, changes], [2, 2]);
    assert.equal(nodes[1].metadata.storageKey, "image:1");
    assert.equal(sessions[0].messages[0].references[0].storageKey, "image:2");
    await hydrateCanvasImages(nodes, mark);
    await hydrateAssistantImages(sessions, mark);
    assert.deepEqual([uploads, changes], [2, 2]);
});
