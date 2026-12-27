const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource, stubs, resource, mk, edge, mappingStubs, mapper } = require("./canvas-harness.cjs");
const generation = loadSource("lib/canvas/canvas-node-generation.ts", { ...stubs, "@/lib/canvas/canvas-resource-references": resource });
const { buildNodeGenerationContext: context, buildNodeGenerationInputs: inputs } = generation;

test("editing a populated image uses the same file for the panel, @, prompt and request; empty targets use their source", () => {
    const source = mk("red", "image"), own = mk("blue", "image"), caption = mk("caption", "text");
    const edges = [edge("red", "blue"), edge("caption", "blue")].map((e, i) => ({ ...e, id: String(i) }));
    for (const filled of [true, false]) {
        const node = filled ? own : { ...own, metadata: {} };
        const graph = [source, node, caption], expected = filled ? "blue" : "red";
        const selected = context("blue", graph, edges, "@[node:" + expected + "]");
        assert.deepEqual(selected.referenceImages.map(r => r.id), [expected]);
        assert.equal(selected.prompt, "图片1\n\ncaption");
        assert.deepEqual(inputs("blue", graph, edges).filter(r => r.image).map(r => r.nodeId), [expected]);
        assert.deepEqual(resource.buildNodeMentionReferences(node, graph, edges).filter(r => r.kind === "image").map(r => r.nodeId), [expected]);
        assert.equal(resource.buildReferenceConnectionLabels("blue", graph, edges).get(edges[0].id), filled ? undefined : "图片1");
        if (filled) assert.throws(() => context("blue", graph, edges, "@[node:red]"), /disconnectedReference/);
    }
});

