import { describe, expect, it } from "vitest";
import { classifyMultitrackFilename } from "../multitrackClassifier";
import { parseZipCentralDirectory } from "../zipCentralDir";

describe("classifyMultitrackFilename", () => {
  it("matches Python NFKD precedence rules", () => {
    expect(classifyMultitrackFilename("Click_120bpm.wav").role).toBe("discard_click");
    expect(classifyMultitrackFilename("Click_Perc.wav").role).toBe("discard_click");
    expect(classifyMultitrackFilename("Metrônomo.mp3").role).toBe("discard_click");
    expect(classifyMultitrackFilename("Voz_Guia_PT.wav").role).toBe("regencia_original");
    expect(classifyMultitrackFilename("Regência_Original.wav").role).toBe("regencia_original");
    expect(classifyMultitrackFilename("MD_Cues.wav").role).toBe("regencia_original");
    expect(classifyMultitrackFilename("Bateria_Kick.wav").role).toBe("drums");
    expect(classifyMultitrackFilename("Baixo_DI.flac").role).toBe("bass");
    expect(classifyMultitrackFilename("Lead_Guitar.wav").role).toBe("guitar");
    expect(classifyMultitrackFilename("Teclado_Nord.wav").role).toBe("piano");
    expect(classifyMultitrackFilename("Voz_Principal.wav").role).toBe("vocals");
    const pad = classifyMultitrackFilename("Synth_Pad.wav");
    expect(pad.role).toBe("other");
    expect(pad.needsReview).toBe(false);
    const unknown = classifyMultitrackFilename("Track_04.wav");
    expect(unknown.role).toBe("other");
    expect(unknown.needsReview).toBe(true);
  });
});

function buildMinimalZipBytes(names: string[]): Uint8Array {
  const enc = new TextEncoder();
  const cdChunks: Uint8Array[] = [];
  let cdSize = 0;

  for (const name of names) {
    const nb = enc.encode(name);
    const header = new Uint8Array(46 + nb.length);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint32(24, 1024, true); // uncompressed size
    dv.setUint16(28, nb.length, true);
    header.set(nb, 46);
    cdChunks.push(header);
    cdSize += header.length;
  }

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, 0, true); // CD starts at offset 0 in synthetic buffer

  const out = new Uint8Array(cdSize + eocd.length);
  let off = 0;
  for (const c of cdChunks) {
    out.set(c, off);
    off += c.length;
  }
  out.set(eocd, off);
  return out;
}

describe("parseZipCentralDirectory", () => {
  it("lists audio files and ignores macOS junk without extracting", async () => {
    const bytes = buildMinimalZipBytes(["drums.wav", "__MACOSX/._drums.wav", ".DS_Store", "notes.txt"]);
    const tail = bytes.subarray(bytes.length - 22);
    const res = await parseZipCentralDirectory(tail, bytes.length, async (offset, len) =>
      bytes.subarray(offset, offset + len)
    );
    expect(res.error).toBeUndefined();
    expect(res.audioEntries.map((e) => e.name)).toEqual(["drums.wav"]);
    expect(res.ignoredCount).toBe(3);
  });

  it("rejects nested zip files", async () => {
    const bytes = buildMinimalZipBytes(["drums.wav", "nested.zip"]);
    const tail = bytes.subarray(bytes.length - 22);
    const res = await parseZipCentralDirectory(tail, bytes.length, async (offset, len) =>
      bytes.subarray(offset, offset + len)
    );
    expect(res.error).toMatch(/ZIP/);
  });
});
