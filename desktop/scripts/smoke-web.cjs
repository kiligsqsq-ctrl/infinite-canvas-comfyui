// Headless smoke test for the built web app: serve web/dist over HTTP, load it in Electron,
// and fail if the page crashes before rendering (e.g. a blank window due to a broken bundle).
const { app, BrowserWindow } = require("electron");
const http = require("http");
const fs = require("fs");
const path = require("path");

const WEB_ROOT = path.resolve(__dirname, "..", "..", "web", "dist");
const STARTUP_TIMEOUT_MS = 45_000;
const RENDER_WAIT_MS = 7_000;

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".json": "application/json",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
};

const checkWindows = process.argv.includes("--windows");
const checkCanvas = checkWindows || process.argv.includes("--canvas");
const errors = [];
let finished = false;

function fail(message) {
    if (finished) return;
    finished = true;
    console.error(`[smoke] FAIL: ${message}`);
    if (errors.length) console.error(`[smoke] captured errors:\n${errors.join("\n")}`);
    app.exit(1);
}

function pass() {
    if (finished) return;
    finished = true;
    console.log("[smoke] OK: the built web app rendered successfully");
    app.exit(0);
}

function startStaticServer() {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            let pathname = "/";
            try {
                pathname = decodeURIComponent((req.url || "/").split("?")[0]);
            } catch {
                res.writeHead(400);
                res.end("bad request");
                return;
            }
            if (pathname === "/" || (checkCanvas && pathname === "/canvas")) pathname = "/index.html";
            const filePath = path.resolve(WEB_ROOT, `.${pathname}`);
            if (!filePath.startsWith(WEB_ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                res.writeHead(404);
                res.end("not found");
                return;
            }
            res.writeHead(200, { "Content-Type": MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
            fs.createReadStream(filePath).pipe(res);
        });
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => resolve(server));
    });
}

function consoleText(event, level, message) {
    if (event && typeof event === "object" && typeof event.message === "string") return String(event.message);
    return String(message ?? "");
}

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");

async function verifyWindows(first, port) {
    // A non-persistent partition shared only by these two hidden smoke-test windows.
    const options = { sandbox: true, contextIsolation: true, partition: "web-smoke", backgroundThrottling: false };
    const second = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: options });
    second.webContents.on("render-process-gone", (_event, d) => fail("second window: " + d.reason));
    second.webContents.on("console-message", e => {
        if (/Uncaught|Unhandled/.test(e.message)) errors.push(e.message);
    });
    const check = (win, js) => win.webContents.executeJavaScript(js);
    const until = async (win, js, step) => {
        for (let i = 0; i < 80; i++) {
            const value = await check(win, js);
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error("Multiple windows: " + step);
    };
    const ids = "Array.from(new Set(Array.from(document.querySelectorAll('[data-node-id]'), n => n.dataset.nodeId)))";
    const saved = "Array.from(document.querySelectorAll('span')).some(e => /^(已保存|Saved)$/i.test(e.textContent.trim()))";
    const add = "document.querySelector('button[aria-label] svg.lucide-video').closest('button').click()";
    const list = "http://127.0.0.1:" + port + "/canvas";
    const firstId = await check(first, ids + "[0]");
    await until(first, saved, "initial save");
    await second.loadURL(list);
    await until(second, "!!document.querySelector('article h2')", "initial list");
    await check(second, "document.querySelector('article').click()");
    await until(second, ids + ".includes(" + JSON.stringify(firstId) + ")", "shared initial node");
    await check(first, add);
    await until(first, ids + ".length === 2 && " + saved, "first edit saved");
    const winner = await check(first, ids + ".find(x => x !== " + JSON.stringify(firstId) + ")");
    await check(second, add);
    const conflict = "Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('另存冲突副本'))";
    await until(second, "!!" + conflict, "stale edit rejected");
    const draft = await check(second, ids + ".find(x => x !== " + JSON.stringify(firstId) + ")");
    if (!winner || !draft || winner === draft) throw Error("Expected distinct edits");
    await check(second, conflict + ".click()");
    await until(second, "!!document.querySelector('.ant-modal .ant-btn-primary')", "confirm fork");
    await check(second, "document.querySelector('.ant-modal .ant-btn-primary').click()");
    await until(second, "document.querySelectorAll('article').length === 2", "both versions present");
    await check(first, "history.back()");
    await until(first, "document.querySelectorAll('article').length === 2", "library refresh");
    await check(first, "Array.from(document.querySelectorAll('article')).find(a=>!a.textContent.includes('冲突副本')).click()");
    await check(second, "Array.from(document.querySelectorAll('article')).find(a=>a.textContent.includes('冲突副本')).click()");
    for (const [win, expected, other] of [[first, winner, draft], [second, draft, winner]]) {
        const present = await until(win, ids + ".length === 2 && " + ids, "open saved versions");
        if (!present.includes(expected) || present.includes(other)) throw Error("Crossed project versions");
    }
    // Both windows now have the same baseline but own different projects. Each
    // consecutive write must preserve the project modified by the other window.
    for (const count of [3, 4]) {
        for (const win of [first, second]) {
            await check(win, add);
            await until(win, ids + ".length === " + count + " && " + saved, "alternate saves");
        }
    }
    await second.loadURL(list);
    await until(second, "document.querySelectorAll('article').length === 2", "fresh directory");
    for (const expected of [winner, draft]) {
        const condition = (expected === winner ? "!" : "") + "a.textContent.includes('冲突副本')";
        await check(second, "Array.from(document.querySelectorAll('article')).find(a=>" + condition + ").click()");
        await until(second, ids + ".length === 4 && " + ids + ".includes(" + JSON.stringify(expected) + ")", "verify disk after merge");
        await check(second, "history.back()");
        await until(second, "document.querySelectorAll('article').length === 2", "reopen library");
    }
    console.log("[smoke] OK: conflict copy, refreshed list, alternating saves and both projects reopened");
    second.destroy();
}

