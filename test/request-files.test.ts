import { describe, expect, it } from "vitest";
import { detectRequestFile } from "../src/lib/rental-documents-storage.js";

/** Plan 2 §3.4: tipos y límites de los archivos de solicitudes, por contenido. */
describe("Archivos de solicitudes", () => {
  const MB = 1024 * 1024;
  const pad = (head: Buffer, size = 64) => Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length))]);
  const ftyp = (brand: string, size?: number) => pad(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftyp" + brand)]), size);
  const ebml = (codec: string) => pad(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("webm" + codec)]), 128);

  it("reconoce imágenes, audio y video", () => {
    expect(detectRequestFile(ftyp("heic"))).toMatchObject({ mime: "image/heic", kind: "imagen" });
    expect(detectRequestFile(ftyp("M4A "))).toMatchObject({ mime: "audio/mp4", extension: "m4a", kind: "audio" });
    expect(detectRequestFile(ftyp("qt  "))).toMatchObject({ mime: "video/quicktime", extension: "mov", kind: "video" });
    expect(detectRequestFile(ftyp("isom"))).toMatchObject({ mime: "video/mp4", kind: "video" });
    expect(detectRequestFile(ftyp("isom"), "audio")).toMatchObject({ mime: "audio/mp4", kind: "audio" });
    expect(detectRequestFile(ebml("A_OPUS"))).toMatchObject({ mime: "audio/webm", kind: "audio" });
    expect(detectRequestFile(ebml("V_VP8A_OPUS"))).toMatchObject({ mime: "video/webm", kind: "video" });
    expect(detectRequestFile(pad(Buffer.from("OggS")))).toMatchObject({ mime: "audio/ogg", kind: "audio" });
    expect(detectRequestFile(pad(Buffer.from("ID3")))).toMatchObject({ mime: "audio/mpeg", extension: "mp3" });
    expect(detectRequestFile(pad(Buffer.from("%PDF-1.4")))).toMatchObject({ mime: "application/pdf", kind: "documento" });
  });

  it("aplica el límite de cada tipo", () => {
    expect(() => detectRequestFile(ftyp("isom", 50 * MB + 1))).toThrow(/50 MB/);
    expect(detectRequestFile(ftyp("isom", 49 * MB)).kind).toBe("video");
    expect(() => detectRequestFile(ebml("A_OPUS").length ? pad(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), 17 * MB) : Buffer.alloc(0))).toThrow(/16 MB/);
    expect(() => detectRequestFile(pad(Buffer.from("%PDF-1.4"), 11 * MB))).toThrow();
    expect(() => detectRequestFile(pad(Buffer.from("texto plano")))).toThrow();
  });
});
