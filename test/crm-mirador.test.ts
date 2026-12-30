import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, truncateAll } from "./helpers.js";
import { tenantId } from "../prisma/demo-inmobiliaria/fixtures.js";

// Los CLI conservan su guardia de desarrollo. Inyectar exclusivamente la
// conexión de pruebas y usar el almacenamiento temporal de test/setup.ts.
vi.mock("../prisma/demo-inmobiliaria/local.js", () => ({ localOwner: () => adminDb() }));

describe.runIf(DB_AVAILABLE)("Mirador en una base de prueba limpia", () => {
  it("valida dos cargas idénticas, sin avisos salientes ni duplicados", async () => {
    const url = new URL(process.env.DATABASE_URL_TEST!);
    expect(url.pathname).toContain("test");
    await truncateAll();
    await seedTenantWithUsers("demo-a");
    vi.stubEnv("DEMO_INMOBILIARIA_PASSWORD", "solo-en-pruebas-locales");
    vi.stubEnv("DEMO_INMOBILIARIA_FECHA", "2026-12-01");
    const salida = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++) {
        vi.resetModules();
        await import("../scripts/seed-inmobiliaria-demo.js");
        await import("../scripts/verify-inmobiliaria-demo.js");
      }
      const huellas = salida.mock.calls.map(([s]) => String(s)).filter(s => s.startsWith("Huella de filas"));
      expect(huellas).toHaveLength(2);
      expect(huellas[0]).toBe(huellas[1]);
      expect(await adminDb().conversationMessage.count({ where: { tenantId, operacionPanelId: { not: null } } })).toBe(0);
    } finally {
      salida.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 30000);

  it("instala el catálogo ampliado desde cero sin afectar al otro tenant",async()=>{
    await truncateAll();
    const other=await seedTenantWithUsers("demo-b");
    const argv=process.argv;
    vi.stubEnv("LOCAL_STORAGE_DIR",mkdtempSync(join(tmpdir(),"mirador-fresh-")));
    vi.stubEnv("DEMO_INMOBILIARIA_PASSWORD","solo-en-pruebas-locales");
    const output=vi.spyOn(console,"log").mockImplementation(()=>{});
    try {
      process.argv=[...argv,"--web","--publicar-web"];
      vi.resetModules();
      await import("../scripts/seed-inmobiliaria-demo.js");
      await import("../scripts/verify-inmobiliaria-demo.js");
      expect(await adminDb().siteRevision.count({where:{tenantId}})).toBe(1);
      expect(await adminDb().property.count({where:{tenantId:other.tenant.id}})).toBe(0);
      expect(await adminDb().sitePublication.count({where:{tenantId:other.tenant.id}})).toBe(0);
    } finally {process.argv=argv; output.mockRestore(); vi.unstubAllEnvs();}
  },30000);

  it("agrega la web una sola vez y conserva las ediciones de Mirador", async () => {
    await truncateAll();
    await seedTenantWithUsers("demo-b");
    vi.stubEnv("DEMO_INMOBILIARIA_PASSWORD","solo-en-pruebas-locales");
    // El escenario ampliado usa doce objetos adicionales que no pertenecen a la muestra base.
    vi.stubEnv("LOCAL_STORAGE_DIR",mkdtempSync(join(tmpdir(),"mirador-web-")));
    const argv=process.argv;
    const run = async (...args:string[])=>{
      process.argv=[...argv,...args];
      vi.resetModules();
      await import("../scripts/seed-inmobiliaria-demo.js");
      await import("../scripts/verify-inmobiliaria-demo.js");
    };
    const output=vi.spyOn(console,"log").mockImplementation(()=>{});
    try {
      await run();
      // Archivos completos de un intento interrumpido antes del commit.
      const { readAssets,installAssets }=await import("../prisma/demo-inmobiliaria/media.js");
      const { webPhotos }=await import("../prisma/demo-inmobiliaria/web-listings.js");
      await installAssets(webPhotos(await readAssets()).slice(0,2));
      await run("--web");
      expect(await adminDb().property.count({where:{tenantId}})).toBe(16);
      expect(await adminDb().propertyImage.count({where:{tenantId}})).toBe(20);
      expect(await adminDb().sitePublication.count()).toBe(0);
      // Simular una fila faltante tras un corte sin tocar los archivos ni las otras propiedades.
      const {id}=await import("../prisma/demo-inmobiliaria/fixtures.js");
      await adminDb().propertyImage.delete({where:{id:id("image/W02/2"),tenantId}});
      await run("--web","--publicar-web");
      await run("--web","--publicar-web");
      await run("--web","--publicar-web");
      const hashes=output.mock.calls.map(([s])=>String(s)).filter(s=>s.startsWith("Huella de filas"));
      expect(hashes).toHaveLength(5);
      expect(hashes[3]).toEqual(hashes[4]);
      expect(hashes[2]).toEqual(hashes[3]);
      await run();
      expect(await adminDb().siteRevision.count()).toBe(2);
      const { prepararWeb } = await import("../prisma/demo-inmobiliaria/web.js");
      const { siteConfig, writeSite } = await import("../src/modules/public-site/versions.js");
      const { admin } = await import("../prisma/demo-inmobiliaria/fixtures.js");
      const current = await adminDb().sitePublication.findUniqueOrThrow({where:{tenantId}});
      const edited = {...siteConfig.parse(current.config),nombre:"Edición de prueba"};
      await adminDb().$transaction(async tx=>{
        await writeSite(tx,tenantId,admin,{version:2,accion:"retirar"});
        await writeSite(tx,tenantId,admin,{version:3,accion:"guardar",config:edited});
        await prepararWeb(tx,true);
      });
      expect(await adminDb().siteRevision.count()).toBe(4);
      expect((await adminDb().tenant.findUniqueOrThrow({where:{id:tenantId}})).sitePublished).toBe(false);
      expect((await adminDb().siteRevision.findFirstOrThrow({where:{tenantId,version:4}})).config).toEqual({...edited,logo_alt:edited.nombre});
    } finally {process.argv=argv;output.mockRestore();vi.unstubAllEnvs();}
  },90000);

  it("recupera una ampliación interrumpida desde la muestra de 16 y conserva sus fechas",async()=>{
    await truncateAll();
    await seedTenantWithUsers("demo-a");
    vi.stubEnv("DEMO_INMOBILIARIA_PASSWORD","solo-en-pruebas-locales");
    vi.stubEnv("DEMO_INMOBILIARIA_FECHA","2026-12-01");
    const ids=()=>adminDb().lead.findMany({where:{tenantId},select:{id:true,createdAt:true,
      updatedAt:true,assignedTo:true,tomadoAt:true,estado:true},orderBy:{id:"asc"}});
    const cargar=async()=>{
      vi.resetModules();
      await import("../scripts/seed-inmobiliaria-demo.js");
    };
    try {
      // Recrear el seed previo sin modificar el ejecutable de desarrollo.
      vi.doMock("../prisma/demo-inmobiliaria/crm.js",()=>({cargarCasosCRM:async()=>{}}));
      await cargar();
      const originales=await ids();
      expect(originales).toHaveLength(16);
      vi.stubEnv("CRM_MEDIR_SQL","1");
      vi.resetModules();
      const argv=process.argv;
      try {
        process.argv=[...argv,"--pipeline"];
        await import("../scripts/medir-crm.js");
      } finally { process.argv=argv; }
      vi.doMock("../prisma/demo-inmobiliaria/crm.js", async importar=>{
        const real=await importar<typeof import("../prisma/demo-inmobiliaria/crm.js")>();
        return {...real, cargarCasosCRM:async(...args:Parameters<typeof real.cargarCasosCRM>)=>{
          await real.cargarCasosCRM(...args);
          throw new Error("Interrupción simulada");
        }};
      });
      await expect(cargar()).rejects.toThrow("Interrupción simulada");
      expect(await ids()).toEqual(originales);
      expect(await adminDb().conversation.count({where:{tenantId}})).toBe(0);
      vi.doUnmock("../prisma/demo-inmobiliaria/crm.js");
      await cargar();
      const nuevas=await ids();
      expect(nuevas).toHaveLength(26);
      expect(nuevas).toEqual(expect.arrayContaining(originales));
      await import("../scripts/verify-inmobiliaria-demo.js");
    } finally {
      vi.doUnmock("../prisma/demo-inmobiliaria/crm.js");
      vi.unstubAllEnvs();
    }
  },45000);
});
