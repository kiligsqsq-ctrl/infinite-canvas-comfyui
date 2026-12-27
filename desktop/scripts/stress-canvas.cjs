// Opt-in soak test. Synthetic graph and blobs only: no user profile, disk writes, HTTP or GPU jobs.
const assert = require("node:assert/strict");
const { loadSource, mk, edge, stubs } = require("../test/canvas-harness.cjs");
const { buildCanvasViewportIndex } = loadSource("lib/canvas/canvas-viewport-index.ts");
const { createEditHistory } = loadSource("lib/canvas/canvas-edit-history.ts");
const { replaceVideoContent } = loadSource("lib/canvas/video-node-result.ts", stubs);
const live = new Set();
const cache = loadSource("services/media-url-cache.ts", {}, { URL: {
    createObjectURL(blob) { const url = URL.createObjectURL(blob); live.add(url); return url; },
    revokeObjectURL(url) { assert.ok(live.delete(url)); URL.revokeObjectURL(url); },
} });
const MiB = 1024 * 1024;
const rounds = Number(process.argv[2] || 200);
assert.ok(Number.isInteger(rounds) && rounds >= 20 && rounds <= 20000, "Use 20–20000 rounds.");
assert.ok(global.gc, "Run with node --expose-gc");
const input = new Uint8Array(256 * 1024);
const reads = { count: 0 };
async function readBlob() { reads.count++; return new Blob([input], { type: "video/mp4" }); }
let views = 0;
async function session(i) {
    const nodes = Array.from({ length: 3000 }, (_, j) => ({
        ...mk("n" + j, "video"), width: 360, height: 202,
        position: { x: (j % 60) * 464, y: Math.floor(j / 60) * 320 },
    }));
    const edges = nodes.slice(1).map((node, j) => edge(nodes[j].id, node.id));
    const query = buildCanvasViewportIndex(nodes, edges, new Map(nodes.map(node => [node.id, node])), new Set());
    for (let j = 0; j < 80; j++) {
        const x = (i * 953 + j * 377) % 24400, y = (i * 97 + j * 197) % 13400;
        const result = query({ viewLeft: x, viewRight: x + 1920, viewTop: y, viewBottom: y + 1080 });
        assert.ok(result.visibleNodes.length && result.visibleConnections.length);
        views++;
    }
    const history = createEditHistory({ node: nodes[0] });
    const close = cache.retainMedia(() => history.snapshots());
    let current = nodes[0];
    for (let version = 0; version < 24; version++) {
        const storageKey = "video:" + i + ":" + version;
        const [content, duplicate] = await Promise.all([
            cache.readMediaUrl(storageKey, readBlob, ""),
            cache.readMediaUrl(storageKey, readBlob, ""),
        ]);
        assert.equal(content, duplicate);
        current = replaceVideoContent(current, { content, storageKey });
        history.commit({ node: current });
    }
    assert.equal(current.metadata.history.length, 8);
    history.step("undo", state => state);
    assert.deepEqual(history.step("redo", state => state), { node: current });
    cache.releaseIdleMedia([]);
    cache.releaseIdleMedia([]);
    assert.equal(live.size, 24, "undo files must remain available");
    close();
    cache.releaseIdleMedia([]);
    cache.releaseIdleMedia([]);
    assert.equal(live.size, 0, "orphan URLs must be retired on project close");
}

(async () => {
    const start = performance.now();
    const samples = [];
    for (let i = 1; i <= rounds; i++) {
        await session(i);
        await new Promise(resolve => setImmediate(resolve));
        if (i % 10 && i !== rounds) continue;
        global.gc();
        const { heapUsed, rss, arrayBuffers } = process.memoryUsage();
        samples.push({ heap: heapUsed / MiB, buffers: arrayBuffers / MiB, rss: rss / MiB });
    }
    const last = samples.at(-1), first = samples[0];
    assert.equal(reads.count, rounds * 24);
    const delta = last.heap - first.heap;
    const round = value => Math.round(value * 100) / 100;
    console.log(JSON.stringify({ rounds, views, versions: reads.count, liveUrls: live.size,
        seconds: round((performance.now() - start) / 1000), heapAfterWarmupMiB: round(first.heap),
        heapEndMiB: round(last.heap), heapChangeMiB: round(delta), buffersChangeMiB: round(last.buffers - first.buffers),
        peakSampledRssMiB: round(Math.max(...samples.map(s => s.rss))) }));
    assert.ok(delta < 24 && last.buffers - first.buffers < 32, "Retained media or heap grew after warm-up.");
})().catch(error => { console.error(error); process.exitCode = 1; });