function canvasStore(commitProjectDirectory) {
    return loadSource("stores/canvas/use-canvas-store.ts", {
        ...stubs,
        zustand: require("../../web/node_modules/zustand"),
        "zustand/middleware": require("../../web/node_modules/zustand/middleware"),
        nanoid: { nanoid: (() => { let n = 0; return () => "project-" + ++n; })() },
        "@/lib/localforage-storage": { primaryLocalForageStorage: { getItem: async () => null } },
        "@/services/canvas-history-storage": { saveCanvasVersion: async () => {} },
        "@/services/canvas-project-storage": { commitProjectDirectory },
    });
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("ZIP: a failed transaction publishes no projects; concurrent edits survive a successful import", async () => {
    let fail = true, release, disk;
    const bundle = new Map([["image:fresh", new Blob(["bytes"])]]);
    const app = canvasStore(async (name, version, previous, projects, archive, media) => {
        if (media) {
            assert.equal(media, bundle);
            if (fail) throw Error("quota");
            await new Promise(resolve => { release = resolve; });
        }
        disk = projects;
        return "committed";
    });
    await tick();
    const store = app.useCanvasStore;
    const restore = () => app.importCanvasProjects([{ title: "ZIP" }], bundle);
    await assert.rejects(restore(), /quota/);
    assert.deepEqual(store.getState().projects, []);
    fail = false;
    const importing = restore();
    await tick();
    assert.deepEqual(store.getState().projects, []);
    store.getState().createProject("during import");
    release();
    await importing;
    await app.flushCanvasSave();
    assert.deepEqual(disk.map(p => p.title), ["ZIP", "during import"]);
    assert.deepEqual(store.getState().projects, disk);
    assert.equal(app.useCanvasSaveStatus.getState().status, "saved");
});

test("image @ references survive moving, reordering and duplicate edges; disconnected and missing inputs block", () => {
    const red = mk("red", "image", 0), blue = mk("blue", "image", 100), dst = { ...mk("dst", "image"), metadata: {} };
    const edges = [edge("red", "dst"), edge("blue", "dst"), edge("red", "dst")];
    const moved = { ...red, position: { x: 200, y: 400 } };
    for (const graph of [[red, blue, dst], [blue, dst, moved]]) {
        const c = context("dst", graph, edges, "只修改@[node:red]");
        assert.equal(c.prompt, "只修改图片1");
        assert.deepEqual(c.referenceImages.map(x => x.id), ["red", "blue"]);
        assert.deepEqual(resource.buildNodeMentionReferences(dst, graph, edges).map(r => r.nodeId), ["red", "blue"]);
        assert.equal(context("dst", graph, edges, "旧版图片1").referenceImages[0].id, "red");
        assert.equal(context("dst", graph, edges.slice(1), "只修改@[node:red]").prompt, "只修改图片2");
        assert.throws(() => context("dst", graph, [edges[1]], "@[node:red]"), /disconnectedReference/);
    }
    const missing = { ...red, metadata: { missingMedia: true } };
    assert.throws(() => context("dst", [missing, blue, dst], edges, "go"), /referenceResourceMissing/);
});

test("ComfyUI result download times out only if progress stalls; never posts on timeout or cancel", async () => {
    let opts;
    const timers = new Map(), posts = [];
    let n = 0;
    const http = {
        post: url => posts.push(url),
        get: async (url, options) => {
            if (url.includes("/history/")) return { data: { a: { status: { completed: true }, outputs: { 21: { videos: [{ type: "output", filename: "done.mp4" }] } } } } };
            opts = options;
            return new Promise(() => {}); // A stuck adapter must not hold the node lock.
        },
    };
    const api = loadSource("services/api/comfy-workflow.ts", {
        ...mappingStubs, axios: { default: http }, "@/lib/desktop-runtime": { localMediaPlaybackUrl: () => "" },
    }, { setTimeout: fn => { timers.set(++n, fn); return n; }, clearTimeout: id => timers.delete(id) });
    const output = await api.recoverComfyVideo({ baseUrl: "http://localhost" }, "w", { origin: "http://localhost", promptId: "a", outputNodeId: "21" });
    const pending = output.download();
    assert.equal(timers.size, 1);
    opts.onDownloadProgress({ loaded: 10 });
    assert.equal(timers.size, 1);
    assert.ok(!timers.has(1));
    [...timers.values()][0]();
    await assert.rejects(pending, /超时/);
    assert.ok(opts.signal.aborted);
    const stop = new AbortController();
    const next = output.download(stop.signal);
    stop.abort();
    await assert.rejects(next, { name: "AbortError" });
    assert.equal(timers.size, 0);
    assert.deepEqual(posts, []);
});

function sharedWindows() {
    const disk = new Map(), journal = new Map(), markers = new Map();
    const cache = map => ({
        getItem: async k => map.get(k) ?? null, setItem: async (k, v) => map.set(k, v), removeItem: async k => map.delete(k),
    });
    let sequence = 0, lock = Promise.resolve(), full = false;
    const window = {
        navigator: { locks: { request: (_, run) => { const next = lock.then(run); lock = next.catch(() => {}); return next; } } },
        localStorage: { getItem: k => markers.get(k) ?? null, setItem: (k,v) => markers.set(k,v), removeItem: k => markers.delete(k) },
    };
    const storage = { ...cache(disk), config() {}, createInstance: () => cache(journal),
        setItem: async (k,v) => { if (full) throw Error("full"); disk.set(k,v); } };
    const canvasTransaction = async (_, run) => {
        const changes = new Map();
        let request;
        const tx = { objectStore: () => ({
            get: key => request = { result: disk.get(key) },
            add: (value, key) => { assert.ok(!disk.has(key)); changes.set(key, value); },
            put: (value, key) => changes.set(key, value),
        }) };
        run(tx, error => { throw error; });
        request.onsuccess();
        if (full) throw Error("full");
        changes.forEach((value, key) => disk.set(key, value));
    };
    async function open(includeModule = false) {
        const db = loadSource("lib/localforage-storage.ts", {
            localforage: { default: storage }, "@/services/canvas-project-storage": { canvasTransaction },
        }, { window });
        const mod = loadSource("stores/use-generation-task-store.ts", {
            zustand: require("../../web/node_modules/zustand"),
            "zustand/middleware": require("../../web/node_modules/zustand/middleware"),
            nanoid: { nanoid: () => "task-" + ++sequence }, "@/lib/localforage-storage": db,
        });
        await tick();
        return includeModule ? mod : mod.useGenerationTaskStore;
    }
    return { open, disk, markers, setFull: value => { full = value; } };
}

test("two tabs merge task deltas, keep job checkpoints, never revive deleted tasks, and honor the journal", async () => {
    const db = sharedWindows();
    const [a,b] = await Promise.all([db.open(), db.open()]);
    const start = (store, id) => {
        const state = store.getState();
        const key = state.beginTask({ projectId: id, originNodeId: "v", runningNodeId: "v", mode: "video", title: id });
        state.setTaskOutput(key, "v", { job: { promptId: id, outputReady: true }, workflowId: "w", model: "m" });
        return key;
    };
    const aa = start(a,"a"), bb = start(b,"b");
    await tick();
    const stale = await db.open();
    assert.deepEqual(stale.getState().tasks.map(t=>t.backendId).sort(), ["a","b"]);
    db.setFull(true);
    a.getState().setTaskStatus(aa,"completed");
    b.getState().setTaskStatus(bb,"failed");
    b.getState().checkpointVideo(bb,{ storageKey:"video:checkpoint" });
    await tick();
    assert.equal(db.markers.size,1);
    db.setFull(false);
    start(stale, "c");
    await tick();
    const reopened = (await db.open()).getState();
    assert.equal(db.markers.size,0);
    assert.equal(reopened.tasks.find(t=>t.id===aa).status,"completed");
    assert.equal(reopened.tasks.find(t=>t.id===bb).localVideo.storageKey,"video:checkpoint");
    reopened.removeTask(aa);
    await tick();
    start(a,"d");
    await tick();
    assert.deepEqual((await db.open()).getState().tasks.map(t=>t.backendId).sort(), ["b","c","d"]);
    const restarted = (await db.open()).getState();
    const interrupted = restarted.tasks.find(t => t.backendId === "d");
    assert.equal(interrupted.status, "unconfirmed");
    restarted.checkpointVideo(interrupted.id, { storageKey: "video:recovered" });
    await tick();
    assert.equal((await db.open()).getState().tasks.find(t => t.id === interrupted.id).localVideo?.storageKey, "video:recovered");
    restarted.setTaskStatus(interrupted.id, "completed");
    await tick();
    const recovered = (await db.open()).getState().tasks.find(t => t.id === interrupted.id);
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.localVideo.storageKey, "video:recovered");
    stale.getState().removeTask(bb);
    await tick();
    assert.ok((await db.open()).getState().tasks.some(t => t.id === bb && t.localVideo));
});

