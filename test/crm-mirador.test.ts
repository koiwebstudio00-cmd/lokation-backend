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
      expect(nuevas).toHaveLength(24);
      expect(nuevas).toEqual(expect.arrayContaining(originales));
      await import("../scripts/verify-inmobiliaria-demo.js");
    } finally {
      vi.doUnmock("../prisma/demo-inmobiliaria/crm.js");
      vi.unstubAllEnvs();
    }
  },45000);
});