const timer = setTimeout(() => fail("startup timed out"), STARTUP_TIMEOUT_MS);

(async () => {
    if (!fs.existsSync(path.join(WEB_ROOT, "index.html"))) {
        fail(`web build not found at ${WEB_ROOT}; run "npm run build:web" first`);
        return;
    }
    const server = await startStaticServer();
    const { port } = server.address();
    await app.whenReady();
    const win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { sandbox: true, contextIsolation: true, partition: "web-smoke", backgroundThrottling: !checkWindows } });
    win.webContents.on("console-message", (event) => {
        const text = typeof event === "object" && event && typeof event.message === "string" ? event.message : "";
        if (text.includes("Uncaught") || text.includes("Unhandled")) errors.push(text);
    });
    win.webContents.on("did-fail-load", (_event, code, description) => fail(`did-fail-load ${code}: ${description}`));
    win.webContents.on("render-process-gone", (_event, details) => fail(`render process gone: ${details.reason}`));
    win.webContents.on("did-finish-load", async () => {
        try {
            await new Promise((resolve) => setTimeout(resolve, RENDER_WAIT_MS));
            const result = await win.webContents.executeJavaScript(
                `(() => { const root = document.getElementById('root'); return { length: root ? root.innerHTML.length : 0, text: (document.body.innerText || '').slice(0, 80) }; })()`,
            );
            if (result.length === 0) fail(`#root is empty; body text: ${JSON.stringify(result.text)}`);
            if (checkCanvas) {
                await win.webContents.executeJavaScript(`(async () => {
                    async function waitFor(check, step) {
                        for (let i = 0; i < 100; i++) {
                            const value = check();
                            if (value) return value;
                            await new Promise(resolve => setTimeout(resolve, 50));
                        }
                        throw Error("Canvas: " + step);
                    }
                    const click = async selector => {
                        const button = await waitFor(() => document.querySelector(selector)?.closest("button:not(:disabled)"), selector);
                        button.click();
                    };
                    const node = () => document.querySelector("[data-node-id]");
                    await click("main header button.ant-btn-primary");
                    await click("button[aria-label] svg.lucide-video");
                    const id = (await waitFor(node, "add video")).dataset.nodeId;
                    await click("button:not(:disabled) svg.lucide-undo-2");
                    await waitFor(() => !node(), "undo");
                    await click("button:not(:disabled) svg.lucide-redo-2");
                    await waitFor(() => node()?.dataset.nodeId === id, "redo in place");
                })()`);
                console.log("[smoke] OK: create canvas, add video, undo and redo");
                if (checkWindows) await verifyWindows(win, port);
            }
            if (errors.length) fail("uncaught errors detected while rendering");
            clearTimeout(timer);
            pass();
        } catch (error) {
            fail(`render check failed: ${error && error.message ? error.message : String(error)}`);
        }
    });
    win.loadURL(`http://127.0.0.1:${port}/${checkCanvas ? "canvas" : ""}`).catch((error) => fail(`loadURL failed: ${error && error.message ? error.message : String(error)}`));
    server.on("close", () => undefined);
    app.on("before-quit", () => server.close());
})();
