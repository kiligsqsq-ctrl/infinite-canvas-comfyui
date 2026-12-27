const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource, mapper, api, plan, mappingStubs, stubs, canvasTypes, resource, buildNodeGenerationContext, mk, edge } = require("./canvas-harness.cjs");
function dualPassGraph(enhanced) {
    const graph = {
        92: { class_type: "Text", inputs: { prompt: "original" } },
        27: { class_type: "PrimitiveInt", inputs: { value: 5 } },
        30: { class_type: "ComfyMathExpression", inputs: { "values.a": ["27", 0], expression: "a*24" } },
        29: { class_type: "ResolutionSelector", inputs: { aspect_ratio: "1:1 (Square)", megapixels: 0.2 } },
        12: { class_type: "Sampler", inputs: { conditioning: ["7", 0], noise_seed: 1 } },
        13: { class_type: "MiniMaxH3LearnedLatentUpscaleT8Advanced", inputs: { av_latent: ["12", 1], scale_by: 1.2 } },
        21: { class_type: "VHS_VideoCombine", inputs: { images: ["14", 0], frame_rate: 24, format: "video/h264-mp4" } },
        138: { class_type: "MiniMaxH3PromptEnhancerT8", inputs: { prompt: ["92", 0] } },
    };
    const inputs = { prompt: [enhanced ? "138" : "92", 0], length: ["30", 1] };
    for (const [kind, ids] of Object.entries({ image: [6, 115, 116, 120, 121, 122, 123, 124, 125], video: [129, 130, 131], audio: [126, 127, 128] })) {
        ids.forEach((id, index) => {
            graph[id] = { class_type: { image: "LoadImage", video: "VHS_LoadVideo", audio: "LoadAudio" }[kind], inputs: { [kind]: "unused-file" } };
            inputs["ref_" + kind + "s.ref_" + kind + "_" + index] = [String(id), 0];
            const port = "reference_" + kind + "s.reference_" + kind + "_" + index;
            if (kind === "video") {
                inputs["ref_video_audios.ref_video_audio_" + index] = [String(id), 2];
                graph[140 + index] = { class_type: "GH_AudioVideoMerger", inputs: { 图像: [String(id), 0], 音频: [String(id), 2], 保存视频: false } };
                graph[138].inputs[port] = [String(140 + index), 0];
            } else graph[138].inputs[port] = [String(id), 0];
        });
    }
    graph[7] = { class_type: "MiniMaxH3AudioConditioningT8", inputs: { ...inputs, width: ["29", 0], height: ["29", 1] } };
    graph[14] = { class_type: "MiniMaxH3AudioConditioningT8", inputs: { ...inputs, width: ["13", 1], height: ["13", 2] } };
    return graph;
}

