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
        "@/services/api/video": { storeGeneratedVideo: async () => ({ storageKey:"video:new" }) },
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

const mappingStubs = {
    ...stubs,
    "@/lib/canvas/comfy-workflow-bindings": loadSource("lib/canvas/comfy-workflow-bindings.ts"),
    "@/lib/canvas/video-preset-size": loadSource("lib/canvas/video-preset-size.ts"),
    "@/lib/desktop-runtime": { isLocalMediaTarget: () => false },
    "./auth-headers": { bearerAuthHeaders: () => ({}) },
};
const mapper = loadSource("lib/canvas/comfy-workflow-mapping.ts", mappingStubs);
mappingStubs["@/lib/canvas/comfy-workflow-mapping"] = mapper;
const plan = loadSource("lib/canvas/comfy-reference-plan.ts", stubs);
mappingStubs["@/lib/canvas/comfy-reference-plan"] = plan;
const api = loadSource("services/api/comfy-workflow.ts", { ...mappingStubs, axios: {} });

test("detect outputs independently of loaders; follow positive text, not the sampler wire", () => {
    const graph = {
        1: {class_type:"VHS_LoadVideo", inputs:{video:"old.mp4", format:"AnimateDiff", force_size:"Disabled"}},
        2: {class_type:"CLIPTextEncode", inputs:{text:"negative"}},
        3: {class_type:"KSampler", inputs:{positive:["6",0],negative:["2",0],latent_image:["1",0]}},
        6: {class_type:"CLIPTextEncode", inputs:{text:"positive"}},
        7: {class_type:"SaveImage", inputs:{images:["3",0]}},
        8: {class_type:"PreviewImage", inputs:{images:["3",0]}},
    };
    assert.equal(mapper.guessWorkflowCapability(graph), "image");
    const mapping = mapper.guessMapping(graph, "image");
    assert.deepEqual(mapping.prompt, {nodeId:"6", inputName:"text"});
    assert.deepEqual(mapping.videoSlots, [{nodeId:"1",inputName:"video"}]);
    assert.equal(mapping.outputNodeId, "7");
    mapper.validateWorkflowMapping(graph,mapping);
    assert.throws(() => mapper.validateWorkflowMapping(graph,{...mapping,prompt:{nodeId:"3",inputName:"positive"}}),/不可写/);
    assert.throws(() => mapper.validateWorkflowMapping(graph,{...mapping,videoSlots:[...mapping.videoSlots,{nodeId:"1",inputName:"format"}]}),/槽位重复/);
    graph[9] = graph[7];
    assert.equal(mapper.guessMapping(graph,"image").outputNodeId, "");
});

test("Dasiwa prompt follows showAnything through the enhancer, never its display string or API input", () => {
    const graph = {
        7: {class_type:"MiniMaxH3AudioConditioningT8",inputs:{prompt:["96",0],length:["30",1]}},
        27: {class_type:"PrimitiveFloat",inputs:{value:5}},
        30: {class_type:"ComfyMathExpression",inputs:{"values.a":["27",0]}},
        92: {class_type:"CR Prompt Text",inputs:{prompt:"prompt"}},
        96: {class_type:"easy showAnything",inputs:{text:"preview",anything:["138",0]}},
        137: {class_type:"CR Prompt Text",inputs:{prompt:"unrelated"}},
        138: {class_type:"MiniMaxH3PromptEnhancerT8",inputs:{api_key:["137",0],prompt:["92",0]}},
    };
    const mapping = mapper.guessMapping(graph,"video");
    assert.deepEqual(mapping.prompt,{nodeId:"92",inputName:"prompt"});
    assert.deepEqual(mapping.duration,{nodeId:"27",inputName:"value"});
});