test("H3 accepts technical specifications but never mistakes a bare reference number for a bound input", () => {
    const src = mk("photo", "image"), dst = { ...mk("v", "video"), metadata: {} };
    const run = text => context("v", [src, dst], [edge("photo", "v")], text, true);
    for (const spec of ["视频4K", "视频1080p", "视频16:9", "视频24fps", "视频 29.97 fps", "视频9：16", "视频 864×480",
        "视频5秒", "视频 10 帧", "Video 4K HDR", "Video 720p", "audio 48kHz", "图片 0.9MP"]) {
        const c = run(spec + " @[node:photo]");
        assert.equal(c.prompt, spec + " 图片1");
        assert.deepEqual(c.referenceImages.map(r => r.id), ["photo"]);
    }
    for (const ref of ["视频1", "视频1:主体", "图片2动起来", "图片1人物", "音频 3", "image 1", "Video 2", "Audio 1", "视频4K，参考视频1"]) {
        assert.throws(() => run(ref), /legacyReferenceLabel/, ref);
    }
    assert.throws(() => run("视频4K <Picture 2>"), /disconnectedReference/);
    assert.equal(run("视频4K <Picture 1>").prompt, "视频4K <Picture 1>");
});

test("the output hand-off is recorded before /view; after an interrupted transfer recovery only downloads the same job", async () => {
    const workflow = { 1: { class_type: "Text", inputs: { text: "test" } }, 21: { class_type: "SaveVideo", inputs: { video: ["1", 0] } } };
    const preset = { capability: "video", workflow, mapping: mapper.guessMapping(workflow, "video") };
    const config = { baseUrl: "http://localhost", apiKey: "stub" };
    const jobs = [];
    let posts = 0, downloads = 0;
    const client = {
        isAxiosError: () => false,
        post: async () => { posts++; return { data: { prompt_id: "original" } }; },
        get: async url => {
            if (url.endsWith("/history/original")) return { data: { original: { status: { completed: true }, outputs: { 21: [{ type: "output", filename: "result.mp4" }] } } } };
            if (!url.includes("/view?")) return { data: {} };
            assert.equal(jobs.at(-1).outputReady, true);
            if (++downloads === 1) throw Error("offline");
            return { data: new Blob(["original"]) };
        },
    };
    const api = loadSource("services/api/comfy-workflow.ts", {
        ...mappingStubs, axios: { default: client }, "@/lib/desktop-runtime": { localMediaPlaybackUrl: () => "" },
        "@/services/comfy-workflow-storage": { getComfyWorkflowPreset: async () => preset },
    });
    await assert.rejects(api.runComfyWorkflow({ workflowId: "w", capability: "video", config, prompt: "clip", onVideoJob: job => jobs.push(job) }), /offline/);
    assert.deepEqual(jobs.map(job => job.outputReady), [false, true]);
    const recovered = await api.recoverComfyVideo(config, "w", JSON.parse(JSON.stringify(jobs.at(-1))));
    assert.equal(await (await recovered.download()).text(), "original");
    assert.deepEqual([posts, downloads], [1, 2]);
});