for (const enhanced of [false, true])
    test("Dasiwa: 159 ordered reference combinations, mixed audio, swapped ports, custom size; enhancer=" + enhanced, () => {
        const graph = dualPassGraph(enhanced);
        const compile = mappingStubs["@/lib/canvas/comfy-execution-plan"].compileWorkflowPlan;
        const preset = { workflow: graph, capability: "video", mapping: mapper.guessMapping(graph, "video") };
        const params = { seconds: 10, resolution: "0.4", ratio: "16:9" };

        const serialized = JSON.stringify(graph);
        const sourceIds = { image: [6, 115, 116, 120, 121, 122, 123, 124, 125], video: [129, 130, 131], audio: [126, 127, 128] };
        let checked = 0;
        for (let image = 0; image <= 9; image++)
            for (let video = 0; video <= 3; video++)
                for (let audio = 0; audio <= 3; audio++) {
                    if (!image && !video && !audio) continue;
                    const counts = { image, video, audio };
                    const prompt = image ? "<Picture " + image + "> test" : "test";
                    const job = compile(preset, counts, prompt, params, 12345);
                    assert.equal(job.routes.length, image + video + audio);
                    const payload = job.materialize(job.routes.map(({ kind, index }) => kind + ":" + index));
                    assert.equal(payload[92].inputs.prompt, prompt);
                    assert.equal(payload[27].inputs.value, 10);
                    assert.equal(payload[29].inputs.megapixels, 0.4);
                    assert.equal(payload[13].inputs.scale_by, 1.2);
                    for (const id of [7, 14]) {
                        const inputs = payload[id].inputs;
                        assert.deepEqual(inputs.length, ["30", 1]);
                        assert.deepEqual(inputs.width, id === 7 ? ["29", 0] : ["13", 1]);
                        assert.deepEqual(inputs.height, id === 7 ? ["29", 1] : ["13", 2]);
                        for (const [kind, ids] of Object.entries(sourceIds)) {
                            for (const [index, loader] of ids.entries()) {
                                const field = "ref_" + kind + "s.ref_" + kind + "_" + index;
                                const sound = "ref_video_audios.ref_video_audio_" + index;
                                const used = index < counts[kind];
                                assert.deepEqual(inputs[field], used ? [String(loader), 0] : undefined);
                                if (kind === "video") assert.deepEqual(inputs[sound], used ? [String(loader), 2] : undefined);
                                if (used) assert.equal(payload[loader].inputs[kind] === kind + ":" + index, true, "wrong material slot");
                                else assert.ok(!payload[loader], "unused loader remained");
                            }
                        }
                    }
                    if (payload[138]) {
                        for (const [kind, ids] of Object.entries(sourceIds))
                            for (const [i, loader] of ids.entries()) {
                                const port = "reference_" + kind + "s.reference_" + kind + "_" + i;
                                const source = kind === "video" ? 140 + i : loader;
                                assert.deepEqual(payload[138].inputs[port], i < counts[kind] ? [String(source), 0] : undefined);
                                if (kind === "video" && i < video) {
                                    assert.deepEqual(payload[source].inputs["图像"], [String(loader), 0]);
                                    assert.deepEqual(payload[source].inputs["音频"], [String(loader), 2]);
                                }
                            }
                    }
                    checked++;
                }
        assert.equal(checked, 159);
        assert.ok(serialized === JSON.stringify(graph));
        for (const [id, axis, link] of [
            [7, "width", ["29", 1]],
            [14, "width", ["13", 2]],
            [14, "height", ["13", 1]],
            [14, "length", 99],
            [14, "width", 768],
        ]) {
            const changed = structuredClone(graph);
            changed[id].inputs[axis] = link;
            assert.throws(() => compile({ ...preset, workflow: changed }, { image: 1, video: 0, audio: 0 }, "test", params), /H3/);
        }
        const custom = compile(preset, { image: 1, video: 0, audio: 0 }, "test", { ...params, ratio: "768x512" }, 1).materialize(["first"]);
        assert.equal(custom[7].inputs.width, 768);
        assert.equal(custom[7].inputs.height, 512);
        assert.deepEqual(custom[14].inputs.width, ["13", 1]);
        assert.equal(custom[13].inputs.scale_by, 1.2);
    });

test("old/new zip readers round-trip and reject corrupt media, ambiguous names and traversal", async () => {
    const lib = loadSource("lib/zip.ts", { "@zip.js/zip.js": require("../../web/node_modules/@zip.js/zip.js") });
    const original = "test-media-0123456789";
    const old = require("../../web/node_modules/fflate");
    const modern = await lib.createZip([
        { name: "projects.json", data: "{}" },
        { name: "素材/test.mp4", data: new Blob([original]) },
    ]);
    assert.equal(Buffer.from(old.unzipSync(new Uint8Array(await modern.arrayBuffer()))["素材/test.mp4"]).toString(), original);
    for (const zip of [modern, new Blob([old.zipSync({ "素材/test.mp4": Buffer.from(original) }, { level: 0 })])]) {
        const read = await lib.readZip(zip);
        assert.equal(await read.get("素材/test.mp4").text(), original);
        const bytes = Buffer.from(await zip.arrayBuffer());
        const pos = bytes.indexOf(original);
        assert.ok(pos > 0);
        bytes[pos + 5] ^= 1;
        await assert.rejects(lib.readZip(new Blob([bytes])));
    }
    await assert.rejects(
        lib.createZip([
            { name: "a", data: "1" },
            { name: "a", data: "2" },
        ]),
    );
    await assert.rejects(lib.readZip(new Blob([old.zipSync({ "../one": Buffer.from("x") })])));
});

