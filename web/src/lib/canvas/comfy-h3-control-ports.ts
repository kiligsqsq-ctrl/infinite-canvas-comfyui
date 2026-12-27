import type { ComfyWorkflow, ComfyWorkflowMapping } from "@/types/comfy-workflow";

// Validate known H3 port contracts independently of node numbers, titles and insertion order.
export function checkH3ControlPorts(workflow: ComfyWorkflow, mapping: ComfyWorkflowMapping): string[] {
    const reasons = new Set<string>();
    const port = (wire: unknown, type: RegExp, expected: number, label: string) => {
        if (!Array.isArray(wire)) return;
        const source = workflow[String(wire[0])];
        if (type.test(source?.class_type || "") && wire[1] !== expected) {
            throw new Error(`${label}应使用节点 ${wire[0]} 的 ${expected} 号输出端口。`);
        }
    };
    const seen = new Set<string>();
    const tracePrompt = (wire: unknown) => {
        if (!Array.isArray(wire)) return;
        port(wire, /^(MiniMaxH3PromptEnhancer|CR Prompt Text|PrimitiveString|Text$|easy showAnything)/i, 0, "H3 正向提示词");
        const id = String(wire[0]);
        if (seen.has(id)) return;
        seen.add(id);
        const source = workflow[id];
        if (!source) return;
        const inputs = source.inputs;
        if (/show.*anything|display.*text|show.*text/i.test(source.class_type || "")) tracePrompt(inputs.anything ?? inputs.text);
        else tracePrompt(inputs.prompt ?? inputs.text ?? inputs.positive);
    };
    const output = workflow[mapping.outputNodeId];
    const fpsWire = output.inputs.frame_rate ?? output.inputs.fps;
    port(fpsWire, /^Primitive(?:Float|Int)/i, 0, "成片帧率");
    const fps = Array.isArray(fpsWire) ? workflow[String(fpsWire[0])]?.inputs.value : fpsWire;
    for (const [id, node] of Object.entries(workflow)) {
        const name = node.class_type || "";
        const data = node.inputs;
        if (/sampler/i.test(name)) port(data.noise, /^RandomNoise$/i, 0, "采样种子");
        if (/^MiniMaxH3TwoPassLatentReconcile/i.test(name)) {
            port(data.learned_latent, /^MiniMaxH3LearnedLatentUpscale/i, 0, "二采放大结果");
            port(data.highres_template, /^MiniMaxH3(?:Video|Audio)?Conditioning/i, 1, "二采高分辨率模板");
        }
        if (!/^MiniMaxH3(?:Video|Audio)?Conditioning/i.test(name)) continue;
        tracePrompt(data.prompt);
        const wire = data.length ?? data.num_frames;
        if (!Array.isArray(wire)) continue;
        const source = workflow[String(wire[0])];
        if (source?.class_type !== "ComfyMathExpression" || typeof source.inputs.expression !== "string") continue;
        // Examine supported conversions without ever evaluating an imported expression.
        const expression = source.inputs.expression.replace(/\s+/g, "");
        if (!/\b[a-z]\b/i.test(expression)) throw new Error(`H3 节点 ${id} 的时长公式未使用输入秒数。`);
        const rates = Array.from(expression.matchAll(/\ba\*(\d+(?:\.\d+)?)\b|\b(\d+(?:\.\d+)?)\*a\b/g), part => Number(part[1] ?? part[2]));
        if (typeof fps === "number" && rates.some(rate => rate !== fps)) {
            throw new Error(`H3 节点 ${id} 的时长公式与输出帧率 ${fps} 不一致，请核对秒数到帧数的换算。`);
        }
        // A matching factor inside an arbitrary expression is not proof of the conversion.
        // Whitelist the direct conversion and H3's standard rounding to 17n+5 frames.
        const product = "a*" + fps;
        const base = `max(5,round(${product}))`;
        const known = typeof fps === "number" && fps > 0 && [
            product, fps + "*a", `round(${product})`, `${base}+(5-(${base}%17))%17`,
        ].includes(expression);
        if (!known) reasons.add(`节点 ${wire[0]} 使用自定义时长公式，请核对秒数和成片帧率。`);
    }
    return [...reasons];
}
