type ZipFile = { name: string; data: BlobPart };

function checkName(name: string, names: Set<string>) {
    if (!name || name.includes("\\") || name.includes("\0") || /^[a-z]:/i.test(name) || name.split("/").some((part) => !part || part === "." || part === "..") || names.has(name)) {
        throw new Error("备份文件名重复或无效");
    }
    names.add(name);
}

export async function createZip(files: ZipFile[] | AsyncIterable<ZipFile>) {
    const { BlobReader, BlobWriter, ZipWriter } = await import("@zip.js/zip.js");
    const names = new Set<string>();
    const writer = new ZipWriter(new BlobWriter("application/zip"), { level: 0, useWebWorkers: false });
    for await (const { name, data } of files) {
        checkName(name, names);
        await writer.add(name, new BlobReader(data instanceof Blob ? data : new Blob([data])));
    }
    return writer.close();
}

export async function readZip(file: Blob) {
    const { BlobReader, BlobWriter, ZipReader } = await import("@zip.js/zip.js");
    const reader = new ZipReader(new BlobReader(file), { checkSignature: true, checkOverlappingEntry: true, useWebWorkers: false });
    const files = new Map<string, Blob>();
    const names = new Set<string>();
    // Media backups are mostly stored without compression. Bound expansion without limiting large video files.
    let budget = file.size * 64 + 256 * 1024 * 1024;
    try {
        for await (const entry of reader.getEntriesGenerator()) {
            if (entry.directory) continue;
            checkName(entry.filename, names);
            budget -= entry.uncompressedSize;
            if (entry.encrypted || budget < 0 || !Number.isSafeInteger(budget) || names.size > 100_000) throw new Error("备份文件异常");
            const blob = await entry.getData(new BlobWriter());
            if (blob.size !== entry.uncompressedSize) throw new Error("备份文件不完整");
            files.set(entry.filename, blob);
        }
        return files;
    } finally {
        await reader.close();
    }
}