test("storage journal survives primary write failure, restarts and prevents stale reads and overwrite", async () => {
    const primary = new Map(),
        journal = new Map(),
        markers = new Map();
    let failWrite = false,
        failRead = false;
    const cache = (data) => ({
        getItem: async (k) => {
            if (failRead) throw Error("offline");
            return data.get(k) ?? null;
        },
        removeItem: async (k) => data.delete(k),
        setItem: async (k, v) => data.set(k, v),
    });
    const instance = {
        ...cache(primary),
        config() {},
        createInstance: () => cache(journal),
        setItem: async (k, v) => {
            if (failWrite) throw Error("full");
            primary.set(k, v);
        },
    };
    const boot = () =>
        loadSource("lib/localforage-storage.ts", { localforage: { default: instance }, "@/services/canvas-project-storage": {} }, { window: { localStorage: { getItem: (k) => markers.get(k) ?? null, setItem: (k, v) => markers.set(k, v), removeItem: (k) => markers.delete(k) } } })
            .localForageStorage;
    const key = "tasks";
    const first = boot();
    await first.setItem(key, "[1]");
    failWrite = true;
    await first.setItem(key, "[1,2]");
    assert.equal(primary.get(key), "[1]");
    assert.equal(await boot().getItem(key), "[1,2]");
    assert.equal([...markers.values()].join(""), "1");
    failWrite = false;
    const recovered = boot();
    await Promise.all([recovered.setItem(key, "[1,2,3]"), recovered.setItem(key, "[1,2,3,4]")]);
    assert.equal(await boot().getItem(key), "[1,2,3,4]");
    failRead = true;
    const bad = boot();
    await assert.rejects(bad.getItem(key));
    await bad.setItem(key, "[]");
    assert.equal(primary.get(key), "[1,2,3,4]");
});

function configFixture() {
    const configModule = loadSource("stores/use-config-store.ts", {
        ...stubs,
        react: {},
        zustand: require("../../web/node_modules/zustand"),
        "zustand/middleware": { persist: (init) => init },
        nanoid: { nanoid: () => "fresh" },
    });
    const make = (id) => ({ id, apiKey: "private-test-key", baseUrl: "http://localhost:8188/service?secret=sensitive", apiFormat: "openai", name: id, serviceType: "comfyui", models: [{ capability: "video", name: "H3", workflowId: id + "-w" }] });
    const config = { ...configModule.defaultConfig, channels: [make("one"), make("two")], model: "one::H3" };
    configModule.useConfigStore.setState({ config });
    return { configModule, config };
}

test("deleted, ambiguous, wrong-capability and renamed channels never reroute requests", () => {
    const { configModule: m, config } = configFixture();
    assert.equal(m.resolveModelWorkflowId(config, "two::H3"), "two-w");
    assert.equal(m.resolveModelRequestConfig(config, config.model, "video").model, "H3");
    for (const id of ["gone::H3", "H3", "one::other"]) {
        assert.throws(() => m.resolveModelRequestConfig(config, id, "video"));
        assert.equal(m.resolveModelWorkflowId(config, id), "");
        assert.equal(m.resolveModelForCapability(config, id, "video"), id);
    }
    assert.throws(() => m.resolveModelRequestConfig(config, config.model, "image"));
    assert.throws(() => m.resolveModelRequestConfig({ ...config, channels: [config.channels[1]] }, config.model, "video"));
});

