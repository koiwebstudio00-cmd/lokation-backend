// Formulario único de propiedades, fase 2: API.
// Plan: docs/PLAN_FORM_UNICO_Y_PWA.md (repo raíz).
//
// Borrador y completitud, responsable, datos internos por rol, export,
// filtros de monoambiente, eventos de webhooks y Alquileres sin publicar
// borradores. Con dos inmobiliarias.
import bcrypt from "bcrypt";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./http-app.js";
import { adminDb, completa, DB_AVAILABLE, seedTenantWithUsers, TEST_PASSWORD, truncateAll } from "./helpers.js";

type Seed = Awaited<ReturnType<typeof seedTenantWithUsers>>;

describe.runIf(DB_AVAILABLE)("Formulario único: API", () => {
  const app = buildTestApp();
  let a: Seed;
  let b: Seed;
  let community: { id: string; email: string };
  let inactivo: { id: string };
  let endpointId: string;
  let keyA: string;

  async function login(email: string) {
    const agent = request.agent(app);
    const { body } = await agent.post("/v1/auth/login").send({ email, password: TEST_PASSWORD }).expect(200);
    const csrf = body.csrf_token as string;
    return {
      get: (p: string) => agent.get("/v1/" + p),
      post: (p: string, data: object = {}) => agent.post("/v1/" + p).set("x-csrf-token", csrf).send(data),
      patch: (p: string, data: object) => agent.patch("/v1/" + p).set("x-csrf-token", csrf).send(data),
      delete: (p: string) => agent.delete("/v1/" + p).set("x-csrf-token", csrf)
    };
  }
  type Session = Awaited<ReturnType<typeof login>>;
  let admin: Session;
  let vendedor: Session;
  let comm: Session;
  let adminB: Session;

  const minimo = (extra: object = {}) => ({
    titulo: "Depto en borrador",
    operacion: "alquiler",
    tipo: "departamento",
    precio: 300000,
    estado: "borrador",
    ...extra
  });
  const eventos = async (propertyId: string) =>
    (await adminDb().webhookDelivery.findMany({ where: { endpointId }, orderBy: { createdAt: "asc" } }))
      .filter((d) => {
        const data = d.payload as { id?: string; property_id?: string };
        return data.id === propertyId || data.property_id === propertyId;
      })
      .map((d) => d.evento);

  beforeAll(async () => {
    await truncateAll();
    a = await seedTenantWithUsers("fu-api-a");
    b = await seedTenantWithUsers("fu-api-b");
    const passwordHash = await bcrypt.hash(TEST_PASSWORD, 10);
    community = await adminDb().user.create({
      data: { tenantId: a.tenant.id, nombre: "Community", email: "community@fu-api-a.test", passwordHash, rol: "community" }
    });
    inactivo = await adminDb().user.create({
      data: { tenantId: a.tenant.id, nombre: "Inactivo", email: "inactivo@fu-api-a.test", passwordHash, rol: "agente", estado: "inactivo" }
    });
    endpointId = (
      await adminDb().webhookEndpoint.create({
        data: {
          tenantId: a.tenant.id,
          url: "http://127.0.0.1:9/hook",
          secret: "test",
          eventos: ["property.created", "property.updated", "property.estado_changed", "property.deleted"]
        }
      })
    ).id;
    admin = await login(a.admin.email);
    keyA = (await admin.post("api-keys", { nombre: "Sitio" }).expect(201)).body.key;
    vendedor = await login(a.agente.email);
    comm = await login(community.email);
    adminB = await login(b.admin.email);
  });

  describe("borrador y completitud", () => {
    it("un borrador se guarda con los cuatro mínimos y dice qué le falta", async () => {
      const res = await vendedor.post("properties", minimo()).expect(201);
      const id = res.body.property.id;
      expect(res.body.property.estado).toBe("borrador");
      const detalle = (await vendedor.get(`properties/${id}`).expect(200)).body.property;
      expect(detalle.faltantes).toEqual(expect.arrayContaining(["direccion", "dormitorios", "garantia", "llaves", "visitas"]));
      const lista = (await vendedor.get("properties?estado=borrador").expect(200)).body.data;
      const item = lista.find((p: { id: string }) => p.id === id);
      expect(item.faltantes.length).toBe(detalle.faltantes.length);
      expect(item.datosInternos).toBeUndefined();
      expect(await eventos(id)).toEqual([]);
    });

    it("publicar incompleta devuelve 422 INCOMPLETE con los campos", async () => {
      const res = await vendedor.post("properties", minimo({ estado: "disponible" })).expect(422);
      expect(res.body.error.code).toBe("INCOMPLETE");
      const campos = res.body.error.details.map((d: { field: string }) => d.field);
      expect(campos).toEqual(expect.arrayContaining(["direccion", "plazo_contrato", "llaves"]));
    });

    it("venta no pide condiciones de alquiler; vivienda pide amoblado, mascotas y niños", async () => {
      const res = await vendedor.post("properties", minimo({ operacion: "venta" })).expect(201);
      const f = res.body.property.id
        ? (await vendedor.get(`properties/${res.body.property.id}`)).body.property.faltantes
        : [];
      expect(f).toEqual(expect.arrayContaining(["amoblado", "mascotas", "acepta_ninos"]));
      expect(f).not.toContain("plazo_contrato");
      expect(f).not.toContain("garantia");
    });

    it("completa se publica en un solo pedido, con datos internos", async () => {
      const res = await vendedor.post("properties", completa(minimo({ estado: "disponible" }))).expect(201);
      const id = res.body.property.id;
      const detalle = (await vendedor.get(`properties/${id}`).expect(200)).body.property;
      expect(detalle.faltantes).toEqual([]);
      expect(detalle.datosInternos).toMatchObject({ llaves: "oficina" });
      expect(await eventos(id)).toEqual(["property.created"]);
    });

    it("salir de borrador exige completitud, también por el cambio de estado", async () => {
      const id = (await vendedor.post("properties", minimo()).expect(201)).body.property.id;
      expect((await vendedor.patch(`properties/${id}/estado`, { estado: "disponible" }).expect(422)).body.error.code).toBe(
        "INCOMPLETE"
      );
      const { titulo: _t, operacion: _o, tipo: _ti, precio: _p, estado: _e, ...resto } = completa(minimo());
      await vendedor.patch(`properties/${id}`, resto).expect(200);
      expect(await eventos(id)).toEqual([]);
      await vendedor.patch(`properties/${id}/estado`, { estado: "disponible" }).expect(200);
      // Para los webhooks recién ahora existe.
      expect(await eventos(id)).toEqual(["property.created"]);
    });

    it("una publicada vieja e incompleta se sigue editando, pero no se puede vaciar un obligatorio", async () => {
      const vieja = await adminDb().property.create({
        data: { tenantId: a.tenant.id, userId: a.agente.id, titulo: "Vieja", slug: "fu-vieja", operacion: "venta", tipo: "casa", precio: 1, moneda: "USD", zona: "Norte" }
      });
      await vendedor.patch(`properties/${vieja.id}`, { precio: 2 }).expect(200);
      const res = await vendedor.patch(`properties/${vieja.id}`, { zona: null }).expect(422);
      expect(res.body.error.details.map((d: { field: string }) => d.field)).toEqual(["zona"]);
    });

    it("pasar a borrador una publicada avisa solo el cambio de estado", async () => {
      const id = (await vendedor.post("properties", completa(minimo({ estado: "disponible" }))).expect(201)).body.property.id;
      await vendedor.patch(`properties/${id}`, { estado: "borrador", zona: null }).expect(200);
      await vendedor.patch(`properties/${id}`, { precio: 1 }).expect(200);
      await vendedor.delete(`properties/${id}`).expect(200);
      expect(await eventos(id)).toEqual(["property.created", "property.estado_changed"]);
    });

    it("el inventario administrativo queda privado y sin faltantes", async () => {
      const res = await admin.post("properties", minimo({ administrationOnly: true, estado: "disponible" })).expect(201);
      expect(res.body.property.estado).toBe("privado");
      expect((await admin.get(`properties/${res.body.property.id}`)).body.property.faltantes).toEqual([]);
    });
  });

  describe("responsable", () => {
    it("el admin carga a nombre de un vendedor activo", async () => {
      const res = await admin.post("properties", minimo({ user_id: a.agente.id })).expect(201);
      expect(res.body.property.userId).toBe(a.agente.id);
    });

    it("no se puede asignar a community, a un inactivo ni a otra inmobiliaria", async () => {
      for (const id of [community.id, inactivo.id, b.agente.id]) {
        const res = await admin.post("properties", minimo({ user_id: id })).expect(400);
        expect(res.body.error.details[0].field).toBe("user_id");
      }
    });

    it("el vendedor no carga ni pasa propiedades a otro", async () => {
      await vendedor.post("properties", minimo({ user_id: a.admin.id })).expect(403);
      const id = (await vendedor.post("properties", minimo({ user_id: a.agente.id })).expect(201)).body.property.id;
      await vendedor.patch(`properties/${id}`, { user_id: a.admin.id }).expect(403);
      await admin.patch(`properties/${id}`, { user_id: a.admin.id }).expect(200);
    });
  });

  describe("datos internos y roles", () => {
    let id: string;
    beforeAll(async () => {
      id = (
        await vendedor
          .post("properties", completa(minimo({ estado: "disponible", garantia: "especial", datos_internos: { llaves: "encargado", visitas: "Lunes", garantia_detalle: "Dos garantías propietarias" } })))
          .expect(201)
      ).body.property.id;
    });

    it("admin y vendedores los ven en el detalle", async () => {
      expect((await admin.get(`properties/${id}`)).body.property.datosInternos).toMatchObject({
        llaves: "encargado",
        garantiaDetalle: "Dos garantías propietarias"
      });
    });

    it("community no los recibe ni se le informan como faltantes, y no puede escribir", async () => {
      const p = (await comm.get(`properties/${id}`).expect(200)).body.property;
      expect(p.datosInternos).toBeUndefined();
      expect(p.faltantes).toEqual([]);
      const borrador = (await vendedor.post("properties", minimo()).expect(201)).body.property.id;
      const f = (await comm.get(`properties/${borrador}`).expect(200)).body.property.faltantes;
      expect(f).not.toContain("llaves");
      expect(f).not.toContain("visitas");
      await comm.patch(`properties/${id}`, { datos_internos: { visitas: "No" } }).expect(403);
    });

    it("otra inmobiliaria no ve la propiedad", async () => {
      await adminB.get(`properties/${id}`).expect(404);
    });

    it("el export no trae datos internos ni borradores", async () => {
      const ficha = (await request(app).get(`/v1/export/properties/${id}`).set("x-api-key", keyA).expect(200)).body.property;
      expect(ficha.garantia).toBe("especial");
      expect(ficha.ambientesLista).toEqual(["Cocina"]);
      const texto = JSON.stringify(ficha);
      expect(texto).not.toContain("encargado");
      expect(texto).not.toContain("Dos garantías");
      const borrador = (await vendedor.post("properties", minimo({ titulo: "Borrador oculto" })).expect(201)).body.property.id;
      await request(app).get(`/v1/export/properties/${borrador}`).set("x-api-key", keyA).expect(404);
      const lista = (await request(app).get("/v1/export/properties?limit=100").set("x-api-key", keyA).expect(200)).body.data;
      expect(lista.map((p: { id: string }) => p.id)).not.toContain(borrador);
      await request(app).get("/v1/export/properties?estado=borrador").set("x-api-key", keyA).expect(400);
    });
  });

  describe("tipos y filtros", () => {
    it("monoambiente se guarda como departamento con 0 dormitorios y se filtra igual", async () => {
      const res = await vendedor.post("properties", minimo({ tipo: "monoambiente", titulo: "Mono filtro" })).expect(201);
      expect([res.body.property.tipo, res.body.property.dormitorios]).toEqual(["departamento", 0]);
      const casa = await vendedor.post("properties", minimo({ tipo: "casa", dormitorios: 0, titulo: "Casa cero" })).expect(201);
      const porTipo = (await vendedor.get("properties?tipo=monoambiente&limit=100").expect(200)).body.data.map((p: { id: string }) => p.id);
      expect(porTipo).toContain(res.body.property.id);
      expect(porTipo).not.toContain(casa.body.property.id);
      const porDorm = (await vendedor.get("properties?dormitorios=0&limit=100").expect(200)).body.data.map((p: { id: string }) => p.id);
      expect(porDorm).toContain(res.body.property.id);
      expect(porDorm).not.toContain(casa.body.property.id);
    });

    it("acepta Quinta y las opciones nuevas", async () => {
      const res = await vendedor
        .post("properties", minimo({ tipo: "quinta", ajuste: "semestral", indice_ajuste: "casa_propia", amoblado: "semiamoblado", mascotas: "a_convenir", plazo_contrato: "a_convenir", comodidades: ["Pileta", "Pileta"] }))
        .expect(201);
      expect(res.body.property).toMatchObject({ tipo: "quinta", ajuste: "semestral", amoblado: "semiamoblado", comodidades: ["Pileta"] });
      await vendedor.post("properties", minimo({ comodidades: ["Helipuerto"] })).expect(400);
    });
  });

  describe("Alquileres", () => {
    it("activar un contrato no publica un borrador y republicar exige completitud", async () => {
      const propertyId = (await admin.post("properties", minimo({ titulo: "Borrador alquilado" })).expect(201)).body.property.id;
      const owner = (await admin.post("clients", { nombre: "Dueña FU", roles: ["propietario"] }).expect(201)).body.person.id;
      const renter = (await admin.post("clients", { nombre: "Inquilino FU", email: "inq@fu-api.test", roles: ["inquilino"] }).expect(201)).body.person.id;
      const dia = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      const contrato = (
        await admin
          .post("rental-contracts", {
            property_id: propertyId, owner_person_id: owner, tenant_person_id: renter,
            start_date: dia(-30), end_date: dia(300), monthly_rent: "300000.00", currency: "ARS", due_day: 10
          })
          .expect(201)
      ).body.contract.id;
      await admin.post(`rental-contracts/${contrato}/activate`, { note: "Firmado" }).expect(200);
      expect((await adminDb().property.findUniqueOrThrow({ where: { id: propertyId } })).estado).toBe("borrador");

      await adminDb().rentalContract.update({ where: { id: contrato }, data: { status: "finalizado", closedAt: new Date() } });
      const res = await admin.post(`rental-contracts/${contrato}/republicar`).expect(422);
      expect(res.body.error.code).toBe("INCOMPLETE");
      expect((await adminDb().property.findUniqueOrThrow({ where: { id: propertyId } })).estado).toBe("borrador");

      const { titulo: _t, operacion: _o, tipo: _ti, precio: _p, estado: _e, ...resto } = completa(minimo());
      await admin.patch(`properties/${propertyId}`, resto).expect(200);
      await admin.post(`rental-contracts/${contrato}/republicar`).expect(204);
      expect((await adminDb().property.findUniqueOrThrow({ where: { id: propertyId } })).estado).toBe("disponible");
    });
  });
});
