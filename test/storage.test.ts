import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { serveTestApp } from "./http-app.js";
import request from "supertest";
import { config } from "../src/config.js";
import { localStorageRouter } from "../src/lib/local-storage.js";
import { deleteObjects, newAttachmentKey, newImageKey, presignUpload, publicUrl, verifyUploadedObject } from "../src/lib/storage.js";

const tenantId = "11111111-1111-1111-1111-111111111111";
const propertyId = "22222222-2222-2222-2222-222222222222";
const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
const app = serveTestApp(express().use("/media", localStorageRouter()));
const previous = config.LOCAL_STORAGE_DIR;

beforeAll(async () => { config.LOCAL_STORAGE_DIR = await mkdtemp(join(tmpdir(), "cubiko-storage-")); });
afterAll(async () => { await rm(config.LOCAL_STORAGE_DIR, { recursive: true, force: true }); config.LOCAL_STORAGE_DIR = previous; });

describe("Almacenamiento de imágenes en disco", () => {
  it("genera claves por tenant y URLs públicas bajo /media", () => {
    const key = newImageKey(tenantId, propertyId);
    expect(key).toMatch(new RegExp(`^${tenantId}/${propertyId}/[0-9a-f-]{36}\\.webp$`));
    expect(newAttachmentKey(tenantId, propertyId)).toMatch(new RegExp(`^${tenantId}/feedback/${propertyId}/`));
    expect(publicUrl(key)).toBe(`${config.LOCAL_STORAGE_URL}/${key}`);
  });

  it("presign → PUT → verificación → borrado", async () => {
    const key = newImageKey(tenantId, propertyId);
    await expect(verifyUploadedObject(key)).rejects.toThrow("La imagen no fue subida correctamente.");
    const url = new URL(await presignUpload(key));
    expect(url.pathname).toBe("/media/upload");
    const put = await request(app).put(url.pathname + url.search).set("Content-Type", "image/webp").send(webp);
    expect(put.status).toBe(201);
    await verifyUploadedObject(key);
    expect((await request(app).get(`/media/${key}`)).status).toBe(200);
    await deleteObjects([key]);
    expect((await request(app).get(`/media/${key}`)).status).toBe(404);
  });

  it("el borrado no falla con claves inválidas ni listas vacías", async () => {
    await expect(deleteObjects([])).resolves.toBeUndefined();
    await expect(deleteObjects(["../fuera.webp"])).resolves.toBeUndefined();
  });
});