test("receipt refuses changed endpoints, missing and reordered media; frozen snapshot does not contain channel credentials", () => {
    const { configModule, config } = configFixture();
    const m = loadSource("lib/canvas/generation-snapshot.ts", { ...mappingStubs, "@/stores/use-config-store": configModule });
    const context = {
        prompt: "test",
        referenceImages: [
            { id: "a", storageKey: "image:a" },
            { id: "b", storageKey: "image:b" },
        ],
        referenceAudios: [],
        referenceVideos: [],
    };
    const copy = m.snapshotReferences(context);
    context.referenceImages[0].storageKey = "image:new";
    assert.throws(() => copy.referenceImages.reverse());
    const receipt = m.generationReceipt(config, { updatedAt: "1", mapping: { outputNodeId: "21" } }, copy);
    assert.ok(!/sensitive|private-test-key/.test(JSON.stringify(receipt)));
    const refs = { images: copy.referenceImages, videos: [], audios: [] };
    assert.equal(receipt.images[0].storageKey, "image:a");
    m.assertReceiptTarget(receipt, config);
    m.assertReceiptReferences(receipt, refs);
    for (const images of [refs.images.slice(0, 1), refs.images.slice().reverse(), context.referenceImages]) {
        assert.throws(() => m.assertReceiptReferences(receipt, { ...refs, images }), /不一致/);
    }
    config.channels[0].baseUrl = "http://localhost:8188/other";
    assert.throws(() => m.assertReceiptTarget(receipt, config), /改变/);
});

test("restoring red over a blue primary slot resolves the same file on reload, @ and two-pass HTTP submission", async () => {
    const version = loadSource("lib/canvas/image-node-version.ts");
    const blue = { id: "primary", content: "blob:blue", storageKey: "image:blue", status: "success" };
    const red = { content: "", storageKey: "image:red", naturalWidth: 80, naturalHeight: 120 };
    const old = { ...mk("src", "image"), metadata: { ...blue, primaryImageId: blue.id, images: [blue], history: [red] } };
    const restored = version.restoreImageVersion(old, red, "blob:red");
    assert.equal(restored.metadata.images[0].storageKey, "image:red");
    assert.equal(restored.metadata.history[0].storageKey, "image:blue");
    const helpers = loadSource("lib/canvas/canvas-generation-helpers.ts", { ...stubs, "@/services/file-storage": {}, "@/lib/canvas/canvas-node-factory": {}, "@/services/image-storage": { resolveImageUrl: async (k) => "blob:" + k.split(":")[1] } });
    const [image, legacy] = await helpers.hydrateCanvasImages([restored, { ...old, metadata: { ...old.metadata, storageKey: "image:red" } }]);
    assert.equal(legacy.metadata.images.length, 2);
    assert.equal(legacy.metadata.content, "blob:red");
    assert.equal(image.metadata.content, "blob:red");
    const target = mk("dst", "video");
    const context = buildNodeGenerationContext("dst", [image, target], [edge("src", "dst")], "@[node:src]", true);
    assert.deepEqual(
        context.referenceImages.map((x) => x.storageKey),
        ["image:red"],
    );
    const graph = dualPassGraph(true);
    const preset = { capability: "video", workflow: graph, mapping: mapper.guessMapping(graph, "video") };
    const uploads = [],
        posts = [];
    const client = {
        post: async (url, body) => {
            if (url.endsWith("/upload/image")) {
                uploads.push(await body.get("image").text());
                return { data: { name: "red.png" } };
            }
            posts.push(body.prompt);
            return { data: { prompt_id: "safe" } };
        },
        get: async (url) => ({ data: url.endsWith("/history/safe") ? { safe: { status: { completed: true }, outputs: { 21: [{ filename: "final.mp4", type: "output" }] } } } : url.includes("/view?") ? new Blob(["done"]) : {} }),
    };
    const runner = loadSource("services/api/comfy-workflow.ts", {
        ...mappingStubs,
        axios: { default: client },
        "@/lib/desktop-runtime": { isLocalMediaTarget: () => false, localMediaPlaybackUrl: () => false },
        "@/services/comfy-workflow-storage": { getComfyWorkflowPreset: async () => preset },
    });
    await runner.runComfyWorkflow({ workflowId: "workflow", capability: "video", prompt: context.prompt, images: context.referenceImages.map((x) => new Blob([x.storageKey])), config: { baseUrl: "http://localhost:8188", apiKey: "mock" } });
    assert.deepEqual(uploads, ["image:red"]);
    assert.equal(posts.length, 1);
    assert.equal(posts[0][6].inputs.image, "red.png");
    assert.equal(posts[0][115], undefined);
    for (const id of [7, 14]) assert.deepEqual(posts[0][id].inputs["ref_images.ref_image_0"], ["6", 0]);
});

