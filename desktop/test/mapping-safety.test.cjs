const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource, stubs, mapper, mappingStubs, api } = require("./canvas-harness.cjs");
const { compileWorkflowPlan } = mappingStubs["@/lib/canvas/comfy-execution-plan"];

function configFixture() {
    const m = loadSource("stores/use-config-store.ts", {
        ...stubs, react: {}, zustand: require("../../web/node_modules/zustand"),
        "zustand/middleware": { persist: init => init }, nanoid: { nanoid: () => "fresh" },
    });
    const channel = { id: "local", name: "local", apiKey: "", baseUrl: "http://localhost:8188", serviceType: "comfyui", apiFormat: "openai",
        models: [{ name: "main", capability: "video", workflowId: "workflow:a" }, { name: "other", capability: "video", workflowId: "workflow:b" }] };
    const config = { ...m.defaultConfig, channels: [channel] };
    m.useConfigStore.setState({ config });
    const settings = loadSource("services/config-file.ts", { ...stubs, "file-saver": {}, nanoid: {}, "@/stores/use-config-store": m, "./comfy-workflow-storage": {} });
    return { m, settings, channel, config };
}

test("workflow identity survives renaming and reusing a name, including v0.6.4 selections", () => {
    const { m, settings, channel, config } = configFixture();
    const [main, other] = m.selectableModelsByCapability(config, "video");
    const renamed = { ...channel, models: channel.models.map((x, i) => ({ ...x, name: i ? "main" : "renamed" })) };
    settings.saveAppConfig({ ...config, channels: [renamed] });
    const current = m.useConfigStore.getState().config;
    assert.equal(m.resolveModelWorkflowId(current, main), "workflow:a");
    assert.equal(m.resolveModelWorkflowId(current, other), "workflow:b");
    assert.equal(m.resolveModelWorkflowId(current, "local::main"), "workflow:a");
    assert.equal(m.normalizeModelOptionValue("local::main", current.channels), main);
    assert.match(m.modelOptionLabel(current, main), /renamed/);
    assert.equal(m.modelOptionLabel(current, "main"), "renamed");
    settings.saveAppConfig({ ...current, channels: [{ ...renamed, models: renamed.models.slice(1) }] });
    for (const id of ["local::main", main]) assert.throws(() => m.resolveModelRequestConfig(m.useConfigStore.getState().config, id, "video"));
    assert.doesNotMatch(m.modelOptionLabel(m.useConfigStore.getState().config, main), /@workflow/);
    assert.equal(m.resolveModelWorkflowId(m.useConfigStore.getState().config, other), "workflow:b");
});

function dual() {
    const node = (class_type, inputs) => ({ class_type, inputs });
    const pass = { prompt: ["0", 0], length: ["30", 1], "ref_videos.ref_video_0": ["v", 0], "ref_video_audios.ref_video_audio_0": ["v", 2], reference_video_policy: "official_2_to_15s" };
    return {
        0: node("MiniMaxH3PromptEnhancerT8", { prompt: "start", seed: 7, duration_seconds: ["98", 0], "reference_videos.reference_video_0": ["m", 0] }),
        7: node("MiniMaxH3AudioConditioningT8", { ...pass, width: ["29", 0], height: ["29", 1] }),
        11: node("RandomNoise", { noise_seed: 5 }),
        12: node("SamplerCustomAdvanced", { noise: ["11", 0], latent_image: ["7", 1] }),
        13: node("MiniMaxH3LearnedLatentUpscaleT8Advanced", { av_latent: ["12", 1], scale_by: 1.2 }),
        14: node("MiniMaxH3AudioConditioningT8", { ...pass, width: ["13", 1], height: ["13", 2] }),
        19: node("SamplerCustomAdvanced", { noise: ["11", 0], latent_image: ["13", 0], guider: ["14", 1] }),
        21: node("VHS_VideoCombine", { images: ["19", 0], frame_rate: 24, format: "video/h264-mp4" }),
        27: node("PrimitiveFloat", { value: 5 }),
        29: node("ResolutionSelector", { aspect_ratio: "16:9 (Widescreen)", megapixels: 0.4, multiple: 32 }),
        30: node("ComfyMathExpression", { "values.a": ["27", 0], expression: "a * 24" }),
        98: node("CM_FloatToInt", { a: ["27", 0] }),
        v: node("VHS_LoadVideo", { video: "example" }),
        m: node("GH_AudioVideoMerger", { 图像: ["v", 0], 音频: ["v", 2] }),
    };
}
const preset = (workflow, overrides) => ({ workflow, capability: "video", mapping: { ...mapper.guessMapping(workflow, "video"), ...overrides } });
const params = { seconds: 10, ratio: "16:9", resolution: 0.4 };
const compile = (graph, patch) => compileWorkflowPlan(preset(graph, patch), { image: 0, video: 1, audio: 0 }, "demo", params, 456);

