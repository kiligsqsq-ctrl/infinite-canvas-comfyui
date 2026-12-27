const fs = require("node:fs");
const path = require("node:path");
const ts = require("../../web/node_modules/typescript");

function compile(source) {
    return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
}

function loadSource(file, stubs = {}, globals = {}) {
    const source = fs.readFileSync(path.join(__dirname, "../../web/src", file), "utf8");
    const module = { exports: {} };
    Function("require", "module", "exports", ...Object.keys(globals), compile(source))((id) => (Object.hasOwn(stubs, id) ? stubs[id] : require(id)), module, module.exports, ...Object.values(globals));
    return module.exports;
}

const canvasTypes = loadSource("types/canvas.ts");
const stubs = {
    "@/types/canvas": canvasTypes,
    "@/i18n": { default: { t: (key) => key } },
    "@/lib/image-reference-prompt": { imageReferenceLabel: (i) => "图片" + (i + 1) },
    "@/lib/seedance-video": { seedanceReferenceLabel: (kind, i) => kind + (i + 1), SEEDANCE_REFERENCE_LIMITS: { images: 9, videos: 3, audios: 3 } },
    "@/lib/canvas/node-registry": { getNodeDefinition: () => undefined },
    "@/lib/canvas/comfy-h3-references": loadSource("lib/canvas/comfy-h3-references.ts"),
    "@/lib/canvas/image-node-version": loadSource("lib/canvas/image-node-version.ts"),
    "@/lib/image-utils": {},
    "@/services/image-storage": {},
    "@/services/comfy-workflow-storage": {},
    "@/stores/use-config-store": { resolveModelRequestConfig: (c) => c, resolveModelWorkflowId: (c) => c.workflowId },
};
const resource = loadSource("lib/canvas/canvas-resource-references.ts", stubs);
const { buildNodeGenerationContext } = loadSource("lib/canvas/canvas-node-generation.ts", { ...stubs, "@/lib/canvas/canvas-resource-references": resource });
const mk = (id, type, y = 0) => ({ id, title: id, type, position: { x: 0, y }, metadata: { content: id, generationMode: "video" } });
const edge = (fromNodeId, toNodeId) => ({ fromNodeId, toNodeId });
const mappingStubs = {
    "@/lib/canvas/comfy-h3-control-ports": loadSource("lib/canvas/comfy-h3-control-ports.ts"),
    "@/services/file-storage": { probeVideoDuration: async () => undefined },
    ...stubs,
    "./comfy-queue": loadSource("services/api/comfy-queue.ts"),
    "@/lib/canvas/comfy-workflow-bindings": loadSource("lib/canvas/comfy-workflow-bindings.ts"),
    "@/lib/canvas/video-preset-size": loadSource("lib/canvas/video-preset-size.ts"),
    "@/lib/desktop-runtime": { isLocalMediaTarget: () => false },
    "./auth-headers": { bearerAuthHeaders: () => ({}) },
};
const mapper = loadSource("lib/canvas/comfy-workflow-mapping.ts", mappingStubs);
mappingStubs["@/lib/canvas/comfy-workflow-mapping"] = mapper;
const plan = loadSource("lib/canvas/comfy-reference-plan.ts", mappingStubs);
mappingStubs["@/lib/canvas/comfy-reference-plan"] = plan;
mappingStubs["@/lib/canvas/comfy-workflow-upscale"] = loadSource("lib/canvas/comfy-workflow-upscale.ts");
mappingStubs["@/lib/canvas/comfy-submission-review"] = loadSource("lib/canvas/comfy-submission-review.ts", mappingStubs);
mappingStubs["@/lib/canvas/comfy-execution-plan"] = loadSource("lib/canvas/comfy-execution-plan.ts", mappingStubs);
const api = loadSource("services/api/comfy-workflow.ts", { ...mappingStubs, axios: {} });
module.exports = { loadSource, stubs, canvasTypes, resource, buildNodeGenerationContext, mk, edge, mappingStubs, mapper, plan, api };