test("lost submission response never resubmits; only a unique client match can resume", async () => {
    const workflow = { 1: { class_type: "Text", inputs: { text: "test" } }, 21: { class_type: "SaveVideo", inputs: { video: ["1", 0] } } };
    const preset = { capability: "video", workflow, mapping: { prompt: { nodeId: "1", inputName: "text" }, outputNodeId: "21", imageSlots: [], videoSlots: [], audioSlots: [] } };
    for (const match of ["exact", "missing", "ambiguous"]) {
        let posts = 0,
            clientId = "",
            job;
        const client = {
            post: async (u, x) => {
                posts++;
                clientId = x.client_id;
                throw Error("offline");
            },
            get: async (u) => ({
                data: u.endsWith("/queue")
                    ? {
                          queue_running: [
                              [1, "wrong", null, { client_id: match === "ambiguous" ? clientId : "other" }],
                              [2, "right", null, { client_id: match !== "missing" ? clientId : "other" }],
                          ],
                      }
                    : u.endsWith("/history/right")
                      ? { right: { status: { completed: true }, outputs: { 21: [{ type: "output", filename: "final.mp4" }] } } }
                      : u.includes("/view?")
                        ? new Blob(["done"])
                        : {},
            }),
        };
        const run = loadSource("services/api/comfy-workflow.ts", {
            ...mappingStubs,
            axios: { default: client },
            "@/lib/desktop-runtime": { localMediaPlaybackUrl: () => false },
            "@/services/comfy-workflow-storage": { getComfyWorkflowPreset: async () => preset },
        });
        const result = run.runComfyWorkflow({ workflowId: "w", config: { baseUrl: "http://localhost", apiKey: "stub" }, capability: "video", prompt: "test", onVideoJob: (j) => (job = j) });
        if (match === "exact") {
            assert.equal(await (await result).text(), "done");
            assert.equal(job.promptId, "right");
        } else {
            await assert.rejects(result, { name: "ComfyJobUnconfirmed" });
            assert.equal(job.pendingClientId, clientId);
        }
        assert.equal(posts, 1);
    }
});

test("500-project catalog isolates a missing record, keeps backups complete and reads no healthy bodies on startup", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => "p" + i);
    let raw = JSON.stringify({ layout: "projects-v1", revision: "test", ids });
    let reads = 0;
    const storage = {
        default: {
            getItem: async (key) => {
                ++reads;
                if (key === "dir") return raw;
                const id = key.split(":").at(-1);
                return id === "p343" ? null : { id, title: id, createdAt: "now", updatedAt: "now", nodes: [{ id: "node", position: { x: 1, y: 0 } }], connections: [] };
            },
        },
    };
    const mod = loadSource("services/canvas-project-storage.ts", { nanoid: {}, localforage: storage });
    const projects = await mod.readProjectIndex("dir", raw);
    assert.equal(projects.projects.length, 499);
    assert.deepEqual(projects.unavailable, ["p343"]);
    const ready = JSON.parse(await mod.readProjectDirectory("dir", raw));
    assert.equal(ready.state.projects.length, 499);
    assert.deepEqual(ready.unavailable, ["p343"]);
    raw = JSON.stringify({ layout: "projects-v1", revision: "test", ids, catalog: projects.projects.map((p) => ({ id: p.id, title: p.title, createdAt: p.createdAt, updatedAt: p.updatedAt, nodeCount: 1, edgeCount: 0 })) });
    reads = 0;
    const reload = await mod.readProjectIndex("dir", raw);
    assert.equal(reload.projects.length, 499);
    assert.deepEqual(reload.unavailable, ["p343"]);
    assert.equal(reads, 2);
    assert.ok(reload.projects.every((p) => p.summary && p.nodes.length === 0));
    assert.equal((await mod.readProjectBody("dir", "p101")).nodes.length, 1);
    assert.equal(reads, 3);
    await assert.rejects(mod.readProjectBody("dir", "p343"), /缺失/);
    await assert.rejects(mod.commitProjectDirectory("dir", raw, reload.projects, [{ ...reload.projects[0], title: "X" }]), /PROJECT_NOT_LOADED/);
});

