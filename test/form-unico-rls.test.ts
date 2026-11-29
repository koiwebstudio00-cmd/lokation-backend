// Formulario único de propiedades, fase 1: base de datos.
// Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
//
// Prueba la RLS con dos inmobiliarias: datos internos, borrador por rol,
// responsable de la propiedad y la migración de monoambiente.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { runWithContext, type Rol } from "../src/lib/prisma.js";
import { adminDb, DB_AVAILABLE, seedTenantWithUsers, truncateAll } from "./helpers.js";

type Seed = Awaited<ReturnType<typeof seedTenantWithUsers>>;

describe.runIf(DB_AVAILABLE)("Formulario único: base de datos", () => {
  let a: Seed;
  let b: Seed;
  let agente2: { id: string };
  let community: { id: string };
  let inactivo: { id: string };
  let portalAccount: { id: string };

  const db = () => adminDb();
  const as = (seed: Seed, rol: Rol, userId?: string) => <T>(fn: Parameters<typeof runWithContext<T>>[1]) =>
    runWithContext({ rol, tenantId: seed.tenant.id, userId }, fn);

  let n = 0;
  const crearPropiedad = (seed: Seed, userId: string, extra: Record<string, unknown> = {}) =>
    db().property.create({
      data: {
        tenantId: seed.tenant.id,
        userId,
        titulo: `Propiedad ${++n}`,
        slug: `form-unico-${n}`,
        operacion: "alquiler",
        tipo: "departamento",
        precio: 100000,
        moneda: "ARS",
        ...extra
      }
    });

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("form-unico-a");
    b = await seedTenantWithUsers("form-unico-b");
    const base = { tenantId: a.tenant.id, passwordHash: a.agente.passwordHash };
    agente2 = await db().user.create({ data: { ...base, nombre: "Agente 2", email: "agente2@form-unico-a.test", rol: "agente" } });
    community = await db().user.create({ data: { ...base, nombre: "Community", email: "community@form-unico-a.test", rol: "community" } });
    inactivo = await db().user.create({
      data: { ...base, nombre: "Inactivo", email: "inactivo@form-unico-a.test", rol: "agente", estado: "inactivo" }
    });
    portalAccount = await db().rentalPortalAccount.create({
      data: { email: "portal@form-unico-a.test", passwordHash: a.agente.passwordHash }
    });
  });

  describe("datos internos", () => {
    let deAgente: { id: string };
    let deAgente2: { id: string };
    let administrativa: { id: string };

    beforeAll(async () => {
      deAgente = await crearPropiedad(a, a.agente.id);
      deAgente2 = await crearPropiedad(a, agente2.id);
      administrativa = await crearPropiedad(a, agente2.id, { administrationOnly: true, managed: true });
      for (const p of [deAgente2, administrativa]) {
        await db().propertyDatosInternos.create({
          data: { propertyId: p.id, tenantId: a.tenant.id, llaves: "oficina", visitas: "Martes a la tarde", garantiaDetalle: "Dos recibos" }
        });
      }
    });

    it("el admin carga y lee los de cualquier propiedad del tenant", async () => {
      await as(a, "admin", a.admin.id)((tx) =>
        tx.propertyDatosInternos.create({ data: { propertyId: deAgente.id, tenantId: a.tenant.id, llaves: "propietario" } })
      );
      const filas = await as(a, "admin", a.admin.id)((tx) => tx.propertyDatosInternos.findMany());
      expect(filas.map((f) => f.propertyId).sort()).toEqual([deAgente.id, deAgente2.id, administrativa.id].sort());
    });

    it("el vendedor edita solo los de sus propiedades", async () => {
      const propio = await as(a, "agente", a.agente.id)((tx) =>
        tx.propertyDatosInternos.updateMany({ where: { propertyId: deAgente.id }, data: { visitas: "Con aviso" } })
      );
      expect(propio.count).toBe(1);
      const ajeno = await as(a, "agente", a.agente.id)((tx) =>
        tx.propertyDatosInternos.updateMany({ where: { propertyId: deAgente2.id }, data: { visitas: "No" } })
      );
      expect(ajeno.count).toBe(0);
      const otro = await crearPropiedad(a, agente2.id);
      await expect(
        as(a, "agente", a.agente.id)((tx) =>
          tx.propertyDatosInternos.create({ data: { propertyId: otro.id, tenantId: a.tenant.id, llaves: "oficina" } })
        )
      ).rejects.toThrow();
    });

    it("el vendedor lee los del tenant, salvo los del inventario administrativo ajeno", async () => {
      const filas = await as(a, "agente", a.agente.id)((tx) => tx.propertyDatosInternos.findMany());
      const ids = filas.map((f) => f.propertyId);
      expect(ids).toContain(deAgente2.id);
      expect(ids).not.toContain(administrativa.id);
    });

    it("community, portal y los contextos de máquina no ven nada", async () => {
      const contextos: [Rol, string | undefined][] = [
        ["community", community.id],
        ["portal", portalAccount.id],
        ["public", undefined],
        ["agent", undefined],
        ["auth", undefined],
        ["export", undefined],
        ["worker", undefined]
      ];
      for (const [rol, userId] of contextos) {
        const filas = await as(a, rol, userId)((tx) => tx.propertyDatosInternos.findMany());
        expect(filas, rol).toEqual([]);
      }
      await expect(
        as(a, "community", community.id)((tx) =>
          tx.propertyDatosInternos.updateMany({ where: { propertyId: deAgente2.id }, data: { visitas: "No" } })
        )
      ).resolves.toEqual({ count: 0 });
    });

    it("otra inmobiliaria no los ve ni puede cargarlos", async () => {
      expect(await as(b, "admin", b.admin.id)((tx) => tx.propertyDatosInternos.findMany())).toEqual([]);
      const libre = await crearPropiedad(a, a.agente.id);
      await expect(
        as(b, "admin", b.admin.id)((tx) =>
          tx.propertyDatosInternos.create({ data: { propertyId: libre.id, tenantId: a.tenant.id, llaves: "oficina" } })
        )
      ).rejects.toThrow();
      // Con el tenant propio, la FK compuesta no deja apuntar a una propiedad ajena.
      await expect(
        as(b, "admin", b.admin.id)((tx) =>
          tx.propertyDatosInternos.create({ data: { propertyId: libre.id, tenantId: b.tenant.id, llaves: "oficina" } })
        )
      ).rejects.toThrow();
    });

    it("la propiedad y el tenant de la fila no se pueden cambiar", async () => {
      await expect(
        as(a, "admin", a.admin.id)((tx) =>
          tx.propertyDatosInternos.update({ where: { propertyId: deAgente2.id }, data: { tenantId: b.tenant.id } })
        )
      ).rejects.toThrow();
    });
  });

  describe("borrador", () => {
    let borrador: { id: string };
    let publicada: { id: string };

    beforeAll(async () => {
      borrador = await crearPropiedad(a, agente2.id, { estado: "borrador" });
      publicada = await crearPropiedad(a, agente2.id, { estado: "disponible" });
      for (const p of [borrador, publicada]) {
        await db().propertyImage.create({
          data: { tenantId: a.tenant.id, propertyId: p.id, storageKey: `test/${p.id}.webp`, url: `https://example.test/${p.id}.webp`, orden: 0 }
        });
      }
      // El portal ve la propiedad de un contrato en el que participa.
      const persona = await db().rentalPerson.create({
        data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre: "Dueño portal", email: "portal@form-unico-a.test", roles: ["propietario"] }
      });
      const inquilino = await db().rentalPerson.create({
        data: { tenantId: a.tenant.id, createdById: a.admin.id, nombre: "Inquilino portal", roles: ["inquilino"] }
      });
      for (const p of [borrador, publicada]) {
        await db().rentalContract.create({
          data: {
            tenantId: a.tenant.id, propertyId: p.id, ownerPersonId: persona.id, tenantPersonId: inquilino.id,
            createdById: a.admin.id, startDate: new Date("2026-01-01"), endDate: new Date("2027-12-31"),
            monthlyRent: "100000", currency: "ARS", dueDay: 10, status: "vigente"
          }
        });
      }
      await db().rentalPortalAccess.create({ data: { tenantId: a.tenant.id, accountId: portalAccount.id, personId: persona.id } });
    });

    const ve = async (seed: Seed, rol: Rol, userId: string | undefined, id: string) =>
      (await as(seed, rol, userId)((tx) => tx.property.findFirst({ where: { id }, select: { id: true } }))) !== null;

    it("lo ven admin, cualquier vendedor y community del tenant", async () => {
      expect(await ve(a, "admin", a.admin.id, borrador.id)).toBe(true);
      expect(await ve(a, "agente", a.agente.id, borrador.id)).toBe(true);
      expect(await ve(a, "agente", agente2.id, borrador.id)).toBe(true);
      expect(await ve(a, "community", community.id, borrador.id)).toBe(true);
    });

    it("para el sitio, el export, el agente, el login y el portal no existe", async () => {
      const contextos: [Rol, string | undefined][] = [
        ["public", undefined],
        ["agent", undefined],
        ["auth", undefined],
        ["portal", portalAccount.id]
      ];
      for (const [rol, userId] of contextos) {
        expect(await ve(a, rol, userId, publicada.id), `${rol} ve la publicada`).toBe(true);
        expect(await ve(a, rol, userId, borrador.id), `${rol} ve el borrador`).toBe(false);
      }
    });

    it("las fotos de un borrador tampoco salen", async () => {
      const fotos = await as(a, "public")((tx) => tx.propertyImage.findMany({ select: { propertyId: true } }));
      const ids = fotos.map((f) => f.propertyId);
      expect(ids).toContain(publicada.id);
      expect(ids).not.toContain(borrador.id);
    });

    it("otra inmobiliaria no lo ve", async () => {
      expect(await ve(b, "admin", b.admin.id, borrador.id)).toBe(false);
    });
  });

  describe("responsable", () => {
    const alta = (seed: Seed, rol: Rol, actor: string, userId: string) =>
      as(seed, rol, actor)((tx) =>
        tx.property.create({
          data: {
            tenantId: seed.tenant.id, userId, titulo: `Alta ${++n}`, operacion: "venta",
            tipo: "casa", precio: 1, moneda: "USD", estado: "borrador"
          },
          select: { id: true, userId: true }
        })
      );

    it("el admin carga a su nombre o al de un admin o vendedor activo del tenant", async () => {
      expect((await alta(a, "admin", a.admin.id, a.admin.id)).userId).toBe(a.admin.id);
      expect((await alta(a, "admin", a.admin.id, agente2.id)).userId).toBe(agente2.id);
    });

    it("el admin no puede asignar a community, a un inactivo ni a alguien de otra inmobiliaria", async () => {
      await expect(alta(a, "admin", a.admin.id, community.id)).rejects.toThrow();
      await expect(alta(a, "admin", a.admin.id, inactivo.id)).rejects.toThrow();
      await expect(alta(a, "admin", a.admin.id, b.agente.id)).rejects.toThrow();
    });

    it("el vendedor carga solo a su nombre", async () => {
      expect((await alta(a, "agente", a.agente.id, a.agente.id)).userId).toBe(a.agente.id);
      await expect(alta(a, "agente", a.agente.id, agente2.id)).rejects.toThrow();
    });

    it("el vendedor no puede pasarle su propiedad a otro", async () => {
      const propia = await crearPropiedad(a, a.agente.id);
      await expect(
        as(a, "agente", a.agente.id)((tx) => tx.property.update({ where: { id: propia.id }, data: { userId: agente2.id } }))
      ).rejects.toThrow();
      const sigue = await db().property.findUniqueOrThrow({ where: { id: propia.id } });
      expect(sigue.userId).toBe(a.agente.id);
    });

    it("el admin reasigna solo a un admin o vendedor activo", async () => {
      const p = await crearPropiedad(a, a.agente.id);
      await as(a, "admin", a.admin.id)((tx) => tx.property.update({ where: { id: p.id }, data: { userId: agente2.id } }));
      await expect(
        as(a, "admin", a.admin.id)((tx) => tx.property.update({ where: { id: p.id }, data: { userId: inactivo.id } }))
      ).rejects.toThrow();
      await expect(
        as(a, "admin", a.admin.id)((tx) => tx.property.update({ where: { id: p.id }, data: { userId: b.admin.id } }))
      ).rejects.toThrow();
      expect((await db().property.findUniqueOrThrow({ where: { id: p.id } })).userId).toBe(agente2.id);
    });

    it("el admin sigue editando una propiedad cuyo responsable ya no está activo", async () => {
      const vieja = await crearPropiedad(a, inactivo.id);
      const r = await as(a, "admin", a.admin.id)((tx) =>
        tx.property.updateMany({ where: { id: vieja.id }, data: { titulo: "Precio actualizado" } })
      );
      expect(r.count).toBe(1);
    });
  });

  describe("migración de monoambiente", () => {
    // Corre el SQL de la migración sobre datos de prueba (rol dueño, sin contexto,
    // como en un deploy). Partir por sentencias respetando los bloques $$.
    const sentencias = (sql: string) => {
      const out: string[] = [];
      let actual = "";
      let enDolares = false;
      for (const linea of sql.split("\n")) {
        if (linea.trim().startsWith("--") && !enDolares) continue;
        actual += linea + "\n";
        enDolares = (actual.match(/\$\$/g)?.length ?? 0) % 2 === 1;
        if (!enDolares && linea.trimEnd().endsWith(";")) {
          out.push(actual.trim());
          actual = "";
        }
      }
      return out.filter(Boolean);
    };

    it("pasa a departamento con 0 dormitorios sin tocar updated_at ni las contradictorias", async () => {
      const viejo = new Date("2026-01-02T03:04:05.000Z");
      const sinDorm = await crearPropiedad(a, a.agente.id, { tipo: "monoambiente", dormitorios: null });
      const conCero = await crearPropiedad(a, a.agente.id, { tipo: "monoambiente", dormitorios: 0 });
      const contradictoria = await crearPropiedad(a, a.agente.id, { tipo: "monoambiente", dormitorios: 2 });
      // Fecha vieja a mano, con el trigger de updated_at apagado para que no la pise.
      await db().$transaction([
        db().$executeRawUnsafe("alter table properties disable trigger trg_properties_updated_at"),
        db().$executeRaw`update properties set updated_at = ${viejo} where id = ${sinDorm.id}::uuid`,
        db().$executeRawUnsafe("alter table properties enable trigger trg_properties_updated_at")
      ]);

      const ruta = fileURLToPath(
        new URL("../prisma/migrations/20261206000200_monoambiente_a_departamento/migration.sql", import.meta.url)
      );
      for (const s of sentencias(readFileSync(ruta, "utf8"))) await db().$executeRawUnsafe(s);

      const leer = (id: string) => db().property.findUniqueOrThrow({ where: { id } });
      const r1 = await leer(sinDorm.id);
      expect([r1.tipo, r1.dormitorios]).toEqual(["departamento", 0]);
      expect(r1.updatedAt.toISOString()).toBe(viejo.toISOString());
      expect(r1.slug).toBe(sinDorm.slug);
      const r2 = await leer(conCero.id);
      expect([r2.tipo, r2.dormitorios]).toEqual(["departamento", 0]);
      const r3 = await leer(contradictoria.id);
      expect([r3.tipo, r3.dormitorios]).toEqual(["monoambiente", 2]);
    });
  });
});
