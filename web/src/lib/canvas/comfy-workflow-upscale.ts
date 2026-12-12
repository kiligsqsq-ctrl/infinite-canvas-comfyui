import type { ComfyWorkflow } from "@/types/comfy-workflow";

export type WorkflowUpscale = {
    scaleBy?: number;
    targetMegapixels?: number;
    targetWidth?: number;
    targetHeight?: number;
    relayScale?: number;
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
    if (value[1] !== 0 || !/primitive|float|integer|number|constant/i.test(upstream.class_type || "")) return undefined;
    const scalar = upstream.inputs.value ?? upstream.inputs.float ?? upstream.inputs.int;
    return typeof scalar === "number" || typeof scalar === "string" ? resolveNumericInput(workflow, scalar) : undefined;
}

// Detect the second-pass upscale node so the video panel can preview the final output resolution.
export function analyzeWorkflowUpscale(workflow: ComfyWorkflow, outputNodeId: string): WorkflowUpscale | null {
    const output = workflow[outputNodeId];
    if (!output) return null;
    const upstream = (start: unknown) => {
        const found = new Set<string>();
        const visit = (link: unknown) => {
            if (!isWorkflowLink(link)) return;
            const id = String(link[0]);
            if (!workflow[id] || found.has(id)) return;
            found.add(id);
            Object.values(workflow[id].inputs).forEach(visit);
        };
        visit(start);
        return [...found].map((id) => workflow[id]);
    };
    const videoPath = upstream(output.inputs.images ?? output.inputs.video ?? output.inputs.frames ?? output.inputs.image ?? output.inputs.samples);
    const decoder = videoPath.find((node) => node.class_type === "VSRDecode");
    const relayScale = decoder && upstream(decoder.inputs.samples).some((node) => node.class_type === "RelayVSRConditioning")
        && upstream(decoder.inputs.vae).some((node) => /relayvsr.*[_-]x2(?:[_\-.]|$)/i.test(String(node.inputs.vae_name ?? ""))) ? 2 : undefined;
    for (const node of videoPath) {
        const label = `${node.class_type || ""} ${node._meta?.title || ""}`;
        if (!/upscal|放大|super[\s-]*resolution|resize|^(?:Image|Latent)Scale/i.test(label)) continue;
        const inputs = node.inputs || {};
        const mode = typeof inputs.size_mode === "string" ? inputs.size_mode : "";
        const scaleBy = resolveNumericInput(workflow, inputs.scale_by ?? inputs.scale_factor);
        if ((!mode || mode === "scale_by") && scaleBy && scaleBy > 0) return { scaleBy, relayScale };
        const targetMegapixels = resolveNumericInput(workflow, inputs.target_megapixels ?? inputs.megapixels);
        if ((!mode || /megapixel/i.test(mode)) && targetMegapixels && targetMegapixels > 0) return { targetMegapixels, relayScale };
        const targetWidth = resolveNumericInput(workflow, inputs.target_width ?? inputs.width);
        const targetHeight = resolveNumericInput(workflow, inputs.target_height ?? inputs.height);
        if (mode !== "scale_by" && targetWidth && targetHeight) return { targetWidth, targetHeight, relayScale };
    }
    return relayScale ? { relayScale } : null;
}