test("configuration transfer restores complete workflows, remaps collisions, and rejects incomplete or ambiguous imports", async () => {
    const { configModule, config } = configFixture();
    const workflows = new Map();
    const workflowModule = loadSource("services/comfy-workflow-storage.ts", {
        ...mappingStubs,
        nanoid: { nanoid: () => "preset-id" },
        "./canvas-project-storage": {},
        localforage: { default: { createInstance: () => ({ getItem: async (id) => workflows.get(id) }) } },
    });
    for (const [index, id] of ["one-w", "two-w"].entries()) {
        const workflow = dualPassGraph(index === 1);
        workflows.set(id, workflowModule.prepareWorkflowPreset({ id, name: "H3", workflow, capability: "video", mapping: mapper.guessMapping(workflow, "video") }));
    }
    let file;
    const created = [];
    const transfer = loadSource("services/config-file.ts", {
        ...stubs,
        "file-saver": { saveAs: (b) => (file = b) },
        nanoid: { nanoid: () => "fresh" },
        "@/stores/use-config-store": configModule,
        "./comfy-workflow-storage": {
            ...workflowModule,
            insertWorkflowPresets: async (ps) => {
                for (const p of ps) {
                    assert.ok(!workflows.has(p.id));
                    workflows.set(p.id, p);
                    created.push(p.id);
                }
            },
        },
    });
    await transfer.exportAppConfig();
    const data = JSON.parse(await file.text());
    assert.equal(data.workflows.length, 2);
    workflows.clear();
    const current = () => configModule.useConfigStore.getState().config;
    const upload = (value) => transfer.importAppConfig(new Blob([JSON.stringify(value)]));
    await assert.rejects(upload({ ...data, workflows: [data.workflows[1]] }));
    const ambiguous = structuredClone(data);
    ambiguous.config.channels[0].models.push({ name: " H3 ", capability: "video" });
    await assert.rejects(upload(ambiguous));
    const crossed = structuredClone(data);
    crossed.workflows[1].workflow["14"].inputs["ref_video_audios.ref_video_audio_0"] = ["130", 2];
    await assert.rejects(upload(crossed));
    assert.equal(current(), config);
    assert.deepEqual(created, []);
    assert.equal((await transfer.importAppConfig(file)).legacyWorkflows, false);
    assert.deepEqual(created, ["one-w", "two-w"]);
    await transfer.importAppConfig(file);
    assert.equal(created.length, 2);
    workflows.get("one-w").name = "keep";
    await transfer.importAppConfig(file);
    assert.equal(workflows.get("one-w").name, "keep");
    assert.equal(configModule.resolveModelWorkflowId(current(), "one::H3"), "workflow:fresh");
    assert.equal(configModule.resolveModelWorkflowId(current(), "two::H3"), "two-w");
    assert.equal(workflows.get("workflow:fresh").name, "H3");
    assert.equal((await upload({ app: data.app, version: 1, config })).legacyWorkflows, true);
});