test("dual pass: follow shared sampler noise, reject bypasses and lost enhancer inputs", () => {
    const body = compile(dual()).materialize(["clip.mp4"]);
    assert.equal(body[11].inputs.noise_seed, 456);
    assert.equal(body[0].inputs.seed, 7);
    for (const change of [
        g => g[0].inputs.duration_seconds = 5,
        g => delete g[0].inputs["reference_videos.reference_video_0"],
        g => g[14].inputs.length = ["30", 0],
        g => { g.t = structuredClone(g[30]); g.t.inputs.expression = "a * 30"; g[14].inputs.length = ["t", 1]; },
        g => { g[14].inputs.width = ["29", 0]; g[14].inputs.height = ["29", 1]; },
    ]) {
        const g = dual();
        change(g);
        assert.throws(() => compile(g), /时长|视频|放大|端口|采样/);
    }
    assert.throws(() => compile(dual(), { seed: { nodeId: "29", inputName: "multiple" } }), /种子|参数/);
});

function backend(graph, http, globals = {}) {
    return loadSource("services/api/comfy-workflow.ts", {
        ...mappingStubs, axios: { default: { isAxiosError: () => false, ...http } },
        "@/lib/desktop-runtime": { isLocalMediaTarget: () => false, localMediaPlaybackUrl: () => "" },
        "@/services/comfy-workflow-storage": { getComfyWorkflowPreset: async () => preset(graph) },
    }, globals);
}
const simple = { 1: { class_type: "Text", inputs: { text: "" } }, 21: { class_type: "SaveVideo", inputs: { video: ["1", 0] } } };
const config = { baseUrl: "http://localhost:8188", apiKey: "test" };
const input = { config, workflowId: "test", capability: "video", prompt: "demo" };
const file = filename => ({ filename, type: "output" });

test("completed but missing, partial or ambiguous output never silently downloads an auxiliary video or resubmits", async () => {
    for (const [outputs, partial] of [[{}, false], [{ 7: [file("unrelated.mp4")] }, true], [{ 7: [file("unrelated.mp4")] }, false], [{ 21: [file("a.mp4"), file("b.mp4")] }, false]]) {
        const jobs = [];
        let posts = 0, downloads = 0;
        const runner = backend(simple, {
            post: async () => { posts++; return { data: { prompt_id: "job", node_errors: partial ? { 21: { errors: [{}] } } : {} } }; },
            get: async url => {
                if (url.includes("/view?")) { downloads++; return { data: new Blob([url]) }; }
                return { data: { job: { status: { completed: true }, outputs } } };
            },
        });
        await assert.rejects(runner.runComfyWorkflow({ ...input, onVideoJob: job => jobs.push(job) }), { name: "ComfyJobUnconfirmed" });
        assert.equal(jobs.at(-1).promptId, "job");
        await assert.rejects(runner.recoverComfyVideo(config, "test", jobs.at(-1)));
        assert.deepEqual([posts, downloads], [1, 0]);
        if (outputs[21]) {
            const result = await runner.recoverComfyVideo(config, "test", jobs.at(-1), undefined, async choices => choices.findIndex(x => x.filename === "b.mp4"));
            assert.match(await (await result.download()).text(), /b\.mp4/);
            assert.equal(posts, 1);
        }
    }
});

