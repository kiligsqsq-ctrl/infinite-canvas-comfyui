import type { ComfyWorkflow } from "@/types/comfy-workflow";

export type WorkflowUpscale = {
    scaleBy?: number;
    targetMegapixels?: number;
    targetWidth?: number;
    targetHeight?: number;
};

// Detect the second-pass upscale node so the video panel can preview the final output resolution.
export function analyzeWorkflowUpscale(workflow: ComfyWorkflow): WorkflowUpscale | null {
    for (const node of Object.values(workflow)) {
        const label = `${node.class_type || ""} ${node._meta?.title || ""}`;
        if (!/upscal|放大|super[\s-]*resolution|resize/i.test(label)) continue;
        const inputs = node.inputs || {};
        const scaleBy = Number(inputs.scale_by);
        if (Number.isFinite(scaleBy) && scaleBy > 0) return { scaleBy };
        const targetMegapixels = Number(inputs.target_megapixels);
        if (Number.isFinite(targetMegapixels) && targetMegapixels > 0) return { targetMegapixels };
        const targetWidth = Number(inputs.target_width);
        const targetHeight = Number(inputs.target_height);
        if (Number.isFinite(targetWidth) && Number.isFinite(targetHeight) && targetWidth > 0 && targetHeight > 0) return { targetWidth, targetHeight };
    }
    return null;
}