test("only simultaneous public queue reads are shared; aborting one never affects another", async () => {
    const pending = [];
    const read = mappingStubs["./comfy-queue"].createQueueReader({ get: (url, opts) => new Promise((resolve, reject) => pending.push({ url, opts, resolve, reject })) });
    const base = "http://localhost:8188";
    const controller = new AbortController();
    const one = read(base, {}, controller.signal);
    const two = read(base, {});
    assert.equal(pending.length, 1);
    assert.equal(pending[0].opts.signal, undefined);
    controller.abort();
    await assert.rejects(one, { name: "AbortError" });
    pending[0].resolve({ data: { queue_running: [[0, "r", { private: "not kept" }]], queue_pending: [[1, "p"]] } });
    assert.deepEqual(
        [...(await two).entries()],
        [
            ["p", "queued"],
            ["r", "running"],
        ],
    );
    await assert.rejects(read(base, {}, controller.signal), { name: "AbortError" });
    const later = read(base, {}),
        other = read(base + "/other", {}),
        a = read(base, { Authorization: "A" }),
        b = read(base, { Authorization: "B" });
    assert.equal(pending.length, 5);
    for (const entry of pending.slice(1)) entry.resolve({ data: { queue_running: [], queue_pending: [[]] } });
    assert.deepEqual(await Promise.all([later, other, a, b]), [null, null, null, null]);
    const bad = read(base, {});
    pending.at(-1).reject(Error("offline"));
    await assert.rejects(bad, /offline/);
    const again = read(base, {});
    pending.at(-1).resolve({ data: { queue_running: [], queue_pending: [] } });
    assert.equal((await again).size, 0);
});

test("durations use the selected output fps, convert primitive frame counts once, and refuse ambiguous guesses", () => {
    const compile = mappingStubs["@/lib/canvas/comfy-execution-plan"].compileWorkflowPlan;
    const workflow = {
        1: { class_type: "PrimitiveInt", inputs: { value: 8 } },
        2: { class_type: "VideoGenerator", inputs: { prompt: "", num_frames: ["1", 0], fps: 12 } },
        3: { class_type: "VHS_VideoCombine", inputs: { frame_rate: 24, images: ["2", 0] } },
    };
    const prepare = (graph, extra = {}) => compile({ workflow: graph, capability: "video", mapping: { ...mapper.guessMapping(graph, "video", "3"), ...extra } }, { image: 0, video: 0, audio: 0 }, "film", { seconds: 5 }).materialize([]);
    assert.equal(prepare(workflow)[1].inputs.value, 120);
    const direct = structuredClone(workflow);
    direct[2].inputs.num_frames = 96;
    assert.equal(prepare(direct)[2].inputs.num_frames, 120);
    delete direct[3].inputs.frame_rate;
    delete direct[2].inputs.fps;
    assert.throws(() => prepare(direct), /帧率/);
    const seconds = structuredClone(workflow);
    seconds[2].inputs.seconds = 4;
    assert.throws(() => prepare(seconds), /时长/);
    assert.equal(prepare(seconds, { fixedDuration: true })[2].inputs.seconds, 4);
    delete seconds[2].inputs.num_frames;
    assert.equal(prepare(seconds)[2].inputs.seconds, 5);
    assert.equal(workflow[1].inputs.value, 8);
});
test("each materialized submission is independent of every previous payload and the preset", () => {
    const graph = dualPassGraph(true);
    const compile = mappingStubs["@/lib/canvas/comfy-execution-plan"].compileWorkflowPlan;
    const preset = { workflow: graph, capability: "video", mapping: mapper.guessMapping(graph, "video") };
    const input = { image: 1, video: 0, audio: 0 };
    const plan = compile(preset, input, "hello", { seconds: 7 });
    const first = plan.materialize(["one.png"]);
    first[7].inputs["ref_images.ref_image_0"][0] = "invalid";
    const second = plan.materialize(["two.png"]);
    assert.deepEqual(second[7].inputs["ref_images.ref_image_0"], ["6", 0]);
    assert.deepEqual(graph[7].inputs["ref_images.ref_image_0"], ["6", 0]);
    assert.equal(first[6].inputs.image, "one.png");
    assert.equal(second[6].inputs.image, "two.png");
    assert.equal(second[27].inputs.value, 7);
    assert.throws(() => plan.materialize([""]), /素材/);
    assert.throws(() => plan.materialize([]), /数量/);
    assert.throws(() => compile(preset, { ...input, video: -1 }, "hello", {}), /数量/);
});

