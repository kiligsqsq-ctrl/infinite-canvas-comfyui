import type { ComfyWorkflow } from "@/types/comfy-workflow";

export type WorkflowUpscale = {
    scaleBy?: number;
    targetMegapixels?: number;
    targetWidth?: number;
    targetHeight?: number;
};

function isWorkflowLink(value: unknown): value is [string | number, number] {
    return Array.isArray(value) && value.length === 2 && typeof value[1] === "number";
}

// Follow a link to its upstream node and read a numeric scalar (e.g. scale_by ← PrimitiveFloat.value).
function resolveNumericInput(workflow: ComfyWorkflow, value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
    if (!isWorkflowLink(value)) return undefined;
    const upstream = workflow[String(value[0])];
    if (!upstream) return undefined;
    for (const input of Object.values(upstream.inputs || {})) {
        if (isWorkflowLink(input)) continue;
        if (typeof input === "number" && Number.isFinite(input)) return input;
        if (typeof input === "string" && input.trim() && Number.isFinite(Number(input))) return Number(input);
    }
    return undefined;
}

// Detect the second-pass upscale node so the video panel can preview the final output resolution.
export function analyzeWorkflowUpscale(workflow: ComfyWorkflow): WorkflowUpscale | null {
    for (const node of Object.values(workflow)) {
        const label = `${node.class_type || ""} ${node._meta?.title || ""}`;
        if (!/upscal|放大|super[\s-]*resolution|resize/i.test(label)) continue;
        const inputs = node.inputs || {};
        const scaleBy = resolveNumericInput(workflow, inputs.scale_by);
        if (scaleBy && scaleBy > 0) return { scaleBy };
        const targetMegapixels = resolveNumericInput(workflow, inputs.target_megapixels);
        if (targetMegapixels && targetMegapixels > 0) return { targetMegapixels };
        const targetWidth = resolveNumericInput(workflow, inputs.target_width);
        const targetHeight = resolveNumericInput(workflow, inputs.target_height);
        if (targetWidth && targetHeight) return { targetWidth, targetHeight };
    }
    return null;
}
