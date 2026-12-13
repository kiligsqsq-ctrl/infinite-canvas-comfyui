const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("../../web/node_modules/typescript");

function compile(source) {
    return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
}

function loadSource(file, stubs = {}) {
    const source = fs.readFileSync(path.join(__dirname, "../../web/src", file), "utf8");
    const module = { exports: {} };
    Function("require", "module", "exports", compile(source))((id) => Object.hasOwn(stubs, id) ? stubs[id] : require(id), module, module.exports);
    return module.exports;
}

test("Dasiwa merged video requires the same video loader and soundtrack in each slot", () => {
    const { getH3PromptEnhancedReferences } = loadSource("lib/canvas/comfy-h3-references.ts");
    const conditioning = { class_type: "MiniMaxH3AudioConditioningT8", inputs: { "ref_videos.ref_video_0": ["10", 0], "ref_video_audios.ref_video_audio_0": ["10", 2] } };
    const workflow = {
        1: structuredClone(conditioning),
        2: structuredClone(conditioning),
        10: { class_type: "VHS_LoadVideo", inputs: { video: "old.mp4" } },
        11: { class_type: "VHS_LoadVideo", inputs: { video: "different.mp4" } },
        20: { class_type: "GH_AudioVideoMerger", inputs: { "图像": ["10", 0], "音频": ["10", 2], "保存视频": false } },
        30: { class_type: "MiniMaxH3PromptEnhancerT8", inputs: { "reference_videos.reference_video_0": ["20", 0] } },
    };
    const parsed = getH3PromptEnhancedReferences(workflow);
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.slots.video[0].loaders, [{ nodeId: "10", inputName: "video" }]);
    assert.deepEqual(parsed.slots.video[0].bridges, ["20"]);
    workflow[20].inputs["音频"] = ["11", 2];
    assert.match(getH3PromptEnhancedReferences(workflow).error, /同一个视频/);
});

test("canvas history retains manual versions when rotating automatic snapshots", async () => {
    const values = new Map();
    const db = {
        getItem: async (id) => values.get(id),
        setItem: async (id, value) => values.set(id, value),
        iterate: async (each) => { for (const value of values.values()) each(value); },
    };
    let id = 0;
    const { saveCanvasVersion, readCanvasVersions } = loadSource("services/canvas-history-storage.ts", {
        localforage: { default: { createInstance: () => db } },
        nanoid: { nanoid: () => String(++id) },
    });
    await saveCanvasVersion({ id: "project", nodes: ["manual"] }, true);
    for (let frame = 0; frame < 12; frame++) await saveCanvasVersion({ id: "project", nodes: [frame] }, false, true);
    const history = await readCanvasVersions();
    assert.equal(history.length, 9);
    assert.deepEqual(history.find((entry) => entry.manual).project.nodes, ["manual"]);
    assert.equal(history.some((entry) => entry.project.nodes.includes(0)), false);
    assert.equal(history.some((entry) => entry.project.nodes.includes(11)), true);
});

const canvasTypes = loadSource("types/canvas.ts");
const stubs = {
    "@/types/canvas": canvasTypes,
    "@/i18n": { default: { t: (key) => key } },
    "@/lib/image-reference-prompt": { imageReferenceLabel: (i) => "图片" + (i + 1) },
    "@/lib/seedance-video": { seedanceReferenceLabel: (kind, i) => kind + (i + 1), SEEDANCE_REFERENCE_LIMITS: { images: 9, videos: 3, audios: 3 } },
    "@/lib/canvas/node-registry": { getNodeDefinition: () => undefined },
    "@/lib/canvas/comfy-h3-references": loadSource("lib/canvas/comfy-h3-references.ts"),
    "@/lib/image-utils": {}, "@/services/image-storage": {}, "@/services/comfy-workflow-storage": {},
    "@/stores/use-config-store": { resolveModelRequestConfig: c => c, resolveModelWorkflowId: c => c.workflowId },
};
const resource = loadSource("lib/canvas/canvas-resource-references.ts", stubs);
const { buildNodeGenerationContext } = loadSource("components/canvas/canvas-node-generation.ts", { ...stubs, "@/lib/canvas/canvas-resource-references": resource });
const mk = (id, type, y = 0) => ({ id, title: id, type, position: { x: 0, y }, metadata: { content: id, generationMode: "video" } });
const edge = (fromNodeId, toNodeId) => ({ fromNodeId, toNodeId });
test("video inputs follow incoming config and connection order; text @ survives movement and fails on disconnect", () => {
    const nodes = [mk("a","image",120), mk("b","image"), mk("c","config"), mk("v","video"), mk("t","text")];
    nodes[4].metadata.content = "use @[node:b]";
    const edges = [edge("a","c"), edge("b","c"), edge("t","c"), edge("c","v"), edge("a","v")];
    assert.equal(resource.buildNodeMentionReferences(nodes[4], nodes, edges).find(x => x.nodeId === "b").label, "图片2");
    for (const id of ["c", "v"]) {
        const context = buildNodeGenerationContext(id, nodes, edges, "go", true);
        assert.deepEqual(context.referenceImages.map(x => x.id), ["a","b"]);
        assert.equal(context.prompt, "go\n\nuse 图片2");
        assert.throws(() => buildNodeGenerationContext(id, nodes, edges.filter(e => e.fromNodeId !== "b"), "go", true), /disconnectedReference/);
    }
    const downstream = [edge("a","v"), edge("v","c"), edge("b","c")];
    assert.deepEqual(resource.getGenerationResourceNodes("v", nodes, downstream).map(n => n.id), ["a"]);
});
test("dragging backwards from the target creates the same edge", () => {
    const { normalizeConnection } = loadSource("lib/canvas/canvas-node-geometry.ts", stubs);
    const nodes = [mk("v","video"), mk("a","image")];
    assert.deepEqual(normalizeConnection("v","a",nodes,"target"), edge("a","v"));
    assert.deepEqual(normalizeConnection("a","v",nodes,"source"), edge("a","v"));
});
test("H3 rejects out-of-range Picture tags and connected but empty media", () => {
    const nodes = [mk("a","image"), mk("v","video"), mk("empty","video")];
    nodes[2].metadata.content = "";
    const inputs = [edge("a","v")];
    assert.equal(buildNodeGenerationContext("v",nodes,inputs,"<Picture 1>",true).prompt, "<Picture 1>");
    assert.throws(() => buildNodeGenerationContext("v",nodes,inputs,"<Picture 2>",true), /disconnectedReference/);
    assert.throws(() => buildNodeGenerationContext("v",nodes,[...inputs,edge("empty","v")],"go",true), /referenceResourceMissing/);
});
test("video history retains the original recipe through an in-place retry and restore", () => {
    const { beginVideoNode, replaceVideoContent, restoreVideoVersion } = loadSource("lib/canvas/video-node-result.ts", stubs);
    const recipe = { prompt: "A", editorPrompt: "@[node:a]", options: { videoSeconds:"5", vquality:"1.2" }, images:[{storageKey:"image:a"}], videos:[], audios:[] };
    const original = mk("v","video");
    original.metadata = { content:"blob:A", storageKey:"video:A", videoSource:recipe, prompt:"B" };
    const pending = beginVideoNode(original, { metadata: {videoRetry: { ...recipe, prompt:"B" }, status:"loading"} });
    assert.equal(pending.metadata.content, "blob:A");
    const done = replaceVideoContent(pending, {content:"blob:B", storageKey:"video:B"});
    const restored = restoreVideoVersion(done, done.metadata.history[0]);
    assert.equal(restored.id, "v");
    assert.equal(restored.metadata.content, "blob:A");
    assert.equal(restored.metadata.prompt, "@[node:a]");
    assert.equal(restored.metadata.seconds, "5");
    assert.deepEqual(restored.metadata.references, ["image:a"]);
    assert.equal(restored.metadata.history[0].videoSource.prompt, "B");
});