test("reclassifying a saved video model cannot reroute the node to a different default", () => {
    const { configModule: m, config } = configFixture();
    const helpers = loadSource("lib/canvas/canvas-generation-helpers.ts", { ...stubs, "@/stores/use-config-store": m, "@/services/file-storage": {}, "@/lib/canvas/canvas-node-factory": {} });
    config.channels[0].models[0].capability = "image";
    config.videoModel = "two::H3";
    const original = { type: "video", metadata: { model: "one::H3" } };
    const saved = helpers.buildGenerationConfig(config, original, "video");
    assert.equal(saved.model, "one::H3");
    assert.match(m.modelOptionLabel(saved, saved.model, "video"), /重新选择/);
    assert.equal(m.useConfigStore.getState().isAiConfigReady(saved, saved.model, "video"), false);
    assert.throws(() => m.resolveModelRequestConfig(saved, saved.model, "video"));
    const switched = helpers.buildGenerationConfig(config, { ...original, type: "config" }, "video");
    assert.equal(switched.model, "two::H3");
    assert.equal(m.useConfigStore.getState().isAiConfigReady(switched, switched.model, "video"), true);
});

test("a settings write failure cannot leave an unsaved channel live", () => {
    const { configModule, config } = configFixture();
    const settings = loadSource("services/config-file.ts", { ...stubs, "file-saver": {}, nanoid: {}, "@/stores/use-config-store": configModule, "./comfy-workflow-storage": {} });
    const store = configModule.useConfigStore;
    const setter = store.setState;
    store.setState = (patch) => {
        setter(patch);
        throw Error("disk full");
    };
    assert.throws(() => settings.saveAppConfig({ ...config, model: "two::H3" }), /disk full/);
    assert.equal(store.getState().config, config);
    store.setState = setter;
    settings.saveAppConfig({ ...config, model: "two::H3" });
    assert.equal(store.getState().config.model, "two::H3");
});

test("video size is either writable, explicitly fixed or refused before upload", () => {
    const workflow = dualPassGraph(true);
    const mapping = mapper.guessMapping(workflow, "video");
    const run = (patch, ratio = "9:16") => mappingStubs["@/lib/canvas/comfy-execution-plan"].compileWorkflowPlan(
        { workflow, capability: "video", mapping: { ...mapping, ...patch } },
        { image: 1, video: 0, audio: 0 }, "clip", { seconds: 5, resolution: "0.9", ratio },
    ).materialize(["first"]);
    assert.throws(() => run({ ratio: undefined }), /比例/);
    assert.throws(() => run({ resolution: undefined }), /分辨率/);
    assert.throws(() => run({ ratio: undefined, resolution: undefined }), /比例/);
    assert.throws(() => run({}, "0:9"), /比例/);
    const fixed = run({ resolution: undefined, fixedResolution: true });
    assert.equal(fixed[29].inputs.megapixels, 0.2);
    assert.match(fixed[29].inputs.aspect_ratio, /^9:16/);
    assert.equal(run({ ratio: undefined, fixedRatio: true })[29].inputs.megapixels, 0.9);
    assert.equal(run({ resolution: undefined }, "768x512")[7].inputs.width, 768);
    assert.throws(() => run({ resolution: undefined, fixedResolution: true }, "768x512"), /固定/);
    assert.throws(() => run({ ratio: undefined, fixedRatio: true }, "768x512"), /固定/);
    const both = run({ ratio: undefined, resolution: undefined, fixedRatio: true, fixedResolution: true }, "768x512");
    assert.deepEqual(both[29].inputs, workflow[29].inputs);
    assert.deepEqual(both[7].inputs.width, workflow[7].inputs.width);
});