test("only accept a unique final fallback on completed jobs; ignore wrong type, temporary or failed results", () => {
    const file = (filename,type="output") => ({filename,type});
    const entry = {status:{completed:true},outputs:{10:[file("preview.mp4","temp")],20:[file("thumb.png")]}};
    const select = () => api.selectComfyOutput(entry,"20","video");
    assert.equal(select(),null);
    entry.outputs[30] = [file("done.mp4")];
    assert.equal(select().filename,"done.mp4");
    entry.outputs[31] = [file("other.mp4")];
    assert.throws(select,/多个结果/);
    entry.outputs[20] = [file("mapped.mp4")];
    assert.equal(select().filename,"mapped.mp4");
    entry.status.completed = false;
    assert.equal(select(),null);
    entry.status.status_str = "error";
    assert.throws(select,/执行失败/);
});

test("corrupt canvas connection arrays are rejected before import", () => {
    const { validateCanvasImport } = loadSource("lib/canvas/validate-canvas-import.ts");
    const data = {app:"infinite-canvas",version:3,projects:[{project:{title:"canvas",nodes:[],connections:[]},files:[]}]};
    validateCanvasImport(data,new Map());
    data.projects[0].project.connections = {};
    assert.throws(() => validateCanvasImport(data,new Map()), /Invalid canvas/);
});

test("non-enhanced H3: both sampling passes get the same canvas input; original graph stays intact", async () => {
    const graph = {
        1:{class_type:"LoadImage",inputs:{image:"old-1.png"}},
        2:{class_type:"LoadImage",inputs:{image:"old-2.png"}},
        7:{class_type:"MiniMaxH3AudioConditioningT8",inputs:{"ref_images.ref_image_0":["1",0],prompt:["92",0]}},
        14:{class_type:"MiniMaxH3AudioConditioningT8",inputs:{"ref_images.ref_image_0":["2",0],prompt:["92",0]}},
        21:{class_type:"VHS_VideoCombine",inputs:{images:["14",0],audio:["7",1]}},
        92:{class_type:"CR Prompt Text",inputs:{prompt:"old"}},
    };
    const preset = {capability:"video",workflow:graph,mapping:mapper.guessMapping(graph,"video"),updatedAt:"v2"};
    let submitted;
    const client = {
        get: async () => ({data:{}}),
        post: async (url,data) => {
            if (url.endsWith("/upload/image")) return {data:{name:"new.png"}};
            submitted = data.prompt;
            throw new Error("test-stop");
        },
    };
    const {runComfyWorkflow} = loadSource("services/api/comfy-workflow.ts",{
        ...mappingStubs,axios:{default:client},
        "@/services/comfy-workflow-storage":{getComfyWorkflowPreset:async () => preset},
    });
    const request = {workflowId:"id",capability:"video",config:{baseUrl:"http://localhost:8188",apiKey:"stub"},prompt:"new",images:[new Blob(["img"],{type:"image/png"})]};
    await assert.rejects(runComfyWorkflow({...request,workflowUpdatedAt:"v1"}),/工作流已更改/);
    assert.equal(submitted,undefined);
    await assert.rejects(runComfyWorkflow(request));
    assert.equal(submitted[1].inputs.image,"new.png");
    assert.equal(submitted[2].inputs.image,"new.png");
    assert.equal(submitted[92].inputs.prompt,"new");
    assert.equal(graph[2].inputs.image,"old-2.png");
});

test("asset import skips existing keys before writing and isolates new library keys", async () => {
    const writes = [];
    const key = "image:a";
    const payload = {app:"infinite-canvas",version:1,assets:[{kind:"image",title:"image",tags:[],data:{storageKey:key}}],files:[{storageKey:key,path:"a",bytes:3,mimeType:"image/png"}]};
    const zip = new Map([["assets.json",new Blob([JSON.stringify(payload)])],["a",new Blob(["new"])]]);
    const { readAssetPackage } = loadSource("pages/assets/asset-transfer.ts",{
        "file-saver":{},nanoid:{nanoid:()=>"fresh"},"@/lib/zip":{readZip:async()=>zip},
        "@/services/image-storage":{setImageBlob:async k=>{writes.push(k);return "blob:fresh";}},
        "@/services/file-storage":{},
    });
    assert.equal((await readAssetPackage(null,payload.assets)).skipped,1);
    assert.deepEqual(writes,[]);
    const result = await readAssetPackage(null,[]);
    assert.deepEqual(writes,["image:fresh"]);
    assert.equal(result.assets[0].data.dataUrl,"blob:fresh");
    assert.equal((await readAssetPackage(null,result.assets)).skipped,1);
});