const videoApi = loadSource("services/api/video.ts", {
    ...stubs, axios: {}, nanoid: {}, "./comfy-workflow": {}, "./auth-headers": {},
    "@/services/file-storage": { uploadMediaFile: async (blob) => ({ bytes: blob.size }) },
});
test("reject unsupported reference counts and invalid seconds; preserve local MP", () => {
    const config = { model:"video", videoSeconds:"5", vquality:"1.2", serviceType:"comfyui" };
    const counts = { image:9, video:3, audio:3 };
    assert.equal(videoApi.videoRequestSettings(config).resolution, "1.2");
    assert.deepEqual(videoApi.videoInputWarnings(config, counts), []);
    for (const value of ["0","2.9","-5"]) {
        assert.equal(videoApi.videoInputWarnings({...config,videoSeconds:value}, counts).length, 1);
    }
    assert.equal(videoApi.videoInputWarnings({...config, serviceType:"api"}, counts).length, 3);
});
test("error bodies do not replace an existing video", async () => {
    for (const blob of [new Blob(), new Blob(["<html>forbidden</html>"]), new Blob(["{}"], {type:"application/json"})]) {
        await assert.rejects(videoApi.storeGeneratedVideo({blob}), /videoDownloadFailed/);
    }
});

test("saving a failed delivery again completes only its own task; history can dismiss a failed transfer", async () => {
    const task = { id:"task", status:"failed" };
    const registry = {
        tasks:[task],
        setTaskStatus(id, status) { assert.equal(id, task.id); task.status = status; },
    };
    const delivery = loadSource("stores/canvas/canvas-video-delivery.ts", {
        ...stubs,
        zustand: { create(init) {
            let state = init();
            return { getState: () => state, setState: (value) => { state = typeof value === "function" ? value(state) : value; } };
        } },
        "@/stores/use-generation-task-store": { useGenerationTaskStore: { getState: () => registry } },
        "@/services/file-storage": { uploadMediaFile: async () => ({ storageKey:"video:new" }) },
        "@/lib/canvas/canvas-node-factory": {}, "@/lib/canvas/video-node-result": {},
        "@/services/api/comfy-workflow": {}, "./use-canvas-store": {},
    });
    const key = delivery.videoDeliveryKey("p","v");
    const current = () => delivery.useVideoDeliveries.getState()[key];
    const saved = [];
    const transfer = delivery.createVideoDelivery("p","v", video => saved.push(video.storageKey), task.id);
    const output = { playbackUrl:"blob:new", download:async () => new Blob(["video"]) };
    transfer.onVideoOutput(output);
    transfer.fail();
    assert.equal(current().status, "failed");
    current().retry();
    assert.equal(current().status, "saving");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(saved, ["video:new"]);
    assert.equal(task.status, "completed");
    assert.equal(current(), undefined);
    const another = delivery.createVideoDelivery("p","v", () => assert.fail());
    another.onVideoOutput(output);
    another.fail();
    delivery.clearFailedVideoDelivery("p","v");
    assert.equal(current(), undefined);
});
