export type ComfyWorkflowNode = {
    class_type?: string;
    inputs: Record<string, unknown>;
    _meta?: { title?: string };
};

export type ComfyWorkflow = Record<string, ComfyWorkflowNode>;

export type ComfyInputBinding = {
    nodeId: string;
    inputName: string;
};

export type ComfyWorkflowMapping = {
    /** Explicit review is valid only for the same branch, wiring and slot order. */
    reviewKey?: string;
    maxTotalReferences?: number;
    prompt?: ComfyInputBinding;
    duration?: ComfyInputBinding;
    fixedDuration?: boolean;
    fixedRatio?: boolean;
    fixedResolution?: boolean;
    ratio?: ComfyInputBinding;
    resolution?: ComfyInputBinding;
    seed?: ComfyInputBinding;
    /** Direct width/height inputs (EmptyLatentImage, EmptyHunyuanLatentVideo, ImageToVideo, ...). */
    width?: ComfyInputBinding;
    height?: ComfyInputBinding;
    /** Frame-rate input used to convert seconds into frame counts (length/num_frames inputs). */
    fps?: ComfyInputBinding;
    imageSlots: ComfyInputBinding[];
    videoSlots: ComfyInputBinding[];
    audioSlots: ComfyInputBinding[];
    outputNodeId: string;
};

export type ComfyWorkflowPreset = {
    id: string;
    name: string;
    capability: "image" | "video" | "audio";
    workflow: ComfyWorkflow;
    mapping: ComfyWorkflowMapping;
    sourceFileName?: string;
    updatedAt: string;
};
