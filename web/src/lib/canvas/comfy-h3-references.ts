import type { ComfyInputBinding, ComfyWorkflow, ComfyWorkflowMapping } from "@/types/comfy-workflow";

export const h3ReferenceKinds = ["image", "video", "audio"] as const;
type ReferenceKind = (typeof h3ReferenceKinds)[number];
type ReferenceSlot = {
    loaders: ComfyInputBinding[];
    inputs: ComfyInputBinding[];
    bridges: string[];
};

const conditioningPattern = /^MiniMaxH3(?:Audio|Video|Image)?Conditioning/i;
const enhancerPattern = /^MiniMaxH3PromptEnhancer/i;
const referencePorts: Record<ReferenceKind, RegExp> = {
    image: /^(?:ref_images\.ref_image|reference_images\.reference_image|images\.image)_(\d+)$/,
    video: /^(?:ref_videos\.ref_video|reference_videos\.reference_video)_(\d+)$/,
    audio: /^(?:ref_audios\.ref_audio|reference_audios\.reference_audio)_(\d+)$/,
};
const videoAudioPort = /^(?:ref_video_audios\.ref_video_audio|reference_video_audios\.reference_video_audio)_(\d+)$/;

function linkedNode(value: unknown, output: number) {
    return Array.isArray(value) && value.length === 2 && value[1] === output ? String(value[0]) : "";
}

function normalizeH3AudioLinks(source: ComfyWorkflow) {
    const workflow = { ...source };
    for (const [nodeId, node] of Object.entries(source)) {
        if (!conditioningPattern.test(node.class_type || "")) continue;
        const inputs = { ...node.inputs };
        const videoLinks = new Map(Object.entries(inputs).flatMap(([name, input]) => {
            const match = name.match(referencePorts.video);
            return match && Array.isArray(input) && input.length === 2 && input[1] === 0 ? [[match[1], String(input[0])] as const] : [];
        }));
        let corrected = false;
        for (const [name, input] of Object.entries(inputs)) {
            const match = name.match(videoAudioPort);
            if (!match || !Array.isArray(input) || input.length !== 2 || input[1] !== 0) continue;
            const audioLoader = source[String(input[0])];
            if (!/^LoadAudio$/i.test(audioLoader?.class_type || "") || typeof audioLoader?.inputs.audio !== "string") continue;
            const videoLoaderId = videoLinks.get(match[1]);
            if (!videoLoaderId) continue;
            // Recover only a reciprocal swap: the standalone port uses the matching video's audio output.
            const swapped = Object.entries(inputs).filter(([key, value]) =>
                referencePorts.audio.test(key) && Array.isArray(value) && value.length === 2 && String(value[0]) === videoLoaderId && value[1] === 2,
            );
            if (swapped.length !== 1) continue;
            const [[audioPort, videoAudio]] = swapped;
            inputs[name] = videoAudio;
            inputs[audioPort] = input;
            corrected = true;
        }
        if (corrected) workflow[nodeId] = { ...node, inputs };
    }
    return workflow;
}

export function isH3PromptEnhancedWorkflow(workflow: ComfyWorkflow) {
    const nodes = Object.values(workflow);
    return nodes.some((node) => conditioningPattern.test(node.class_type || "")) &&
        nodes.some((node) => enhancerPattern.test(node.class_type || "") ||
            (conditioningPattern.test(node.class_type || "") && Object.keys(node.inputs).some((name) => h3ReferenceKinds.some(kind => referencePorts[kind].test(name)))));
}

