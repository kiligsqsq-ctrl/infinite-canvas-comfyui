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
