const AUDIO_EXTS = new Set([".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aiff", ".aif"]);
const JUNK_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
const MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024; // 16 MiB cap against forged CD sizes

export interface ZipCentralEntry {
  name: string;
  sizeBytes: number;
  encrypted: boolean;
  isSymlink: boolean;
}

export interface ZipCentralInspection {
  audioEntries: ZipCentralEntry[];
  ignoredCount: number;
  error?: string;
}

function getExt(name: string): string {
  const base = name.split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/**
 * Parse a ZIP file's End-of-Central-Directory (EOCD) and Central Directory entries
 * directly from Uint8Array / Blob without extracting or decompressing payloads.
 */
export function parseZipCentralDirectory(tailBytes: Uint8Array, totalFileSize: number, readSlice: (offset: number, length: number) => Promise<Uint8Array>): Promise<ZipCentralInspection> {
  return (async () => {
    const view = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);
    let eocdOffset = -1;
    for (let i = tailBytes.byteLength - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      return { audioEntries: [], ignoredCount: 0, error: "Arquivo ZIP inválido ou corrompido." };
    }
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > totalFileSize) {
      return { audioEntries: [], ignoredCount: 0, error: "Formato ZIP64 não suportado no navegador." };
    }
    if (cdSize > MAX_CENTRAL_DIR_BYTES) {
      return { audioEntries: [], ignoredCount: 0, error: "Diretório central do ZIP excede o limite de segurança (16 MB)." };
    }

    const cdBytes = await readSlice(cdOffset, cdSize);
    const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
    const decoder = new TextDecoder("utf-8");

    const audioEntries: ZipCentralEntry[] = [];
    let ignoredCount = 0;
    let pos = 0;

    while (pos + 46 <= cdBytes.byteLength && cdView.getUint32(pos, true) === 0x02014b50) {
      const flagBits = cdView.getUint16(pos + 8, true);
      const uncompSize = cdView.getUint32(pos + 24, true);
      const nameLen = cdView.getUint16(pos + 28, true);
      const extraLen = cdView.getUint16(pos + 30, true);
      const commentLen = cdView.getUint16(pos + 32, true);
      const extAttr = cdView.getUint32(pos + 38, true);
      const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
      if (pos + 46 + nameLen > cdBytes.byteLength || headerEnd > cdBytes.byteLength) {
        return { audioEntries: [], ignoredCount, error: "Cabeçalho ZIP truncado ou inválido." };
      }
      const rawName = decoder.decode(cdBytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, "/");
      pos = headerEnd;

      if (rawName.endsWith("/")) continue;
      if (rawName.includes("__MACOSX/")) {
        ignoredCount += 1;
        continue;
      }
      const base = rawName.split("/").pop() ?? rawName;
      if (base.startsWith("._") || JUNK_NAMES.has(base.toLowerCase())) {
        ignoredCount += 1;
        continue;
      }
      const ext = getExt(base);
      if (ext === ".zip") {
        return {
          audioEntries: [],
          ignoredCount,
          error: `Arquivo compactado dentro de outro ZIP não é suportado (${base}).`,
        };
      }
      if (!AUDIO_EXTS.has(ext)) {
        ignoredCount += 1;
        continue;
      }
      const encrypted = (flagBits & 0x1) !== 0;
      const isSymlink = ((extAttr >>> 16) & 0o170000) === 0o120000;
      audioEntries.push({ name: rawName, sizeBytes: uncompSize, encrypted, isSymlink });
    }

    return { audioEntries, ignoredCount };
  })();
}

export async function inspectZipFileInBrowser(file: File): Promise<ZipCentralInspection> {
  const tailLen = Math.min(file.size, 65557);
  const tailBuf = new Uint8Array(await file.slice(file.size - tailLen, file.size).arrayBuffer());
  return parseZipCentralDirectory(tailBuf, file.size, async (offset, length) => {
    const ab = await file.slice(offset, offset + length).arrayBuffer();
    return new Uint8Array(ab);
  });
}