test("stalled upload releases all workers without submitting; only real progress resets the timer", async () => {
    const timers = new Map(), requests = [];
    let n = 0;
    const client = {
        get: async () => ({ data: {} }),
        post: (url, _, options) => {
            requests.push({ url, options });
            return new Promise(() => {});
        },
    };
    const runner = backend(manyImages(9), client, {
        setTimeout: fn => { timers.set(++n, fn); return n; }, clearTimeout: id => timers.delete(id),
    });
    const pending = runner.runComfyWorkflow({ ...input, images: Array.from({ length: 9 }, () => new Blob(["ref"])) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 3);
    const opts = requests[0].options;
    opts.onUploadProgress({ loaded: 2 });
    opts.onUploadProgress({ loaded: 2 });
    assert.equal(n, 4);
    assert.equal(timers.size, 3);
    timers.get(4)();
    await assert.rejects(pending, /上传超时/);
    assert.equal(timers.size, 0);
    assert.ok(requests.every(r => r.url.endsWith("/upload/image") && r.options.signal.aborted));
    assert.equal(requests.length, 3);
});

test("a durable client ID precedes submit; crash recovery looks up the original job, never a new POST", async () => {
    let saved, posts = 0;
    const runner = backend(simple, {
        post: async (_url, data) => {
            assert.equal(saved.pendingClientId, data.client_id);
            posts++;
            return { data: { prompt_id: "original" } };
        },
        get: async url => {
            if (url.endsWith("/queue")) return { data: { queue_pending: [] } };
            if (url.includes("/history?")) return { data: { result: { prompt: [0, "original", {}, { client_id: saved.pendingClientId }] } } };
            if (url.includes("/history/")) return { data: { original: { status: { completed: true }, outputs: { 21: [file("original.mp4")] } } } };
            if (url.includes("/view?")) return { data: new Blob([url]) };
            return { data: {} };
        },
    });
    await assert.rejects(runner.runComfyWorkflow({ ...input, beforeVideoSubmit: async () => { throw Error("disk full"); } }), /disk full/);
    assert.equal(posts, 0);
    await runner.runComfyWorkflow({ ...input, beforeVideoSubmit: async job => { saved = JSON.parse(JSON.stringify(job)); } });
    assert.ok(saved.pendingClientId);
    const recovered = await runner.recoverComfyVideo(config, "test", saved);
    assert.match(await (await recovered.download()).text(), /original\.mp4/);
    assert.equal(posts, 1);
});

test("plain start/end respect port order; unknown pairs require confirmation tied to that wiring", () => {
    const graph = {
        a: { class_type: "LoadImage", inputs: { image: "last" } },
        b: { class_type: "LoadImage", inputs: { image: "first" } },
        pair: { class_type: "FramePair", inputs: { start: ["b", 0], end: ["a", 0], prompt: "old" } },
        out: { class_type: "SaveVideo", inputs: { video: ["pair", 0] } },
    };
    const prepare = p => compileWorkflowPlan(p, { image: 2, video: 0, audio: 0 }, "demo", {}).materialize(["first.png", "last.png"]);
    const data = prepare(preset(graph));
    assert.deepEqual([data.b.inputs.image, data.a.inputs.image], ["first.png", "last.png"]);
    graph.pair.inputs = { left_input: ["b", 0], right_input: ["a", 0], prompt: "old" };
    const p = preset(graph);
    assert.throws(() => prepare(p), /确认/);
    const report = mapper.diagnoseWorkflow(graph, p.mapping, "video");
    assert.equal(report.level, "review");
    p.mapping.reviewKey = report.reviewKey;
    assert.doesNotThrow(() => prepare(p));
    p.mapping.imageSlots.reverse();
    assert.throws(() => prepare(p), /确认/);
});

test("missing soundtrack across both passes needs explicit silent-reference consent", () => {
    const g = dual();
    for (const id of [7, 14]) delete g[id].inputs["ref_video_audios.ref_video_audio_0"];
    assert.throws(() => compile(g), /音轨/);
    const review = mapper.diagnoseWorkflow(g, preset(g).mapping, "video");
    assert.equal(review.level, "review");
    assert.doesNotThrow(() => compile(g, { reviewKey: review.reviewKey }));
});

test("copy and restore history: rewrite nested mentions and receipts but keep the historical file and forget old jobs", () => {
    const { remapCopiedPromptReferences, restoreVideoVersion } = loadSource("lib/canvas/video-node-result.ts", stubs);
    const vr = { prompt: "图片1", editorPrompt: "@[node:old]", options: {}, taskId: "task", deliveryId: "delivery",
        images: [{ id: "old", storageKey: "img:first" }], videos: [], audios: [],
        receipt: { images: [{ nodeId: "old", storageKey: "img:first" }], videos: [], audios: [] } };
    const meta = remapCopiedPromptReferences({ prompt: vr.editorPrompt, videoSource: vr, history: [{ videoSource: vr, content: "clip" }] }, new Map([["old", "new"]]));
    const restored = restoreVideoVersion({ metadata: meta }, meta.history[0]).metadata;
    assert.equal(restored.prompt, "@[node:new]");
    assert.equal(meta.videoSource.images[0].id, "new");
    assert.equal(restored.videoRetry.receipt.images[0].nodeId, "new");
    assert.equal(restored.videoRetry.images[0].storageKey, "img:first");
    assert.equal(restored.videoRetry.deliveryId, undefined);
    assert.equal(restored.videoRetry.taskId, undefined);
    assert.equal(vr.images[0].id, "old");
});

test("reference policy applies to source duration before network and counts a video with its soundtrack once", async () => {
    const g = dual();
    const p = preset(g, { maxTotalReferences: 1 });
    const check = durationMs => compileWorkflowPlan(p, { image: 0, video: 1, audio: 0 }, "clip", params, 1, [durationMs]);
    for (const ms of [2000, 15000]) assert.doesNotThrow(() => check(ms));
    for (const ms of [1999, 15001, 60000]) assert.throws(() => check(ms), /参考视频/);
    let requests = 0;
    const run = backend(g, { get: async () => { requests++; return { data: {} }; } });
    await assert.rejects(run.runComfyWorkflow({ ...input, params, videos: [{ name: "v.mp4", blob: new Blob(["v"]), durationMs: 60000 }] }), /参考视频/);
    await assert.rejects(run.runComfyWorkflow({ ...input, params, videos: [{ name: "v.mp4", blob: new Blob(["v"]) }] }), /无法确认/);
    await check(undefined).checkMissingDurations(async i => i === 0 ? 7000 : undefined);
    await assert.rejects(check(undefined).checkMissingDurations(async () => 18000), /2～15/);
    assert.equal(requests, 0);
    assert.throws(() => compileWorkflowPlan(p, { image: 1, video: 1, audio: 0 }, "clip", params, 1, [4000]), /总数/);
    delete g[7].inputs.reference_video_policy;
    delete g[14].inputs.reference_video_policy;
    assert.doesNotThrow(() => check(60000));
});

function manyImages(n) {
    const g = structuredClone(simple);
    for (let i=0; i<n; i++) {
        g["L"+i] = { class_type: "LoadImage", inputs: { image: "unused" } };
        g[21].inputs["image_"+i] = ["L"+i, 0];
    }
    return g;
}

test("bounded upload concurrency preserves order and refuses two different files with one returned path", async () => {
    const images = Array.from({length: 9}, (_, i) => new Blob(["img" + i]));
    for (const duplicate of [false, true]) {
        let active=0, peak=0, submitted;
        const client = {
            get: async url => ({ data: url.includes("/view?") ? new Blob(["v"]) : { j: { status: { completed: true }, outputs: { 21: [file("x.mp4")] } } } }),
            post: async (url,d) => {
                if(url.endsWith("/prompt")) { submitted=d.prompt;return {data:{prompt_id:"j"}}; }
                peak = Math.max(peak, ++active);
                const name = await d.get("image").text();
                await new Promise(resolve => setImmediate(resolve));
                active--;
                return { data: { name: duplicate ? "same.png" : name + ".png" } };
            }
        };
        const pending = backend(manyImages(9), client).runComfyWorkflow({ ...input, images });
        if (duplicate) {
            await assert.rejects(pending, /路径/);
            assert.equal(submitted, undefined);
        } else {
            await pending;
            assert.ok(peak >= 2 && peak <= 3);
            images.forEach((_, i) => assert.equal(submitted["L"+i].inputs.image, "img"+i+".png"));
        }
    }
});

test("preflight and POST are the same plan, even if an imported graph is replaced under its old timestamp", async () => {
    const g = dual();
    g[0].inputs.private_key = "private-example";
    const p = compile(g);
    const review = p.review();
    assert.equal(p.details.output, "#21 · H.264");
    assert.equal(p.details.duration, "10 s · #27");
    assert.equal(p.details.resolution, "0.4 MP · #29");
    assert.equal(p.details.upscale.scaleBy, 1.2);
    assert.deepEqual(p.routes[0].soundtrackSources, ["#v:2"]);
    assert.doesNotMatch(JSON.stringify({ review, details: p.details }), /private-example/);
    const ct = { image: 0, video: 1, audio: 0 };
    assert.doesNotThrow(() => compileWorkflowPlan(preset(g), ct, "demo", params, 888, [2500], review));
    const changed = structuredClone(g);
    changed[13].inputs.scale_by = 1.5;
    let requests = 0;
    const run = backend(changed, { get: async () => { requests++; } });
    await assert.rejects(run.runComfyWorkflow({ ...input, params, workflowReview: review,
        videos: [{ name: "v.mp4", blob: new Blob(["v"]), durationMs: 2500 }] }), /核对/);
    assert.equal(requests, 0);
    assert.throws(() => compileWorkflowPlan(preset(g), ct, "other", params, 888, [2500], review), /核对/);
    assert.throws(() => compileWorkflowPlan(preset(g), ct, "demo", { ...params, seconds: 5 }, 888, [2500], review), /核对/);
});

test("old receipts keep their original workflow even if a name changed hands before this upgrade", () => {
    const { m, channel, config } = configFixture();
    const helpers = loadSource("lib/canvas/canvas-generation-helpers.ts", {
        ...stubs, "@/stores/use-config-store": m, "@/services/file-storage": {}, "@/lib/canvas/canvas-node-factory": {},
    });
    const model = "local::main";
    const receipt = { model, workflowId: "workflow:b", channelId: "local" };
    const video = { type: "video", metadata: { model, videoRetry: { receipt, options: { model } } } };
    const current = () => helpers.buildGenerationConfig(config, video, "video").model;
    assert.equal(m.resolveModelWorkflowId(config, current()), "workflow:b");
    channel.models.pop();
    assert.throws(() => m.resolveModelRequestConfig(config, current(), "video"), /失效/);
    video.metadata.model = m.selectableModelsByCapability(config, "video")[0]; // explicit choice
    assert.equal(m.resolveModelWorkflowId(config, current()), "workflow:a");
});

test("manual hand-off remembers only the exact chosen output; missing status or changed files never auto-substitute", async () => {
    const job = { origin: config.baseUrl, servicePath: "/", promptId: "clip", outputNodeId: "21", awaitingOutput: true };
    const entry = { outputs: { 21: [file("first.mp4")] } };
    const runner = backend(simple, {
        get: async url => ({ data: url.includes("/view?") ? new Blob([url]) : { clip: entry } }),
    });
    await assert.rejects(runner.recoverComfyVideo(config, "w", job), /确认|完成/);
    entry.status = { completed: true };
    entry.outputs[21].push(file("chosen.mp4"));
    const selected = await runner.recoverComfyVideo(config, "w", job, undefined, async () => 1);
    const saved = JSON.parse(JSON.stringify(selected.job));
    assert.equal(saved.awaitingOutput, undefined);
    assert.equal(saved.selectedFile.filename, "chosen.mp4");
    entry.outputs[21].reverse();
    const repeated = await runner.recoverComfyVideo(config, "w", saved);
    assert.match(await (await repeated.download()).text(), /chosen\.mp4/);
    entry.outputs[21] = [file("different.mp4")];
    await assert.rejects(runner.recoverComfyVideo(config, "w", saved), /确认|变化/);
});

function previewRuntime(active, ids = { workflowId: "workflow:a" }) {
    const { m, config } = configFixture();
    let submission, uploads = 0, pending = 0, peak = 0, calls = 0, counter = 0;
    const cfg = { ...config, model: m.selectableModelsByCapability(config, "video")[0], size: "16:9", vquality: "0.4", videoSeconds: "5" };
    cfg.videoModel = cfg.model;
    const read = async key => {
        pending++;
        peak = Math.max(peak, pending);
        if (key.startsWith("missing")) throw Error("missing");
        return new Blob([key]);
    };
    const http = {
        isAxiosError: () => false,
        get: async url => ({ data: url.includes("/view?") ? new Blob(["final"]) : { j: { status: { completed: true }, outputs: { 21: [file("x.mp4")] } } } }),
        post: async (url, data) => {
            if (url.endsWith("/prompt")) { calls++; submission = data.prompt; return { data: { prompt_id: "j" } }; }
            const name = await data.get("image").text();
            if (++uploads % 2) await new Promise(resolve => setImmediate(resolve));
            pending--;
            return { data: { name: name + ".media" } };
        },
    };
    const deps = {
        ...mappingStubs, axios: { default: http }, nanoid: { nanoid: () => "task" + ++counter },
        "@/lib/desktop-runtime": { isLocalMediaTarget: () => false, localMediaPlaybackUrl: () => "" },
        "@/services/file-storage": { getMediaBlob: read }, "@/services/image-storage": { getImageBlob: read },
        "@/lib/seedance-video": { ...stubs["@/lib/seedance-video"], boolConfig: value => value === "true" },
        "@/services/comfy-workflow-storage": { getComfyWorkflowPreset: async id => id === ids.workflowId ? active : null },
        "@/lib/canvas/canvas-resource-references": require("./canvas-harness.cjs").resource,
        "@/lib/canvas/canvas-node-factory": {}, "@/stores/use-config-store": m, "@/services/api/image": {},
    };
    deps["./comfy-workflow"] = loadSource("services/api/comfy-workflow.ts", deps);
    deps["@/services/api/video"] = loadSource("services/api/video.ts", deps);
    for (const name of ["canvas-node-generation", "canvas-generation-helpers", "video-node-result", "canvas-generation-preview"]) {
        deps["@/lib/canvas/" + name] = loadSource("lib/canvas/" + name + ".ts", deps);
    }
    const preview = deps["@/lib/canvas/canvas-generation-preview"].buildCanvasGenerationPreview;
    return {
        cfg, preview,
        async send(view) {
            const c = view.confirmedReferences;
            await deps["@/services/api/video"].requestVideoGeneration(cfg, c.prompt.trim(), c.referenceImages, c.referenceVideos, c.referenceAudios, {
                workflowReview: view.workflowReview, workflowUpdatedAt: active.updatedAt,
            });
            return { submission, peak, calls, uploads };
        },
    };
}

test("canvas preview matches service payload when original files upload out of order", async () => {
    const { mk, edge } = require("./canvas-harness.cjs");
    const graph = dual();
    for (let i=0; i<4; i++) {
        const id = "img" + i;
        graph[id] = { class_type: "LoadImage", inputs: { image: "old.png" } };
        for (const n of [7, 14]) graph[n].inputs["ref_images.ref_image_" + i] = [id, 0];
        graph[0].inputs["reference_images.reference_image_" + i] = [id, 0];
    }
    const { cfg, preview, send } = previewRuntime({ ...preset(graph), name: "dual", updatedAt: "revision1" });
    const media = [mk("a","image"), mk("b","image"), mk("movie","video"), mk("c","image"), mk("d","image")];
    media.forEach(item => { item.metadata.storageKey = "file-" + item.id; item.metadata.durationMs = 3000; });
    const nodes = [mk("target", "video"), ...media.slice().reverse()];
    const connections = media.map(item => edge(item.id, "target"));
    const view = await preview({ config: cfg, mode: "video", prompt: " @[node:c]  ", nodeId: "target", nodes, connections });
    assert.deepEqual(view.warnings, []);
    assert.deepEqual(view.references.map(r => r.route.loaders[0].nodeId), ["img0","img1","v","img2","img3"]);
    assert.ok(view.parameters.some(p => p.value === "#21 · H.264"));
    const { submission, peak, calls, uploads } = await send(view);
    assert.deepEqual([peak,calls,uploads], [3,1,5]);
    assert.equal(submission[0].inputs.prompt, view.prompt);
    assert.equal(submission[27].inputs.value, 5);
    for (const r of view.references) {
        const binding = r.route.loaders[0];
        assert.equal(submission[binding.nodeId].inputs[binding.inputName], "file-" + r.nodeId + ".media");
    }
});

test("H3 checks the full prompt path, time expression vs output FPS and second-pass latent ports", () => {
    const make = () => {
        const g = dual();
        g[92] = { class_type: "CR Prompt Text", inputs: { prompt: "initial" } };
        g[0].inputs.prompt = ["92", 0];
        g[96] = { class_type: "easy showAnything", inputs: { anything: ["0", 0] } };
        g[7].inputs.prompt = g[14].inputs.prompt = ["96", 0];
        g[15] = { class_type: "MiniMaxH3TwoPassLatentReconcileT8Advanced", inputs: { learned_latent: ["13", 0], highres_template: ["14", 1] } };
        g[19].inputs.latent_image = ["15", 0];
        return g;
    };
    assert.equal(compile(make()).details.seed, "#11");
    for (const change of [
        g => g[30].inputs.expression = "a * 30",
        g => g[30].inputs.expression = "120",
        g => g[21].inputs.frame_rate = 30,
        g => g[15].inputs.highres_template = ["14", 0],
        g => g[15].inputs.learned_latent = ["13", 2],
        g => g[0].inputs.prompt = ["92", 1],
        g => g[96].inputs.anything = ["0", 1],
        g => g[19].inputs.noise = ["11", 1],
    ]) {
        const g = make();
        change(g);
        assert.throws(() => compile(g), /时长|帧率|端口|输出|种子/);
    }
});

test("manual bindings respect the actual primitive destination, not just its scalar name", () => {
    const g = {
        x: { class_type: "PrimitiveInt", inputs: { value: 1280 } },
        f: { class_type: "PrimitiveInt", inputs: { value: 15 } },
        t: { class_type: "VideoGenerator", inputs: { width: ["x", 0], fps: ["f", 0], prompt: "old", seconds: 5 } },
        out: { class_type: "SaveVideo", inputs: { video: ["t", 0], note: "old.png" } },
    };
    for (const patch of [
        { seed: { nodeId: "x", inputName: "value" } },
        { fps: undefined, resolution: { nodeId: "f", inputName: "value" } },
        { imageSlots: [{ nodeId: "out", inputName: "note" }] },
    ]) {
        assert.throws(() => mapper.validateWorkflowMapping(g, preset(g, patch).mapping, "video"), /参数|素材|参考/);
    }
    assert.doesNotThrow(() => mapper.validateWorkflowMapping(g, preset(g).mapping, "video"));
});

test("media roles exclude timing controls and reject the MASK output instead of the image", () => {
    const g = {
        a: { class_type: "LoadImage", inputs: { image: "last" } },
        b: { class_type: "LoadImage", inputs: { image: "first" } },
        num: { class_type: "PrimitiveInt", inputs: { value: 0 } },
        stage: { class_type: "TimeRange", inputs: { start: ["num", 0], end: 100 } },
        pair: { class_type: "FramePair", inputs: { start: ["b", 0], end: ["a", 0], prompt: "old", range: ["stage", 0] } },
        out: { class_type: "SaveVideo", inputs: { video: ["pair", 0] } },
    };
    const check = () => mapper.validateWorkflowMapping(g, preset(g).mapping, "video");
    assert.doesNotThrow(check);
    g.pair.inputs.start[1] = 1;
    assert.throws(check, /端口|图像/);
});

test("dimension recognition follows the primary pass, never the first preprocessor or a coincidental second selector", () => {
    const g = dual();
    g[1] = { class_type: "ResolutionSelector", inputs: { aspect_ratio: "1:1", megapixels: 0.1 } };
    g[0].inputs.auxiliary = ["1", 0];
    const { mapping } = preset(g);
    assert.equal(mapping.resolution.nodeId, "29");
    assert.equal(mapping.ratio.nodeId, "29");
    const result = compile(g).materialize(["demo.mp4"]);
    assert.equal(result[1].inputs.megapixels, 0.1);
    const multi = {
        a: { class_type: "GenerateVideo", inputs: { megapixels: 0.5, width: 768, height: 768, prompt: "start" } },
        b: { class_type: "GenerateVideo", inputs: { megapixels: 1, width: 1280, height: 720 } },
        out: { class_type: "SaveVideo", inputs: { video: ["a", 0], secondary: ["b", 0] } },
    };
    assert.equal(preset(multi).mapping.resolution, undefined);
    assert.equal(preset(multi).mapping.width, undefined);
});

test("a stalled remote reference cannot stall the queue or receive ComfyUI credentials", async () => {
    const timers = new Map(), downloads = [];
    let n = 0, posts = 0;
    const runner = backend(manyImages(1), {
        get: (url, opts) => {
            if (!url.startsWith("https://media.invalid/")) return Promise.resolve({ data: {} });
            downloads.push(opts);
            return new Promise(() => {});
        },
        post: () => { posts++; throw new Error("unexpected POST"); },
    }, {
        setTimeout: fn => { timers.set(++n, fn); return n; }, clearTimeout: id => timers.delete(id),
        fetch: () => new Promise(() => {}),
    });
    const pending = runner.runComfyWorkflow({ ...input, images: ["https://media.invalid/pic.png"] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].headers?.Authorization, undefined);
    downloads[0].onDownloadProgress({ loaded: 256 });
    assert.equal(timers.size, 1);
    timers.get(n)();
    await assert.rejects(pending, /读取.*超时/);
    assert.equal(posts, 0);
    assert.equal(timers.size, 0);
});

test("a custom H3 timing formula needs consent for that formula, and a fixed duration cannot hide a bypass", () => {
    const g = dual();
    g[30].inputs.expression = "a * 24 + 3";
    const report = mapper.diagnoseWorkflow(g, preset(g).mapping, "video");
    assert.equal(report.level, "review");
    assert.throws(() => compile(g), /公式/);
    const reviewed = { reviewKey: report.reviewKey };
    assert.doesNotThrow(() => compile(g, reviewed));
    g[30].inputs.expression = "a * 24 + 4";
    assert.throws(() => compile(g, reviewed), /公式/);
    g[30].inputs.expression = "a * 24";
    g[0].inputs.duration_seconds = 3;
    assert.throws(() => compile(g, { duration: undefined, fixedDuration: true }), /时长|秒数/);
});

// Synthetic topology only: no user file, prompt, API key or real inference is needed.
function referenceBanks(enhance) {
    const g = dual();
    delete g.v;
    delete g.m;
    if (!enhance) {
        delete g[98];
        g[0] = { class_type: "PrimitiveString", inputs: { value: "placeholder" } };
    }
    const classes = { image: "LoadImage", video: "VHS_LoadVideo", audio: "LoadAudio" };
    for (const [kind, size] of Object.entries({ image: 9, video: 3, audio: 3 })) {
        for (let i = size - 1; i >= 0; i--) {
            const id = kind + i;
            g[id] = { class_type: classes[kind], inputs: { [kind]: "old" } };
            for (const pass of [7, 14]) {
                g[pass].inputs["ref_" + kind + "s.ref_" + kind + "_" + i] = [id, 0];
                if (kind === "video") g[pass].inputs["ref_video_audios.ref_video_audio_" + i] = [id, 2];
            }
            if (!enhance || kind === "audio") continue;
            const source = kind === "video" ? "merge" + i : id;
            if (kind === "video") g[source] = { class_type: "GH_AudioVideoMerger", inputs: { 图像: [id, 0], 音频: [id, 2], 保存视频: false } };
            g[0].inputs["reference_" + kind + "s.reference_" + kind + "_" + i] = [source, 0];
        }
    }
    return g;
}

test("all 318 nonempty combinations match preview, loaders, both sampling passes and enhancement after asynchronous uploads", async () => {
    const { mk, edge } = require("./canvas-harness.cjs");
    let checked = 0, submitted = 0;
    for (const enhance of [false, true]) {
        const g = referenceBanks(enhance), original = structuredClone(g);
        const { cfg, preview, send } = previewRuntime({ ...preset(g), name: "test", updatedAt: "test" });
        for (let image = 0; image <= 9; image++) for (let video = 0; video <= 3; video++) for (let audio = 0; audio <= 3; audio++) {
            if (!(image + video + audio)) continue;
            const counts = { image, video, audio };
            const sources = Object.entries(counts).flatMap(([kind, count]) => Array.from({ length: count }, (_, i) => {
                const node = mk(kind + i, kind, i);
                node.metadata.storageKey = "file-" + node.id;
                node.metadata.durationMs = 3000;
                return node;
            }));
            cfg.videoSeconds = String([5, 10, 15][submitted % 3]);
            cfg.size = submitted % 2 ? "16:9" : "864x480";
            const view = await preview({
                config: cfg, mode: "video", nodeId: "target", nodes: [...sources].reverse().concat(mk("target", "video")),
                connections: sources.map(n => edge(n.id, "target")), prompt: sources.map(n => "@[node:" + n.id + "]").reverse().join(" "),
            });
            assert.deepEqual(view.warnings, []);
            const { submission: body, peak } = await send(view);
            assert.ok(peak <= 3);
            assert.equal(body[27].inputs.value, +cfg.videoSeconds);
            assert.equal(view.references.length, sources.length);
            for (const r of view.references) {
                const loader = r.route.loaders[0].nodeId;
                assert.equal(loader, r.type + r.route.index);
                assert.equal(body[loader].inputs[r.type], "file-" + r.nodeId + ".media");
                checked++;
            }
            for (const [kind, size] of Object.entries({ image: 9, video: 3, audio: 3 })) {
                for (let i = 0; i < size; i++) {
                    const id = kind + i, used = i < counts[kind];
                    assert.equal(Boolean(body[id]), used);
                    for (const stage of [7, 14]) {
                        const inputs = body[stage].inputs;
                        assert.deepEqual(inputs["ref_" + kind + "s.ref_" + kind + "_" + i], used ? [id, 0] : undefined);
                        if (kind === "video") assert.deepEqual(inputs["ref_video_audios.ref_video_audio_" + i], used ? [id, 2] : undefined);
                    }
                    if (!enhance || kind === "audio") continue;
                    const src = kind === "video" ? "merge" + i : id;
                    assert.deepEqual(body[0].inputs["reference_" + kind + "s.reference_" + kind + "_" + i], used ? [src, 0] : undefined);
                    if (kind === "video") assert.deepEqual(body[src], used ? original[src] : undefined);
                }
            }
            submitted++;
        }
        assert.deepEqual(g, original);
    }
    assert.deepEqual([submitted, checked], [318, 2400]);
});

test("a previous model's invalid duration cannot block a workflow explicitly set to fixed time", async () => {
    const { mk } = require("./canvas-harness.cjs");
    const graph = {
        g: { class_type: "GenerateVideo", inputs: { prompt: "old", seconds: 5 } },
        21: { class_type: "SaveVideo", inputs: { video: ["g", 0], frame_rate: 24 } },
    };
    const locked = { ...preset(graph, { duration: undefined, fixedDuration: true, fixedRatio: true, fixedResolution: true }), updatedAt: "fixed" };
    const { cfg, preview, send } = previewRuntime(locked);
    cfg.videoSeconds = "-1";
    const view = await preview({ config: cfg, mode: "video", nodeId: "v", nodes: [mk("v", "video")], connections: [], prompt: "demo" });
    assert.deepEqual(view.warnings, []);
    assert.match(view.parameters[0].value, /固定.*5/);
    const { submission } = await send(view);
    assert.equal(submission.g.inputs.seconds, 5);
    const mapped = preset(graph, { fixedRatio: true, fixedResolution: true });
    assert.throws(() => compileWorkflowPlan(mapped, { image: 0, video: 0, audio: 0 }, "demo", { seconds: -1 }), /时长/);
});

test("a saved retry cannot submit out-of-range explicit video and audio tags, or count a soundtrack twice", () => {
    const p = preset(referenceBanks(true));
    const build = text => compileWorkflowPlan(p, { image: 1, video: 2, audio: 1 }, text, params);
    assert.doesNotThrow(() => build("4K 24fps <Picture 1> <Video 2> <Audio 1>"));
    for (const tag of ["<Picture 2>", "<Video 0>", "<Video 3>", "<audio 2>", "<Audio 0>"]) {
        assert.throws(() => build(tag), /引用/);
    }
});

test("relabeling every node and reversing input insertion order leaves the complete submitted graph equivalent", () => {
    const original = referenceBanks(true);
    const ids = new Map(Object.keys(original).map((id, i) => [id, "new:" + (100 - i)]));
    const move = graph => Object.fromEntries(Object.entries(graph).reverse().map(([id, n]) => [ids.get(id), {
        ...n, inputs: Object.fromEntries(Object.entries(n.inputs).reverse().map(([key, value]) => [
            key, Array.isArray(value) ? [ids.get(value[0]), value[1]] : value,
        ])),
    }]));
    const submit = g => {
        const plan = compileWorkflowPlan(preset(g), { image: 3, video: 2, audio: 1 }, "demo", params, 12345);
        return plan.materialize(plan.routes.map(r => r.kind + r.index + ".media"));
    };
    assert.deepEqual(submit(move(original)), move(submit(original)));
});