test("competing archive writers publish every task exactly once and leave no unlinked pages", async () => {
    const db = sharedWindows();
    const make = (name, count) => Array.from({ length: count }, (_, i) => ({ id: name + i, status: "completed" }));
    const first = await db.open();
    first.setState({ tasks: make("seed", 500) });
    await tick();
    const second = await db.open();
    first.setState(state => ({ tasks: [...make("one", 65), ...state.tasks] }));
    second.setState(state => ({ tasks: [...make("two", 65), ...state.tasks] }));
    await tick();
    const { tasks, archiveHead } = JSON.parse(db.disk.get("infinite-canvas:generation_tasks")).state;
    assert.equal(tasks.length, 430);
    const all = [...tasks];
    let key = archiveHead, pages = 0;
    while (key && pages < 3) {
        const archive = JSON.parse(db.disk.get(key));
        all.push(...archive.tasks);
        key = archive.older;
        pages++;
    }
    assert.equal(pages, 2);
    assert.equal(db.disk.size, 1 + pages);
    assert.equal(all.length, 630);
    assert.equal(new Set(all.map(t => t.id)).size, 630);
});

test("desktop cancellation IDs isolate same-file downloads without altering the ComfyUI URL or cloud requests", () => {
    let intercept;
    const client = {
        defaults: {}, getUri: config => config.url,
        interceptors: { request: { use: fn => { intercept = fn; } } },
    };
    const window = { infiniteCanvasDesktop: { isDesktop: true }, fetch: () => {}, location: { href: "app://infinite-canvas/" } };
    const network = loadSource("lib/desktop-runtime.ts", { axios: { default: client } }, { window });
    network.installDesktopNetworkBridge();
    const local = "http://127.0.0.1:8188/view?filename=one.mp4&type=output";
    const download = url => new URL(intercept({ url, responseType: "blob", signal: new AbortController().signal }).url);
    const first = download(local), second = download(local);
    assert.equal(first.searchParams.get("url"), local);
    assert.ok(first.searchParams.get("transfer"));
    assert.notEqual(first.href, second.href);
    assert.equal(new URL(network.localMediaPlaybackUrl(local)).searchParams.has("transfer"), false);
    const cloud = "https://example.com/v1/results";
    assert.equal(download(cloud).href, cloud);
});

test("pre-submit checkpoint survives process restart, even if primary storage falls back to the journal", async () => {
    for (const full of [false, true]) {
        const db = sharedWindows();
        const actions = await db.open(true);
        const state = actions.useGenerationTaskStore.getState();
        const id = state.beginTask({ projectId: "p", originNodeId: "v", runningNodeId: "v", mode: "video", title: "clip" });
        db.setFull(full);
        const recovery = { job: { promptId: "client:id", pendingClientId: "id", servicePath: "/", origin: "http://localhost", outputNodeId: "21", outputReady: false }, model: "m", workflowId: "w" };
        await actions.checkpointSubmission(id, "v", recovery);
        const restart = await db.open(true);
        const saved = restart.useGenerationTaskStore.getState().tasks.find(t => t.id === id);
        assert.equal(saved.status, "unconfirmed");
        assert.deepEqual(saved.videoRecovery, recovery);
        assert.equal(restart.needsVideoRecovery(saved), true);
        await assert.rejects(actions.checkpointSubmission("no-task", "v", recovery), /未提交/);
    }
});
