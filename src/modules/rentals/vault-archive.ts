import { Router } from "express";
import { extname } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import { z } from "zod";
import { ACCESS_COOKIE } from "../../lib/cookies.js";
import { ApiError } from "../../lib/errors.js";
import { sealTransfer } from "../../lib/file-transfer-tickets.js";
import { runWithContext, type Tx } from "../../lib/prisma.js";
import { openRentalDocument } from "../../lib/rental-documents-storage.js";

const idList = z.string().default("").transform(value => value ? value.split(",") : [])
  .pipe(z.array(z.string().uuid()).max(100)).transform(ids => [...new Set(ids)]);
const selectionSchema = z.object({ ids: idList, folderIds: idList }).refine(
  ({ ids, folderIds }) => ids.length + folderIds.length > 0 && ids.length + folderIds.length <= 100,
  "Seleccioná entre 1 y 100 elementos.",
);
type Selection = z.infer<typeof selectionSchema>;
type Folder = { id: string; parentId: string | null; name: string };

function unavailable() {
  return new ApiError("NOT_FOUND", "Uno o más elementos ya no están disponibles.");
}

function safeName(value: string) {
  // Leave room in a 255-byte filename for extensions and collision suffixes.
  const prefix = Buffer.from(value.normalize("NFC")).subarray(0, 230).toString("utf8").replace(/\uFFFD$/, "");
  const name = prefix.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").trim().replace(/[. ]+$/u, "") || "Sin nombre";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? "_" + name : name;
}

async function archiveContents(tx: Tx, tenantId: string, { ids, folderIds }: Selection) {
  const folders = folderIds.length ? await tx.vaultFolder.findMany({
    where: { tenantId, deletedAt: null, purgeStartedAt: null },
    select: { id: true, parentId: true, name: true }, orderBy: { id: "asc" },
  }) : [];
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const selected = new Set(folderIds);
  const children = new Map<string, Folder[]>();
  for (const folder of folders) {
    if (!folder.parentId) continue;
    const siblings = children.get(folder.parentId) ?? [];
    siblings.push(folder);
    children.set(folder.parentId, siblings);
  }

  // A folder and its selected descendants belong to the same archive subtree.
  const roots = folderIds.map(id => {
    const folder = byId.get(id);
    if (!folder) throw unavailable();
    return folder;
  }).filter(folder => {
    let parent = folder.parentId;
    while (parent) {
      if (selected.has(parent)) return false;
      parent = byId.get(parent)?.parentId ?? null;
    }
    return true;
  });

  const usedPaths = new Set<string>();
  function uniquePath(parent: string, name: string, extension = "") {
    const base = parent + safeName(name);
    let path = base + extension;
    let suffix = 2;
    while (usedPaths.has(path.toLowerCase())) path = base + " (" + suffix++ + ")" + extension;
    usedPaths.add(path.toLowerCase());
    return path;
  }
  const directories = new Map<string, string>();
  function visit(folder: Folder, parent: string) {
    const path = uniquePath(parent, folder.name) + "/";
    directories.set(folder.id, path);
    for (const child of children.get(folder.id) ?? []) visit(child, path);
  }
  for (const root of roots) visit(root, "");

  const documents = await tx.rentalDocument.findMany({
    where: { tenantId, deletedAt: null, purgeClaimedAt: null, OR: [
      { id: { in: ids } }, { folderId: { in: [...directories.keys()] } },
    ] },
    select: { id: true, title: true, folderId: true, storageKey: true, size: true, updatedAt: true },
    orderBy: { id: "asc" },
  });
  const found = new Set(documents.map(doc => doc.id));
  if (ids.some(id => !found.has(id))) throw unavailable();
  const files = documents.map(doc => {
    const extension = extname(doc.storageKey);
    const titleExt = extname(doc.title);
    const hasExtension = titleExt.toLowerCase() === extension || (extension === ".jpg" && titleExt.toLowerCase() === ".jpeg");
    const title = hasExtension ? doc.title.slice(0, -titleExt.length) : doc.title;
    const path = uniquePath(directories.get(doc.folderId ?? "") ?? "", title, hasExtension ? titleExt : extension);
    return { ...doc, path };
  });
  const name = folderIds.length === 1 && !ids.length ? safeName(roots[0]!.name) : "Archivos seleccionados";
  return { directories, files, name };
}

export const vaultArchiveRoutes = Router();
vaultArchiveRoutes.get("/archive-ticket", async (req, res) => {
  const selection = selectionSchema.parse(req.query);
  const auth = req.auth!;
  await runWithContext(auth, async tx => {
    const where = { tenantId: auth.tenantId!, deletedAt: null };
    const docs = await tx.rentalDocument.count({ where: { ...where, id: { in: selection.ids }, purgeClaimedAt: null } });
    const folders = await tx.vaultFolder.count({ where: { ...where, id: { in: selection.folderIds }, purgeStartedAt: null } });
    if (docs !== selection.ids.length || folders !== selection.folderIds.length) throw unavailable();
  });
  const query = new URLSearchParams({ ids: selection.ids.join(","), folderIds: selection.folderIds.join(",") });
  res.set("Cache-Control", "no-store").json(sealTransfer({
    operation: "download", path: "/rental-documents/archive?" + query,
    credential: req.cookies[ACCESS_COOKIE], portal: false,
  }));
});

vaultArchiveRoutes.get("/archive", async (req, res) => {
  const selection = selectionSchema.parse(req.query);
  const archive = await runWithContext(req.auth!, tx => archiveContents(tx, req.auth!.tenantId!, selection));
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  const controller = new AbortController();
  zip.on("error", error => output.destroy(error));
  res.once("close", () => controller.abort());
  for (const path of archive.directories.values()) zip.addEmptyDirectory(path);
  for (const file of archive.files) {
    zip.addReadStreamLazy(file.path, { compress: false, size: file.size, mtime: file.updatedAt }, callback => {
      try {
        const stream = openRentalDocument(file.storageKey, controller.signal);
        stream.on("error", error => zip.emit("error", error));
        callback(null, stream);
      } catch (error) {
        zip.emit("error", error);
      }
    });
  }
  res.attachment(archive.name + ".zip").type("application/zip").set("Cache-Control", "no-store");
  zip.end();
  // pipeline closes the HTTP response on a storage error or client disconnect.
  await pipeline(output, res).catch(() => controller.abort());
});