export function getH3PromptEnhancedReferences(source: ComfyWorkflow) {
    const workflow = normalizeH3AudioLinks(source);
    const slots: Record<ReferenceKind, ReferenceSlot[]> = { image: [], video: [], audio: [] };
    let error: string | undefined;
    for (const kind of h3ReferenceKinds) {
        const byIndex = new Map<number, ReferenceSlot>();
        const indexByLoader = new Map<string, number>();
        const consumers = new Map<string, number[]>();
        const samplingVideos = new Map<number, Set<string>>();
        const mergedVideos: Array<{ index: number; loaderId: string; nodeId: string }> = [];
        const loaderType = new RegExp(`^(?:vhs[_-]?)?load${kind}(?:$|[_ (])`, "i");
        for (const [nodeId, node] of Object.entries(workflow)) {
            if (!conditioningPattern.test(node.class_type || "") && !enhancerPattern.test(node.class_type || "")) continue;
            const indexes: number[] = [];
            // T8 enhancers consume pictures and videos. An entirely missing video bank
            // must not evade the per-index comparison. Standalone audio is optional.
            if (kind === "image" || (kind === "video" && /PromptEnhancerT8/i.test(node.class_type || "")) ||
                conditioningPattern.test(node.class_type || "") || Object.keys(node.inputs).some((key) => referencePorts[kind].test(key))) consumers.set(nodeId, indexes);
            for (const [inputName, input] of Object.entries(node.inputs)) {
                const match = inputName.match(referencePorts[kind]);
                if (!match) continue;
                const index = Number(match[1]);
                const originId = linkedNode(input, 0);
                const origin = workflow[originId];
                const bridge = kind === "video" && enhancerPattern.test(node.class_type || "") && origin?.class_type === "GH_AudioVideoMerger" ? origin : undefined;
                const preprocessing = new Set<string>();
                let loaderId = bridge ? linkedNode(bridge.inputs["图像"], 0) : originId;
                // Image edits may preprocess each reference. Follow only known single-image transforms.
                while (kind === "image" && /^(ResizeImageMaskNode|ImageScale|ImageScaleBy|ImageResize\w*)$/i.test(workflow[loaderId]?.class_type || "")) {
                    if (preprocessing.has(loaderId)) {
                        error ||= `参考图片的预处理节点 ${loaderId} 存在循环连线`;
                        break;
                    }
                    preprocessing.add(loaderId);
                    const inputs = workflow[loaderId].inputs;
                    loaderId = linkedNode(inputs.image ?? inputs.input, 0);
                }
                if (bridge && (!loaderId || linkedNode(bridge.inputs["音频"], 2) !== loaderId)) {
                    error ||= `节点 ${originId} 合并的画面与音轨必须来自同一个视频加载节点`;
                    continue;
                }
                const loader = workflow[loaderId];
                if (!loader || !loaderType.test(loader.class_type || "") || typeof loader.inputs[kind] !== "string") {
                    error ||= `节点 ${nodeId} 的参考输入 ${inputName} 没有直连可识别的${kind === "image" ? "图片" : kind === "video" ? "视频" : "音频"}加载节点`;
                    continue;
                }
                if (indexByLoader.has(loaderId) && indexByLoader.get(loaderId) !== index) {
                    error ||= `素材加载节点 ${loaderId} 被多个参考编号共用，无法准确区分素材`;
                }
                indexByLoader.set(loaderId, index);
                indexes.push(index);
                const slot = byIndex.get(index) || { loaders: [], inputs: [], bridges: [] };
                if (!slot.loaders.some((binding) => binding.nodeId === loaderId)) slot.loaders.push({ nodeId: loaderId, inputName: kind });
                for (const id of preprocessing) if (!slot.bridges.includes(id)) slot.bridges.push(id);
                if (bridge) {
                    if (!slot.bridges.includes(originId)) slot.bridges.push(originId);
                    mergedVideos.push({ index, loaderId, nodeId });
                } else if (kind === "video" && conditioningPattern.test(node.class_type || "")) {
                    const loaders = samplingVideos.get(index) ?? new Set<string>();
                    loaders.add(loaderId);
                    samplingVideos.set(index, loaders);
                }
                slot.inputs.push({ nodeId, inputName });
                byIndex.set(index, slot);
            }
        }
        const ordered = [...byIndex.keys()].sort((a, b) => a - b);
        if (ordered.some((index, position) => index !== position)) error ||= "工作流的参考槽位编号不连续，无法与画布素材一一对应";
        for (const [nodeId, indexes] of consumers) {
            if (ordered.some((index) => !indexes.includes(index))) error ||= `节点 ${nodeId} 的${kind === "image" ? "图片" : kind === "video" ? "视频" : "独立音频"}参考槽位与其他采样节点不一致`;
        }
        if (kind === "video") {
            for (const { index, loaderId, nodeId } of mergedVideos) {
                const sources = samplingVideos.get(index);
                if (sources?.size !== 1 || !sources.has(loaderId)) error ||= `节点 ${nodeId} 的合并参考视频 ${index + 1} 与双采同编号的视频不是同一来源`;
            }
            const audioConsumers = new Map<string, Set<number>>();
            for (const [nodeId, node] of Object.entries(workflow)) {
                if (!conditioningPattern.test(node.class_type || "")) continue;
                const indexes = new Set<number>();
                audioConsumers.set(nodeId, indexes);
                for (const [inputName, input] of Object.entries(node.inputs)) {
                    const match = inputName.match(videoAudioPort);
                    if (!match) continue;
                    const slot = byIndex.get(Number(match[1]));
                    const loaderId = Array.isArray(input) && input.length === 2 && input[1] === 2 ? String(input[0]) : "";
                    const videoBinding = slot?.inputs.find((binding) => binding.nodeId === nodeId && referencePorts.video.test(binding.inputName));
                    const video = videoBinding ? node.inputs[videoBinding.inputName] : undefined;
                    if (!slot || !loaderId || !Array.isArray(video) || String(video[0]) !== loaderId) {
                        error ||= `节点 ${nodeId} 的视频音轨 ${inputName} 与同编号的视频参考来源不一致`;
                        continue;
                    }
                    slot.inputs.push({ nodeId, inputName });
                    indexes.add(Number(match[1]));
                }
            }
            const expectedAudio = new Set([...audioConsumers.values()].flatMap((indexes) => [...indexes]));
            for (const [nodeId, indexes] of audioConsumers) {
                if ([...expectedAudio].some((index) => !indexes.has(index))) error ||= `节点 ${nodeId} 的视频自带音轨槽位与其他采样节点不一致`;
            }
        }
        slots[kind] = ordered.map((index) => byIndex.get(index)!);
    }
    return { slots, error, workflow };
}

export function getH3PromptEnhancedSlotMapping(workflow: ComfyWorkflow): Pick<ComfyWorkflowMapping, "imageSlots" | "videoSlots" | "audioSlots"> | undefined {
    if (!isH3PromptEnhancedWorkflow(workflow)) return undefined;
    const { slots } = getH3PromptEnhancedReferences(workflow);
    return {
        imageSlots: slots.image.map(({ loaders }) => loaders[0]),
        videoSlots: slots.video.map(({ loaders }) => loaders[0]),
        audioSlots: slots.audio.map(({ loaders }) => loaders[0]),
    };
}
