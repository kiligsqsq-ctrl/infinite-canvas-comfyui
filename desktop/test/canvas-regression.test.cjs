const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource, stubs, canvasTypes, resource, buildNodeGenerationContext, mk, edge, mappingStubs, mapper, plan, api } = require("./canvas-harness.cjs");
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
    for (const blob of [new Blob(), new Blob(["!"],{type:"video/mp4"}), new Blob(["bad"],{type:"application/octet-stream"}), new Blob(["<html>forbidden</html>"]), new Blob(["{}"], {type:"application/json"})]) {
        await assert.rejects(videoApi.storeGeneratedVideo({blob}), /videoDownloadFailed/);
    }
});

test("a truncated MP4 cannot be stored even when its initial boxes are intact", async () => {
    const ftyp = new Uint8Array([0,0,0,12,102,116,121,112,105,115,111,109]);
    const mdat = new Uint8Array([0,0,16,0,109,100,97,116,1,2,3]);
    const blob = new Blob([ftyp,mdat],{type:"video/mp4"});
    await assert.rejects(videoApi.storeGeneratedVideo({blob}), /videoDownloadFailed/);
});

test("saving a failed delivery again completes only its own task; history can dismiss a failed transfer", async () => {
    const task = { id:"task", status:"failed" };
    const registry = {
        tasks:[task], checkpointVideo:() => {},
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
        "@/services/api/comfy-workflow": {}, "./use-canvas-store": { confirmVideoCommit:async()=>true }, "@/services/file-storage": {},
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
        "@/services/image-storage":{}, "@/services/file-storage":{}, "@/services/canvas-project-storage":{},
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
    assert.deepEqual(routes, [{kind:"video",index:0,loaders:[{nodeId:"129",inputName:"video"}],bridgeIds:["137"],targetIds:["7","14","138"],videoAudioIds:["7","14"],soundtrackSources:["#129:2"]}]);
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
    const gen = loadSource("lib/canvas/canvas-node-generation.ts", { ...stubs, "@/lib/canvas/canvas-resource-references": resource });
    const { createCanvasRenderIndex } = loadSource("lib/canvas/canvas-render-index.ts", {
        "@/lib/canvas/canvas-node-generation": gen,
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

test("first/last ports override loader IDs, including preprocessors and the actual submitted graph", () => {
    const graph = {
        1:{class_type:"LoadImage",inputs:{image:"last.png"}},
        2:{class_type:"LoadImage",inputs:{image:"first.png"}},
        3:{class_type:"ImageScale",inputs:{image:["2",0]}},
        4:{class_type:"WanFirstLastFrameToVideo",inputs:{start_image:["3",0],end_image:["1",0],prompt:"old"}},
        5:{class_type:"PreviewVideo",inputs:{video:["4",0]}},
        6:{class_type:"LoadImage",inputs:{image:"junk.png"}},
    };
    const m = mapper.guessMapping(graph,"video");
    assert.deepEqual(m.imageSlots.map(x=>x.nodeId),["2","1"]);
    const branch = mapper.workflowBranch(graph,"5");
    assert.ok(!branch[6]);
    mapper.validateWorkflowMapping(branch,m,"video");
    assert.throws(()=>mapper.validateWorkflowMapping(branch,{...m,imageSlots:[]}), /未映射/);
    assert.throws(()=>mapper.validateWorkflowMapping(branch,{...m,imageSlots:[...m.imageSlots].reverse()}),/参考顺序/);
    const {workflow,routes} = plan.planWorkflowReferences(branch,m,{image:1,video:0,audio:0});
    assert.deepEqual(routes[0].ports,["#4.start_image"]);
    assert.ok(!workflow[1] && !workflow[4].inputs.end_image);
    workflow[4].inputs.prompt = "now";
    const submit = () => mapper.validateSubmittedGraph(workflow,m,"video","now",[{loader:m.imageSlots[0],path:"new.png"}]);
    assert.throws(submit,/素材/);
    workflow[2].inputs.image = "new.png";
    assert.equal(submit()[2].inputs.image,"new.png");
    assert.equal(graph[2].inputs.image,"first.png");
});

test("two H3 passes cannot silently use independent prompts", () => {
    const graph = {
        7:{class_type:"MiniMaxH3AudioConditioningT8",inputs:{prompt:["92",0]}},
        14:{class_type:"MiniMaxH3AudioConditioningT8",inputs:{prompt:"stale"}},
        21:{class_type:"VHS_VideoCombine",inputs:{images:["14",0],audio:["7",1]}},
        92:{class_type:"CR Prompt Text",inputs:{prompt:"old"}},
    };
    const m = mapper.guessMapping(graph,"video");
    assert.match(mapper.diagnoseWorkflow(graph,m,"video").errors[0], /共用/);
    delete graph[14].inputs.prompt;
    assert.match(mapper.diagnoseWorkflow(graph,m,"video").errors[0], /提示词/);
    graph[14].inputs.prompt = ["92",0];
    assert.deepEqual(mapper.diagnoseWorkflow(graph,m,"video").errors,[]);
});

test("follow transformed first frame and primitive filename, or stop on ambiguous sources", () => {
    const graph = {
        1:{class_type:"LoadImage",inputs:{image:["8",0]}},
        8:{class_type:"PrimitiveString",inputs:{value:"stale.png"}},
        99:{class_type:"LoadImage",inputs:{image:"first.png"}},
        3:{class_type:"MaskToImage",inputs:{mask:["99",1]}},
        4:{class_type:"WanFirstLastFrameToVideo",inputs:{start_image:["3",0],end_image:["1",0],prompt:"old"}},
        5:{class_type:"SaveVideo",inputs:{video:["4",0]}},
    };
    const mapping = mapper.guessMapping(graph,"video");
    assert.deepEqual(mapping.imageSlots.map(s=>s.nodeId),["99","8"]);
    mapper.validateWorkflowMapping(graph,mapping,"video");
    assert.throws(()=>mapper.validateWorkflowMapping(graph,{...mapping,imageSlots:mapping.imageSlots.slice(0,1)}),/未映射/);
    graph[1]={class_type:"LoadImageFromPath",inputs:{image_path:"stale.png"}};
    const paths = mapper.guessMapping(graph,"video");
    assert.deepEqual(paths.imageSlots[1],{nodeId:"1",inputName:"image_path"});
    assert.throws(()=>mapper.validateWorkflowMapping(graph,{...paths,imageSlots:paths.imageSlots.slice(0,1)}),/未映射/);
    graph[3].inputs.second_mask=["1",1];
    assert.throws(()=>mapper.validateWorkflowMapping(graph,mapping),/唯一追踪/);
});

test("backup includes retry-only media and masks, never treats prompt text as a key", () => {
    const {mapCanvasMedia,canvasMediaKeys,validateCanvasImport} = loadSource("lib/canvas/validate-canvas-import.ts");
    const metadata={prompt:"image:unused",references:["image:src"],editMask:{storageKey:"image:mask"},videoRetry:{videos:[{storageKey:"video:v"}]}};
    const project={title:"P",nodes:[{type:"image",id:"1",width:32,height:32,position:{x:0,y:0},metadata}],connections:[]};
    const keys=canvasMediaKeys(project);
    assert.deepEqual(keys,["image:src","image:mask","video:v"]);
    const files=keys.map(storageKey=>({storageKey,path:storageKey,bytes:1}));
    const zip=new Map(keys.map(k=>[k,new Blob(["1"])]));
    const check=()=>validateCanvasImport({app:"infinite-canvas",version:3,projects:[{project,files}]},zip);
    check();
    zip.delete("image:src");
    assert.throws(check,/image:src/);
    files.shift();
    assert.throws(check,/image:src/);
    assert.deepEqual(mapCanvasMedia(metadata,k=>k+"2"),{prompt:"image:unused",references:["image:src2"],editMask:{storageKey:"image:mask2"},videoRetry:{videos:[{storageKey:"video:v2"}]}});
});

test("targeted cancellation verifies queue after HTTP success and never interrupts another job", async t => {
    const calls = [];
    let accepted = true;
    let running = [[1,"mine"],[2,"other"]], pending = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        calls.push(url);
        if (url.endsWith("/cancel")) return {ok:accepted};
        if (url.endsWith("/queue") && init.method === "POST") {
            assert.deepEqual(JSON.parse(init.body), {delete:["mine"]});
            pending = [];
        }
        return {ok:true,json:async()=>({queue_running:running,queue_pending:pending})};
    });
    const cancel = () => api.cancelComfyPrompt("http://local",{},"mine");
    assert.equal(await cancel(),false);
    running = [[2,"other"]];
    pending = [[1,"mine"]];
    assert.equal(await cancel(),true);
    assert.equal(calls.some(url=>url.includes("/interrupt")),false);
    assert.equal(calls.filter(url=>url.endsWith("/queue")).length,4);
    accepted = false;
    assert.equal(await cancel(),false);
});

test("two asset windows merge independent changes and cannot overwrite a competing edit", async (t) => {
    let raw = JSON.stringify({state:{assets:[{kind:"text",id:"old",title:"original"}]},version:0});
    let sequence=0;
    const open = ()=>loadSource("stores/use-asset-store.ts", {
        zustand:require("../../web/node_modules/zustand"),
        "zustand/middleware":require("../../web/node_modules/zustand/middleware"),
        nanoid:{nanoid:()=>String(++sequence)},
        "@/lib/localforage-storage":{primaryLocalForageStorage:{getItem:async()=>raw}},
        "@/services/canvas-project-storage":{canvasTransaction:async (_,run)=>{
            const read={result:raw};
            run({abort:()=>{throw Error("conflict");},objectStore:()=>({get:()=>read,put:v=>{raw=v;}})});
            read.onsuccess();
        }},
        "@/services/image-storage":{}, "@/services/file-storage":{},
    }).useAssetStore;
    const tick=()=>new Promise(resolve=>setImmediate(resolve));
    const a=open(), b=open();
    await tick();
    a.getState().addAsset({kind:"text",title:"A"});
    b.getState().addAsset({kind:"text",title:"B"});
    await tick();
    const titles=()=>JSON.parse(raw).state.assets.map(a=>a.title).sort();
    assert.deepEqual(titles(),["A","B","original"]);
    a.getState().updateAsset("old",{title:"keep"});
    await tick();
    b.getState().updateAsset("old",{title:"stale"});
    await tick();
    assert.deepEqual(titles(),["A","B","keep"]);
    assert.equal(b.getState().storageError,true);
});

test("Comfy video validates literal picture tags against the submitted count", () => {
    mapper.validatePictureReferences("<Picture 2> and <Picture 1>",2);
    assert.throws(()=>mapper.validatePictureReferences("<picture 2>",1), /picture 2/);
    assert.throws(()=>mapper.validatePictureReferences("<Picture 0>",2), /Picture 0/);
});

test("retry reads the stored mask, and a missing mask never becomes an unmasked edit", async () => {
    const {resolveEditMask} = loadSource("lib/canvas/canvas-generation-helpers.ts",{
        ...stubs, "@/lib/canvas/canvas-node-factory":{}, "@/services/file-storage":{},
        "@/services/image-storage":{imageToDataUrl:async ({storageKey})=>storageKey==="image:mask"?"data:image/png;base64,mask":""},
    });
    const metadata={generationType:"edit",editMask:{storageKey:"image:mask"}};
    assert.equal((await resolveEditMask(metadata)).dataUrl,"data:image/png;base64,mask");
    assert.equal(await resolveEditMask({generationType:"generation"}),undefined);
    await assert.rejects(resolveEditMask({...metadata,editMask:{storageKey:"image:missing"}}),/蒙版/);
});

test("task identity, not shared node identity, scopes cancellation", () => {
    const tasks = loadSource("stores/use-generation-task-store.ts", {
        zustand:require("../../web/node_modules/zustand"),
        "zustand/middleware":require("../../web/node_modules/zustand/middleware"),
        nanoid:{nanoid:()=>"test"},
        "@/lib/localforage-storage":{localForageStorage:{getItem:()=>null,setItem:()=>{}}},
    });
    const stopped=[];
    tasks.registerGenerationStop("A",()=>stopped.push("A"));
    tasks.registerGenerationStop("B",()=>stopped.push("B"));
    tasks.stopRegisteredGeneration("A");
    tasks.forgetGenerationStop("A");
    tasks.stopRegisteredGeneration("A");
    assert.deepEqual(stopped,["A"]);
});

test("replacing an upstream video cannot silently send its old file through a config node", () => {
    const nodes = [mk("up", "video"), mk("cfg","config"), mk("down","video")];
    const edges = [edge("up","cfg"), edge("cfg","down")];
    const source = nodes[0].metadata;
    source.storageKey = "video:old";
    const submit = () => buildNodeGenerationContext("down", nodes, edges, "@[node:up]", true);
    for (const status of ["loading","error"]) {
        source.status = status;
        assert.throws(submit, /referenceNotReady/);
    }
    source.status = "success";
    source.storageKey = "video:new";
    assert.deepEqual(submit().referenceVideos.map(v => v.storageKey), ["video:new"]);
});

test("mapped video prefers final files over temp or gif previews, never guesses between finals", () => {
    const select = (...files) => api.selectComfyOutput({status:{completed:true}, outputs:{21:{gifs:files}}},"21","video");
    const final = {filename:"done.mp4",type:"output",format:"video/h265-mp4"};
    const preview = {filename:"preview.mp4",type:"temp"};
    assert.equal(select(preview,final,final),final);
    assert.equal(select({filename:"thumb.gif",type:"output"}, final),final);
    assert.equal(select(preview),null);
    assert.equal(select({filename:"source.mp4",type:"input"}),null);
    assert.equal(select({filename:"old-compatible.mp4"}).filename,"old-compatible.mp4");
    assert.throws(() => select(final,{...final,subfolder:"other"}),/多个结果/);
});

async function simulateQueue(mode) {
    let now = 0, posts = 0, reads = 0, queueChecks = 0;
    const workflow = { 1:{class_type:"Text",inputs:{text:""}},21:{class_type:"SaveVideo",inputs:{video:["1",0]}} };
    const preset = {capability:"video",workflow,mapping:{prompt:{nodeId:"1",inputName:"text"},outputNodeId:"21",imageSlots:[],videoSlots:[],audioSlots:[]}};
    const client = {
        isAxiosError:() => false,
        post:async () => { posts++; return {data:{prompt_id:"job"}}; },
        get:async (url, options) => {
            if (url.endsWith("/system_stats")) return {data:{}};
            if (url.includes("/view?")) return {data:new Blob(["delivered"])};
            assert.ok(options.timeout > 0);
            if (url.endsWith("/queue")) {
                queueChecks++;
                const job = [[42,"job"]];
                return {data:{queue_running:mode === "running" ? job : [],queue_pending:mode === "pending" ? job : []}};
            }
            assert.ok(url.endsWith("/history/job"));
            reads++;
            if (mode === "offline" || (mode === "flaky" && reads < 7)) throw Error("offline");
            if (now < 3700000 && mode !== "flaky") return {data:{}};
            return {data:{job:{status:{completed:true},outputs:{21:[{type:"output",filename:"done.mp4"}]}}}};
        },
    };
    const runner = loadSource("services/api/comfy-workflow.ts",{
        ...mappingStubs, axios:{default:client},
        "@/lib/desktop-runtime":{localMediaPlaybackUrl:()=>true},
        "@/services/comfy-workflow-storage":{getComfyWorkflowPreset:async()=>preset},
    },{
        Date:class extends Date { static now() { return now; } },
        setTimeout(fn,ms) { now+=ms; if(now>4000000) throw Error("test guard"); queueMicrotask(fn); return 1; },
        clearTimeout(){},
    });
    const result = await runner.runComfyWorkflow({workflowId:"w",config:{baseUrl:"http://localhost",apiKey:"stub"},capability:"video",prompt:"test"});
    assert.equal(await result.text(), "delivered");
    assert.equal(posts,1);
    return {now,reads,queueChecks};
}

test("a queued or running job stays alive beyond one hour; missing jobs still terminate",async()=>{
    for (const state of ["pending","running"]) {
        const res=await simulateQueue(state);
        assert.ok(res.now>3600000 && res.queueChecks>0);
    }
    await assert.rejects(simulateQueue("missing"), /未找到任务/);
});

test("reconnects to the original job without resubmitting; prolonged loss gives recovery instructions",async()=>{
    const {now,reads}=await simulateQueue("flaky");
    assert.equal(reads,7);
    assert.ok(now>6000);
    await assert.rejects(simulateQueue("offline"), /找回成片/);
});

test("media URL reads coalesce; active, undo and library consumers survive idle release", async () => {
    let made=0, reads=0;
    const revoked=[];
    const cache=loadSource("services/media-url-cache.ts",{},{
        URL:{createObjectURL:()=>"blob:"+(++made),revokeObjectURL:url=>revoked.push(url)},
    });
    const read=async key=>{reads++;return new Blob([key])};
    const copies=await Promise.all(Array.from({length:100},()=>cache.readMediaUrl("video:shared",read,"")));
    assert.equal(reads,1);
    assert.equal(new Set(copies).size,1);
    const image=await cache.readMediaUrl("image:cover",read,"");
    const history=await cache.readMediaUrl("video:undo",read,"");
    const release=cache.retainMedia(()=>[{content:copies[0]},{history:[{content:history}]}]);
    const sweep=()=>cache.releaseIdleMedia([{data:{url:image}}]);
    sweep();sweep();
    assert.deepEqual(revoked,[]);
    release();
    sweep();sweep();
    assert.deepEqual(revoked,[copies[0],history]);
    assert.equal(await cache.readMediaUrl("image:cover",read,""),image);
    assert.notEqual(await cache.readMediaUrl("video:shared",read,""),copies[0]);
});

test("opening a video canvas does not eagerly load eight historical files per node", async () => {
    let reads=0;
    const {hydrateCanvasImages}=loadSource("lib/canvas/canvas-generation-helpers.ts",{
        ...stubs,"@/lib/canvas/canvas-node-factory":{},
        "@/services/file-storage":{resolveMediaUrl:async key=>{reads++;return "blob:"+key}},
    });
    const history=Array.from({length:8},(_,i)=>({storageKey:"video:old"+i}));
    const nodes=await hydrateCanvasImages(Array.from({length:100},(_,i)=>({type:"video",metadata:{storageKey:"video:"+i,history}})));
    assert.equal(reads,100);
    assert.equal(nodes[0].metadata.history.length,8);
});

function taskTestStore(archive) {
    let id=0;
    let raw = null;
    return loadSource("stores/use-generation-task-store.ts",{
        zustand:require("../../web/node_modules/zustand"),
        "zustand/middleware":require("../../web/node_modules/zustand/middleware"),
        nanoid:{nanoid:()=>String(++id)},
        "@/lib/localforage-storage":{
            localForageStorage:{getItem:()=>raw}, primaryLocalForageStorage:archive,
            updateLocalRecord: (_, merge, ack) => { raw = merge(raw); ack(); },
            archiveLocalRecord: async (_, compact) => {
                const result = compact(raw);
                if (!result) return;
                for (const [k,v] of result.pages) await archive.setItem(k,v);
                raw = result.value;
            },
        },
    });
}

test("a generation session keeps same-named project nodes isolated and does not cancel a committing video", async () => {
    const tasks = taskTestStore(new Map());
    const events = [];
    const session = loadSource("stores/canvas/generation-session.ts", {
        ...stubs,
        "@/stores/use-generation-task-store": tasks,
        "./canvas-video-delivery": { deliverVideoNodes: id => events.push(id) },
    });
    const start = projectId => {
        const owner = session.createGenerationSession(projectId, id => mk(id, "video"), () => {});
        const controller = owner.startGenerationRequest("v", "v");
        return { owner, controller, task: owner.taskIds.get(controller) };
    };
    const a = start("a");
    const b = start("b");
    await Promise.resolve();
    const registry = tasks.useGenerationTaskStore.getState();
    registry.checkpointVideo(b.task, { storageKey: "video:ready" });
    tasks.stopRegisteredGeneration(b.task);
    assert.ok(!b.controller.signal.aborted);
    a.owner.stopGenerationByRunningId("v");
    assert.ok(a.controller.signal.aborted);
    assert.deepEqual(events, ["a"]);
    a.owner.finishGenerationController(a.controller);
    registry.checkpointVideo(b.task);
    b.owner.finishGenerationController(b.controller);
    assert.deepEqual(tasks.useGenerationTaskStore.getState().tasks.map(t => [t.projectId, t.status]), [["b", "completed"], ["a", "canceled"]]);
    const c = start("c");
    await Promise.resolve();
    registry.setTaskStatus(c.task, "unconfirmed");
    c.owner.finishGenerationController(c.controller, "failed");
    assert.equal(tasks.useGenerationTaskStore.getState().tasks[0].status, "unconfirmed");
    tasks.stopRegisteredGeneration(c.task);
    assert.ok(!c.controller.signal.aborted);
});

test("archive pages preserve every task, keep active and unresolved work, and tolerate storage failure",async()=>{
    const pages=new Map();
    let unavailable=true;
    const tasks=taskTestStore({setItem:async(k,v)=>{if(unavailable) throw Error("disk");pages.set(k,v)},getItem:k=>pages.get(k)});
    const store=tasks.useGenerationTaskStore;
    const records=Array.from({length:5010},(_,i)=>({id:String(i),status:i%2?"completed":"canceled"}));
    records.push(...["running","queued","failed","unconfirmed"].map(status=>({id:status,status})));
    store.setState({tasks:records});
    await assert.rejects(tasks.archiveFinishedTasks(),/disk/);
    assert.equal(store.getState().tasks.length,5014);
    unavailable=false;
    await tasks.archiveFinishedTasks();
    const recent=store.getState().tasks;
    assert.ok(recent.length<=504);
    assert.deepEqual(recent.slice(-4),records.slice(-4));
    const all=[...recent];
    let key=store.getState().archiveHead;
    while(key){
        const {tasks:older,older:next}=await tasks.readTaskArchive(key);
        all.push(...older);key=next;
    }
    assert.equal(all.length,records.length);
    assert.equal(new Set(all.map(r=>r.id)).size,all.length);
});

function deliveryFixture(committed = true) {
    const tasks=taskTestStore(new Map());
    const store=tasks.useGenerationTaskStore;
    const project={id:"p",nodes:[{id:"v",position:{x:1,y:2},width:300,metadata:{storageKey:"video:new"}}]};
    const originalJob={origin:"http://localhost",outputNodeId:"21",promptId:"original"};
    const delivery=loadSource("stores/canvas/canvas-video-delivery.ts",{
        ...stubs, zustand:require("../../web/node_modules/zustand"),
        "@/stores/use-generation-task-store":tasks,
        "@/services/api/video":{storeGeneratedVideo:async({blob})=>({storageKey:"video:"+await blob.text()})},
        "@/lib/canvas/canvas-node-factory":{createCanvasNode:(type,position,metadata)=>({type,position,metadata,id:"copy"}), videoMetadata:v=>({...v,status:"success"})},
        "@/lib/canvas/video-node-result":{},
        "@/services/api/comfy-workflow":{recoverComfyVideo:async(c,id,job)=>{
            assert.equal(id,"workflow");
            assert.deepEqual(job,originalJob);
            return {download:async()=>new Blob(["original"])};
        }},
        "@/services/file-storage":{resolveMediaUrl:async key=>"blob:"+key},
        "./use-canvas-store":{confirmVideoCommit:async()=>committed,useCanvasStore:{getState:()=>({openProject:()=>project,updateProject:(_,patch)=>Object.assign(project,patch)})}},
    });
    return {store,delivery,project,originalJob,tasks};
}

test("deletion locks only active nodes, related projects and saving transfers",()=>{
    const {store,delivery}=deliveryFixture();
    const task=store.getState().beginTask({projectId:"p",originNodeId:"o",runningNodeId:"r"});
    store.getState().setTaskOutput(task,"v");
    for (const id of ["o","r","v"]) assert.ok(delivery.hasPendingCanvasWork("p",new Set([id])));
    assert.ok(delivery.hasPendingCanvasWork("p"));
    assert.ok(!delivery.hasPendingCanvasWork("q"));
    assert.ok(!delivery.hasPendingCanvasWork("p",new Set(["other"])));
    store.getState().setTaskStatus(task,"canceled");
    assert.ok(!delivery.hasPendingCanvasWork("p"));
    const d=delivery.createVideoDelivery("p","v",()=>{});
    d.onVideoOutput({playbackUrl:"video"});
    assert.ok(delivery.hasPendingCanvasWork("p",new Set(["v"])));
    d.cancel();
    assert.ok(!delivery.hasPendingCanvasWork("p"));
});

test("backfill and recover an older job to its own node without overwriting a replacement",async()=>{
    const {store,delivery,project,originalJob,tasks}=deliveryFixture();
    const prior={projectId:"p",id:"prior",resultNodeId:"v",backendId:"original",status:"failed",title:"prior"};
    store.setState({tasks:[prior]});
    tasks.preserveVideoJob("p",{id:"v",metadata:{comfyVideoJob:originalJob,videoRetry:{
        taskId:"prior",workflowId:"workflow",options:{model:"video"},prompt:"do not persist this",
    }}});
    const saved=store.getState().tasks[0];
    assert.equal(saved.videoRecovery.job.promptId,"original");
    assert.ok(!JSON.stringify(saved).includes("do not persist this"));
    await delivery.recoverSeparateVideo(saved,{});
    assert.deepEqual(project.nodes.map(n=>n.metadata.storageKey),["video:new","video:original"]);
    assert.equal(store.getState().tasks[0].resultNodeId,"copy");
    assert.equal(store.getState().tasks[0].status,"completed");
    await assert.rejects(delivery.recoverSeparateVideo({...prior,backendId:"other"},{}),/无法确认/);
});

test("a failed canvas write checkpoints the exact file and recovers once without submitting again", async () => {
    const first = deliveryFixture(false);
    first.store.setState({ tasks: [{ id: "prior", projectId: "p", resultNodeId: "v", status: "running" }] });
    const transfer = first.delivery.createVideoDelivery("p", "v", () => {}, "prior");
    const video = { storageKey: "video:downloaded", url: "blob:private", bytes: 3, mimeType: "video/mp4" };
    assert.equal(await transfer.succeed(video), false);
    const saved = JSON.parse(JSON.stringify(first.store.getState().tasks[0]));
    assert.equal(saved.status, "unconfirmed");
    assert.equal(saved.localVideo.storageKey, video.storageKey);
    assert.ok(!JSON.stringify(saved).includes("blob:private"));
    const fresh = deliveryFixture();
    fresh.store.setState({ tasks: [saved] });
    await fresh.delivery.recoverRecordedVideo(saved, {});
    await fresh.delivery.recoverRecordedVideo(saved, {});
    assert.deepEqual(fresh.project.nodes.map(n => n.metadata.storageKey), ["video:new", "video:downloaded"]);
    assert.equal(fresh.store.getState().tasks[0].status, "completed");
    assert.equal(fresh.store.getState().tasks[0].localVideo, undefined);
});

test("a completed video awaiting download is recoverable after reload and protected from bulk clear", () => {
    const { store, tasks, originalJob } = deliveryFixture();
    const make = outputReady => ({ id: String(outputReady), projectId: "p", status: "failed", mode: "video",
        backendId: "original", resultNodeId: "v", videoRecovery: { job: { ...originalJob, outputReady } } });
    const records = JSON.parse(JSON.stringify([make(true), make(false), make(undefined),
        { ...make(true), id: "interrupted", status: "canceled" }, { ...make(false), id: "stopped", status: "canceled" }]));
    store.setState({ tasks: records });
    assert.deepEqual(records.map(t => tasks.needsVideoRecovery(t)), [true, false, true, true, false]);
    store.getState().clearFinished("p");
    assert.deepEqual(store.getState().tasks.map(t => t.id), ["true", "undefined", "interrupted"]);
});

test("stopping a recovery frees the node and retries the same transfer only once", async () => {
    const { delivery, store } = deliveryFixture();
    const key = delivery.videoDeliveryKey("p", "v");
    store.setState({ tasks: [{ id: "job", status: "failed", projectId: "p", resultNodeId: "v" }] });
    const saved = [];
    const transfer = delivery.createVideoDelivery("p", "v", video => saved.push(video.storageKey), "job");
    let downloads = 0;
    transfer.onVideoOutput({
        download: async signal => {
            if (++downloads === 1) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
            return new Blob(["recovered"]);
        },
    });
    transfer.fail();
    const retry = delivery.useVideoDeliveries.getState()[key].retry;
    const pending = retry();
    await retry();
    assert.equal(downloads, 1);
    assert.ok(delivery.hasPendingCanvasWork("p"));
    delivery.useVideoDownloads.getState().job.abort();
    await pending;
    assert.ok(!delivery.hasPendingCanvasWork("p"));
    assert.deepEqual(delivery.useVideoDownloads.getState(), {});
    assert.deepEqual(saved, []);
    assert.equal(store.getState().tasks[0].status, "failed");
    await delivery.useVideoDeliveries.getState()[key].retry();
    assert.equal(store.getState().tasks[0].status, "completed");
    assert.equal(downloads, 2);
    assert.deepEqual(saved, ["video:recovered"]);
    assert.equal(delivery.useVideoDeliveries.getState()[key], undefined);
});
