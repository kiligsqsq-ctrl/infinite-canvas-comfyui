// Standalone integration check. Only synthetic media and a non-persistent Electron partition.
const { app, BrowserWindow } = require("electron");
const { execFileSync } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const { build } = require("../../web/node_modules/esbuild");

async function run() {
    const clip = execFileSync("ffmpeg", [
        "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x736:rate=24",
        "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264", "-preset", "ultrafast",
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const root = path.resolve(__dirname, "../../web");
    const result = await build({
        absWorkingDir: root, write: false, bundle: true, alias: { "@": path.join(root, "src") },
        stdin: { resolveDir: root, contents: `
            import "@/lib/localforage-storage";
            import localforage from "localforage";
            import { commitProjectDirectory, readProjectDirectory } from "@/services/canvas-project-storage";
            import { scanCanvasRecycle } from "@/services/canvas-recycle";
            import { extractVideoFrame, extractVideoAudio } from "@/services/video-frame";
            import { saveComfyWorkflowPreset } from "@/services/comfy-workflow-storage";
            import { storeGeneratedVideo } from "@/services/api/video";
            import { runComfyWorkflow } from "@/services/api/comfy-workflow";
            window.check = async () => {
                const verify = (ok, msg) => { if (!ok) throw Error(msg); };
                const name = "test";
                const a = { id: "a", nodes: [{ storageKey: "image:used" }] }, b = { id: "b", nodes: [] };
                const legacy = JSON.stringify({state:{projects:[a,b]}});
                await localforage.setItem(name, legacy);
                const dir = await commitProjectDirectory(name, legacy, [a,b], [a,b]);
                const next = await commitProjectDirectory(name, dir, [a,b], [a,{...b, title:"changed"}]);
                const loaded = JSON.parse(await readProjectDirectory(name, next));
                verify(loaded.state.projects[1].title === "changed", "project update");
                const stale = await commitProjectDirectory(name, dir, [a,b], []).then(() => false, () => true);
                verify(stale && await localforage.getItem(name) === next, "stale write");
                const store = storeName => localforage.createInstance({name:"infinite-canvas", storeName});
                await store("canvas_history").setItem("b", [{storageKey: "video:old"}]);
                const images = store("image_files"), media = store("media_files");
                await images.setItem("image:used", new Blob(["used"]));
                await media.setItem("video:old", new Blob(["old"]));
                await media.setItem("audio:dead", new Blob(["unused"]));
                const preview = await scanCanvasRecycle("preview");
                verify(preview.candidates.join() === "audio:dead", "recycle preview");
                await scanCanvasRecycle("move", new Set(preview.candidates));
                verify((await scanCanvasRecycle("preview")).recycled === 1, "recycle");
                await scanCanvasRecycle("restore");
                verify(await (await media.getItem("audio:dead")).text() === "unused", "restore");
                const preset = await saveComfyWorkflowPreset({
                    name: "Smoke test", capability: "video",
                    workflow: { 1: { class_type: "Text", inputs: { text: "" } }, 21: { class_type: "SaveVideo", inputs: { video: ["1", 0] } } },
                    mapping: { prompt: { nodeId: "1", inputName: "text" }, outputNodeId: "21", imageSlots: [], videoSlots: [], audioSlots: [] },
                });
                let frame;
                const start = performance.now();
                const video = await runComfyWorkflow({workflowId:preset.id, config:{baseUrl:location.origin,apiKey:""},capability:"video",prompt:"test",
                    onVideoOutput: ({playbackUrl}) => { frame = extractVideoFrame(playbackUrl, "start").then(() => performance.now()-start); }});
                const ms = await frame;
                const count = await media.length();
                const invalid = new Blob([new Uint8Array(4096)], {type:"video/mp4"});
                const rejected = await storeGeneratedVideo({blob:invalid}).then(()=>false, ()=>true);
                verify(rejected && await media.length() === count, "invalid video persisted");
                const truncated = video.slice(0, Math.floor(video.size * 0.65), "video/mp4");
                const blocked = await storeGeneratedVideo({blob:truncated}).then(()=>false, ()=>true);
                verify(blocked && await media.length() === count, "truncated H264 persisted");
                const saved = await storeGeneratedVideo({blob:video.slice(0,video.size,"application/octet-stream")});
                verify(saved.width && saved.height && saved.durationMs && saved.mimeType === "video/mp4", "decoded H264");
                const url = saved.url;
                const end = await extractVideoFrame(url, "end");
                const mid = await extractVideoFrame(url, 1);
                const audio = await extractVideoAudio(url, 2000);
                verify(mid.image.size && end.image.size && audio.size > 100000, "media extraction");
                return { storage:"OK", recycle:"OK", h264FirstFrameMs:Math.round(ms), frameAt:mid.timestamp, end:end.timestamp, wavBytes:audio.size };
            };
        ` },
    });
    const server = http.createServer((req, res) => {
        if (req.url === "/") return res.end("<script src='/check.js'></script>");
        if (req.url === "/check.js") return res.writeHead(200, {"Content-Type":"text/javascript"}).end(result.outputFiles[0].contents);
        if (req.url.startsWith("/view?")) return res.writeHead(200, {"Content-Type":"video/mp4","Content-Length":clip.length}).end(clip);
        if (req.url === "/prompt") return res.end(JSON.stringify({prompt_id:"test"}));
        if (req.url === "/history/test") return res.end(JSON.stringify({test:{outputs:{21:{videos:[{filename:"test.mp4"}]}}}}));
        res.end("{}");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const win = new BrowserWindow({show:false, webPreferences:{partition:"canvas-smoke",sandbox:true}});
    await win.loadURL("http://127.0.0.1:" + server.address().port);
    console.log(await win.webContents.executeJavaScript("window.check()"));
    server.close();
}
setTimeout(() => app.exit(1), 45000);
app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
