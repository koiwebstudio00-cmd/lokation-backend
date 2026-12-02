import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { config } from "../../src/config.js";
import { localPath } from "../../src/lib/local-storage.js";
import { savePrivateFile } from "../../src/lib/rental-documents-storage.js";
import { verifyUploadedObject } from "../../src/lib/storage.js";
import { admin, documents, id, listings, tenantId } from "./fixtures.js";
import photos from "./assets/fotos.json" with { type: "json" };

export const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export async function readAssets() {
  const records = [
    ...listings.map(({code}) => {
      const photo = photos.find(p => p.ficha === code);
      assert(photo, "Falta la foto " + code);
      return { file: photo.file, expected: photo.sha256, private: false,
        key: [tenantId, id(code), id("image/" + code) + ".webp"].join("/") };
    }),
    ...documents.map(([, , , file]) => ({ file, expected: null, private: true,
      key: [tenantId, "rental-documents", admin, id(file) + ".pdf"].join("/") }))
  ];
  return Promise.all(records.map(async asset => {
    const bytes = await readFile(new URL("./assets/" + asset.file, import.meta.url));
    if (asset.expected) assert.equal(digest(bytes), asset.expected, asset.file);
    else assert.equal(bytes.toString("ascii", 0, 5), "%PDF-", asset.file);
    return { ...asset, bytes };
  }));
}
export type Assets = Awaited<ReturnType<typeof readAssets>>;

async function sameFile(path: string, bytes: Buffer) {
  try {
    assert((await readFile(path)).equals(bytes), "Contenido distinto en " + path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

// Bajo el lock del tenant. Un corte solo puede dejar un temporal o un objeto
// final completo. El reintento vuelve a preparar el temporal o adopta el final.
export async function installAssets(assets: Assets) {
  for (const asset of assets) {
    const pathFor = (key: string) => asset.private ? resolve(config.LOCAL_STORAGE_DIR, "private", key) : localPath(key);
    const target = pathFor(asset.key);
    const stageKey = asset.key.replace(/[^/]+(\.[^.]+)$/, id("stage/" + asset.file) + "$1");
    const stage = pathFor(stageKey);
    await unlink(stage).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
    if (!await sameFile(target, asset.bytes)) {
      if (asset.private) await savePrivateFile(stageKey, asset.bytes);
      else {
        await mkdir(dirname(stage), { recursive: true });
        await writeFile(stage, asset.bytes, { flag: "wx", mode: 0o640 });
      }
      try { await link(stage, target); } finally { await unlink(stage); }
    }
    if (!asset.private) await verifyUploadedObject(asset.key);
  }
}
