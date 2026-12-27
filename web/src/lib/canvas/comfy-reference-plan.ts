import { getH3PromptEnhancedReferences, h3ReferenceKinds, isH3PromptEnhancedWorkflow } from "@/lib/canvas/comfy-h3-references";
import { mediaInputs } from "@/lib/canvas/comfy-workflow-mapping";
import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping } from "@/types/comfy-workflow";

type Kind = (typeof h3ReferenceKinds)[number];
type Counts = Record<Kind, number>;
export type WorkflowReferenceRoute = {
    kind: Kind;
    index: number;
    loaders: ComfyInputBinding[];
    bridgeIds: string[];
    targetIds: string[];
    ports?: string[];
    videoAudioIds: string[];
    soundtrackSources?: string[];
};

// Preview and submit use the same ordered slots. Only the private copy is pruned.
export function planWorkflowReferences(source: ComfyWorkflow, mapping: ComfyWorkflowMapping, counts: Counts) {
    const managed = isH3PromptEnhancedWorkflow(source) ? getH3PromptEnhancedReferences(source) : undefined;
    if (managed?.error) throw new Error(`MiniMax-H3 工作流的参考映射有误：${managed.error}。请在 ComfyUI 中检查参考连线后重新导出 API 工作流。`);
    const workflow: ComfyWorkflow = Object.fromEntries(Object.entries(managed?.workflow ?? source)
        .map(([id, node]) => [id, { ...node, inputs: { ...node.inputs } }]));
    const routes: WorkflowReferenceRoute[] = [];
    const unusedLoaders = new Set<string>();
    let capacity = 0;
    for (const kind of h3ReferenceKinds) {
        const slots = managed?.slots[kind] ?? mapping[`${kind}Slots`].map(loader => ({ loaders: [loader], inputs: [], bridges: [] }));
        const generic = managed ? [] : mediaInputs(source, kind);
        capacity += slots.length;
        if (counts[kind] > slots.length) {
            const label = kind === "image" ? "图片" : kind === "video" ? "视频" : "音频";
            throw new Error(`当前工作流最多支持 ${slots.length} 个${label}参考，实际收到 ${counts[kind]} 个`);
        }
        slots.slice(0, counts[kind]).forEach((slot, index) => {
            const audio = (name: string) => kind === "video" && /video_audio_\d+$/.test(name);
            routes.push({
                kind, index,
                ...(!managed && { ports: generic.find(s => s.loader.nodeId === slot.loaders[0].nodeId)?.targets.map(t => `#${t.nodeId}.${t.inputName}`) }),
                loaders: slot.loaders,
                bridgeIds: slot.bridges,
                targetIds: slot.inputs.filter(input => !audio(input.inputName)).map(input => input.nodeId),
                ...(managed && kind === "video" && {
                    soundtrackSources: [...new Set(slot.inputs.filter(input => audio(input.inputName)).map(input => {
                        const link = workflow[input.nodeId].inputs[input.inputName] as [string, number];
                        return "#" + link[0] + ":" + link[1];
                    }))],
                }),
                videoAudioIds: slot.inputs.filter(input => audio(input.inputName)).map(input => input.nodeId),
            });
        });
        for (const slot of slots.slice(counts[kind])) {
            for (const binding of slot.inputs) delete workflow[binding.nodeId].inputs[binding.inputName];
            for (const loader of slot.loaders) unusedLoaders.add(loader.nodeId);
            for (const bridgeId of slot.bridges) {
                if (kind === "video" && workflow[bridgeId].inputs["保存视频"] !== false) throw new Error(`未使用的合并节点 ${bridgeId} 启用了保存视频，无法安全裁剪。`);
                unusedLoaders.add(bridgeId);
            }
        }
    }
    if (capacity && !routes.length) throw new Error("当前工作流需要参考素材。请把要用的图片、视频或音频连到生成节点后再生成。");
    if (managed) {
        for (const [nodeId, node] of Object.entries(workflow)) {
            if (unusedLoaders.has(nodeId)) continue;
            for (const [inputName, value] of Object.entries(node.inputs)) {
                if (Array.isArray(value) && value.length === 2 && typeof value[1] === "number" && unusedLoaders.has(String(value[0]))) {
                    throw new Error(`未使用的参考素材还连接到节点 ${nodeId} 的 ${inputName}。请检查工作流连线，避免沿用旧素材。`);
                }
            }
        }
        for (const nodeId of unusedLoaders) delete workflow[nodeId];
    } else if (unusedLoaders.size) {
        removeSlotNodesWithDependents(workflow, unusedLoaders);
    }
    for (const nodeId of [mapping.outputNodeId, mapping.prompt?.nodeId, ...routes.flatMap(route => route.loaders.map(loader => loader.nodeId))]) {
        if (nodeId && !workflow[nodeId]) throw new Error(`裁剪未使用的参考后，节点 ${nodeId} 也会断开。请检查参考输入与输出连线。`);
    }
    return { workflow, routes };
}

function removeSlotNodesWithDependents(workflow: ComfyWorkflow, loaderIds: Set<string>) {
    const toRemove = new Set(loaderIds);
    let changed = true;
    while (changed) {
        changed = false;
        for (const [nodeId, node] of Object.entries(workflow)) {
            if (toRemove.has(nodeId)) continue;
            const linkInputs = Object.values(node.inputs || {}).filter((input): input is unknown[] => Array.isArray(input) && input.length === 2 && typeof input[1] === "number");
            if (!linkInputs.length) continue;
            const onlyFromRemoving = linkInputs.every((input) => toRemove.has(String(input[0])));
            if (onlyFromRemoving) {
                toRemove.add(nodeId);
                changed = true;
            }
        }
    }
    for (const nodeId of toRemove) removeNodeAndReferences(workflow, nodeId);
}

function removeNodeAndReferences(workflow: ComfyWorkflow, nodeId: string) {
    delete workflow[nodeId];
    for (const node of Object.values(workflow)) {
        for (const [name, value] of Object.entries(node.inputs || {})) {
            if (Array.isArray(value) && String(value[0]) === String(nodeId)) delete node.inputs[name];
        }
    }
}
