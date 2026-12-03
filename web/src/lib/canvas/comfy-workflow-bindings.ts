import type { ComfyInputBinding, ComfyWorkflow } from "@/types/comfy-workflow";

export function findH3ImageSizeBindings(workflow: ComfyWorkflow) {
    const entry = Object.entries(workflow).find(([, node]) =>
        /^MiniMaxH3ImageConditioning/i.test(node.class_type || "") && typeof node.inputs.width === "number" && typeof node.inputs.height === "number",
    );
    return entry ? { width: { nodeId: entry[0], inputName: "width" }, height: { nodeId: entry[0], inputName: "height" } } : undefined;
}

export function isComfyFrameCountInput(inputName: string) {
    return /^(?:length|num_frames|frame_count|frames|video_length)$/i.test(inputName);
}

export function findComfyFrameCountBinding(workflow: ComfyWorkflow): ComfyInputBinding | undefined {
    for (const [nodeId, node] of Object.entries(workflow)) {
        const inputName = Object.keys(node.inputs).find((name) => isComfyFrameCountInput(name) && name.toLowerCase() !== "length" && typeof node.inputs[name] === "number");
        if (inputName) return { nodeId, inputName };
    }
}

export function findComfyFrameRateBinding(workflow: ComfyWorkflow): ComfyInputBinding | undefined {
    for (const [nodeId, node] of Object.entries(workflow)) {
        const inputName = Object.keys(node.inputs).find((name) => /^(fps|frame_rate)$/i.test(name) && typeof node.inputs[name] === "number");
        if (inputName) return { nodeId, inputName };
    }
}