test("ignore disconnected loaders, keep the complete image preprocessing branch", () => {
    const graph = {
        1:{class_type:"LoadImage",inputs:{image:"unrelated.png"}},
        9:{class_type:"SaveImage",inputs:{images:["32",0]}},
        32:{class_type:"MiniMaxH3ImageConditioning",inputs:{"images.image_0":["48",0],prompt:["43",0],width:2048,height:2048}},
        43:{class_type:"PrimitiveStringMultiline",inputs:{value:"edit"}},
        45:{class_type:"LoadImage",inputs:{image:"original.png"}},
        48:{class_type:"ResizeImageMaskNode",inputs:{input:["56",0]}},
        56:{class_type:"ResizeImageMaskNode",inputs:{input:["45",0]}},
    };
    const m = mapper.guessMapping(graph, "image");
    assert.deepEqual(m.imageSlots,[{nodeId:"45",inputName:"image"}]);
    assert.equal(m.prompt.nodeId,"43");
    assert.equal(m.width.nodeId,"32");
    assert.deepEqual(Object.keys(mapper.workflowBranch(graph,"9")),["9","32","43","45","48","56"]);
    assert.ok(graph[1]);
});

test("asset index read failure never persists empty state over the original index", async () => {
    const writes = [];
    const {useAssetStore} = loadSource("stores/use-asset-store.ts", {
        zustand:require("../../web/node_modules/zustand"),
        "zustand/middleware":require("../../web/node_modules/zustand/middleware"),
        nanoid:{nanoid:()=>"asset"},
        "@/lib/localforage-storage":{primaryLocalForageStorage:{
            getItem:async () => {throw new Error("storage unavailable");},
            setItem:async (_,value) => writes.push(value),
        }},
        "@/services/image-storage":{}, "@/services/file-storage":{},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(useAssetStore.getState().storageError,true);
    assert.deepEqual(writes,[]);
});

test("Dasiwa preview routes name both passes, the merger and matching soundtrack, not old files", () => {
    const reference = { "ref_videos.ref_video_0": ["129", 0], "ref_video_audios.ref_video_audio_0": ["129", 2], "ref_audios.ref_audio_0": ["126", 0] };
    const graph = {
        7: { class_type: "MiniMaxH3AudioConditioningT8", inputs: { ...reference } },
        14: { class_type: "MiniMaxH3AudioConditioningT8", inputs: { ...reference } },
        129: { class_type: "VHS_LoadVideo", inputs: { video: "old.mp4" } },
        126: { class_type: "LoadAudio", inputs: { audio: "old.wav" } },
        137: { class_type: "GH_AudioVideoMerger", inputs: { "图像": ["129", 0], "音频": ["129", 2], "保存视频": false } },
        138: { class_type: "MiniMaxH3PromptEnhancerT8", inputs: { "reference_videos.reference_video_0": ["137", 0] } },
    };
    const mapping = mapper.guessMapping(graph, "video");
    const { routes, workflow } = plan.planWorkflowReferences(graph, mapping, { image: 0, video: 1, audio: 0 });
    assert.deepEqual(routes, [{kind:"video",index:0,loaders:[{nodeId:"129",inputName:"video"}],bridgeIds:["137"],targetIds:["7","14","138"],videoAudioIds:["7","14"]}]);
    assert.ok(!workflow[126] && graph[126]);
    assert.deepEqual(workflow[7].inputs["ref_video_audios.ref_video_audio_0"], ["129", 2]);
    assert.throws(() => plan.planWorkflowReferences(graph, mapping, {image:0, video:2, audio:0}), /最多支持/);
    graph[137].inputs["音频"] = ["126", 0];
    assert.throws(() => plan.planWorkflowReferences(graph, mapping, {image:0, video:1, audio:0}), /同一个视频/);
});

test("import diagnosis isolates branches, rejects cycles, and reports broken bindings before saving", () => {
    const graph = {
        1: { class_type: "Text", inputs: { text: "" } },
        2: { class_type: "Text", inputs: { text: "" } },
        3: { class_type: "SaveImage", inputs: { images: ["1", 0] } },
        4: { class_type: "SaveImage", inputs: { images: ["2", 0] } },
    };
    const diagnose = (m) => mapper.diagnoseWorkflow(graph, m, "image");
    assert.match(diagnose(mapper.guessMapping(graph,"image")).errors[0], /多个输出/);
    const m = mapper.guessMapping(graph, "image", "4");
    assert.deepEqual(m.prompt, { nodeId: "2", inputName: "text" });
    assert.equal(diagnose(m).ignored, 2);
    assert.deepEqual(diagnose(m).errors, []);
    assert.match(diagnose({ ...m, outputNodeId:"3" }).errors[0], /不属于当前输出/);
    graph[2].inputs.other = ["4",0];
    assert.match(diagnose(m).errors[0], /循环/);
    graph[2].inputs.other = ["99",0];
    assert.match(diagnose(m).errors[0], /连线无效/);
});

test("offscreen references retain order; render lookups cache by graph, not across edits", () => {
    const gen = loadSource("components/canvas/canvas-node-generation.ts", { ...stubs, "@/lib/canvas/canvas-resource-references": resource });
    const { createCanvasRenderIndex } = loadSource("lib/canvas/canvas-render-index.ts", {
        "@/components/canvas/canvas-node-generation": gen,
        "@/lib/canvas/canvas-resource-references": resource,
    });
    const video = mk("v","video");
    const nodes = [video, mk("a","image",80000), mk("b","image",-80000)];
    const edges = [{ ...edge("a","v"), id:"a1" }, { ...edge("b","v"), id:"b1" }];
    const index = createCanvasRenderIndex(nodes,edges);
    assert.equal(index.label(edges[1]),"图片2");
    assert.equal(index.mentions(video),index.mentions(video));
    assert.deepEqual(index.mentions(video).map(ref=>ref.nodeId),["a","b"]);
    assert.deepEqual(index.inputs("v").map(item=>item.nodeId),["a","b"]);
    assert.equal(createCanvasRenderIndex(nodes,edges.slice(1)).label(edges[1]),"图片1");
});

test("snapped preview matches drop even after intermediate motion; Alt disables snapping", () => {
    const geometry = loadSource("lib/canvas/canvas-node-geometry.ts", stubs);
    const drag = loadSource("lib/canvas/canvas-node-drag.ts", { ...stubs, "@/lib/canvas/canvas-node-geometry": geometry });
    const nodes = [mk("a","image"),mk("b","video")].map((n,i)=>({...n,position:{x:100*i,y:0},width:40,height:40}));
    const state = drag.startNodeDrag(nodes,new Set(["a"]),{clientX:0,clientY:0},2);
    const event = {clientX:116, clientY:0, altKey:false};
    const offset = drag.dragOffset(state,event);
    assert.equal(offset.dx,60);
    assert.equal(drag.dragOffset(state,{...event,altKey:true}).dx,58);
    const preview = drag.moveDraggedNodes(nodes,state,offset);
    assert.equal(preview[1],nodes[1]);
    assert.deepEqual(drag.finishDraggedNodes(preview,state,offset),preview);
    assert.equal(nodes[0].position.x,0);
});

test("edit history: rapid undo, redo branch and project reset keep independent snapshots", () => {
    const { createEditHistory } = loadSource("lib/canvas/canvas-edit-history.ts");
    const h = createEditHistory({ n: 0 });
    const restore = item => ({...item});
    h.commit({n:1});
    h.commit({n:2});
    assert.deepEqual(h.step("undo",restore),{n:1});
    assert.deepEqual(h.step("undo",restore),{n:0});
    assert.deepEqual(h.step("redo",restore),{n:1});
    h.commit({n:8});
    assert.equal(h.step("redo",restore),undefined);
    h.reset({n:9});
    assert.deepEqual(h.state(),{canUndo:false,canRedo:false});
});
