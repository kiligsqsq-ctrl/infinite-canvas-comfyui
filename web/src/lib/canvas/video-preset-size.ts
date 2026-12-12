// Reference sizes from the ComfyUI size note (16:9, multiples of 32).
const sixteenNineSizes: Record<string, { width: number; height: number }> = {
    "0.2": { width: 608, height: 352 },
    "0.3": { width: 736, height: 416 },
    "0.4": { width: 864, height: 480 },
    "0.5": { width: 960, height: 544 },
    "0.6": { width: 1056, height: 608 },
    "0.7": { width: 1152, height: 640 },
    "0.8": { width: 1216, height: 672 },
    "0.9": { width: 1280, height: 736 },
    "0.98": { width: 1344, height: 768 },
    "1.0": { width: 1376, height: 768 },
    "1.2": { width: 1504, height: 832 },
    "1.5": { width: 1664, height: 928 },
    "1.8": { width: 1824, height: 1024 },
    "2.0": { width: 1920, height: 1088 },
};

export function videoPresetSize(ratio: string, megapixels: number) {
    if (ratio !== "16:9") return;
    return sixteenNineSizes[Number.isInteger(megapixels) ? megapixels.toFixed(1) : String(megapixels)];
}
