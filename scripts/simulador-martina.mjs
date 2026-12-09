import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import { log, error } from "node:console";
import { setInterval, clearInterval } from "node:timers";
import { URLSearchParams } from "node:url";
import { revisarInventario } from "../src/modules/agent/busquedas.ts";
import { enviarNovedades } from "../src/modules/agent/oportunidades.worker.ts";
import { processHandoffsOnce } from "../src/modules/agent/handoff.worker.ts";

const origen = "http://127.0.0.1:56382";
const panel = "http://127.0.0.1:56381";
const acciones = {
  buscar: "Registrar búsqueda",
  alta: "Autorizar novedades",
  publicar: "Publicar casa con patio",
  humano: "Pedir vendedor",
  mensaje: "Enviar texto del lead",
  vencer: "Vencer asignación pendiente",
  baja: "Dar de baja avisos",
  nuevo: "Iniciar otro hilo",
};
const escapar = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

export async function simuladorLocal({
  db,
  equipo,
  ajeno,
  password,
  tenantId,
  cuenta,
  modelo,
  entrada,
  tool,
  texto,
  procesar,
  despacharRespuesta,
}) {
  const csrf = randomBytes(32).toString("hex");
  const instagram = await db.channelAccount.create({
    data: {
      tenantId,
      conectadaPor: equipo.admin.id,
      canal: "instagram",
      zernioProfileId: "test",
      zernioAccountId: "ig-" + randomUUID(),
    },
  });
  await db.channelAccount.create({
    data: {
      tenantId,
      conectadaPor: equipo.admin.id,
      canal: "web",
      zernioProfileId: "web:" + tenantId,
      zernioAccountId: "web:" + tenantId,
    },
  });
  const segundo = await db.user.create({
    data: {
      tenantId,
      rol: "agente",
      nombre: "Segundo vendedor",
      email: "segundo-" + randomUUID().slice(0, 8) + "@example.test",
      passwordHash: equipo.agente.passwordHash,
    },
  });
  const hilos = { whatsapp: randomUUID(), instagram: randomUUID() };
  let ocupado = false;
  async function avanzar() {
    await procesar();
    await revisarInventario();
    await enviarNovedades(tenantId);
    await despacharRespuesta();
  }
  async function actuar(form) {
    const canal = form.get("canal");
    const accion = form.get("accion");
    if (!Object.hasOwn(hilos, canal) || !Object.hasOwn(acciones, accion)) throw new Error("Acción inválida");
    const hilo = hilos[canal];
    if (accion === "nuevo") {
      hilos[canal] = randomUUID();
      return;
    }
    if (accion === "publicar") {
      await db.property.create({
        data: {
          tenantId,
          userId: equipo.agente.id,
          titulo: "Casa con patio " + randomUUID().slice(0, 5),
          tipo: "casa",
          operacion: "venta",
          precio: 91000,
          moneda: "USD",
          estado: "disponible",
          comodidades: ["patio"],
        },
      });
    } else if (accion === "vencer") {
      await db.handoff.updateMany({
        where: { tenantId, resultado: "pendiente", conversation: { providerConversationId: hilo } },
        data: { asignadoAt: new Date(Date.now() - 20 * 60000), venceAt: new Date(Date.now() - 1000) },
      });
      await processHandoffsOnce([tenantId]);
    } else {
      const id = randomUUID();
      const mensajes = {
        buscar: "Quiero comprar una casa con patio hasta 95000 USD",
        alta: "AVISARME",
        baja: "BAJA",
        humano: "Quiero hablar con un vendedor",
        mensaje: form.get("mensaje")?.trim(),
      };
      const mensaje = mensajes[accion];
      if (!mensaje || mensaje.length > 2000) throw new Error("Escribí un texto de hasta 2000 caracteres");
      let pasos;
      if (accion === "buscar") {
        const cambios = [
          ["operacion", "comprar", "comprar"],
          ["tipo_propiedad", ["casa"], "casa"],
          ["requisitos", ["patio"], "con patio"],
          ["presupuesto_max", 95000, "hasta 95000 USD"],
          ["moneda", "USD", "USD"],
        ].map(([campo, valor, cita]) => ({ campo, valor, cita, mensaje_proveedor_id: id }));
        pasos = [
          tool("registrar_ficha", { cambios, reacciones: [] }, "ficha"),
          texto("Guardé tu búsqueda de casa con patio. Si querés recibir novedades escribí AVISARME."),
        ];
      } else if (accion === "humano")
        pasos = [
          tool("derivar_a_vendedor", { motivo: "pedido_humano" }, "derivar"),
          texto("Derivación solicitada."),
        ];
      else
        pasos = [
          texto(
            accion === "alta"
              ? "Registré tu permiso para novedades."
              : accion === "baja"
                ? "Registré tu baja."
                : "Recibí tu mensaje de prueba.",
          ),
        ];
      if (accion !== "buscar")
        pasos.unshift(tool("registrar_ficha", { cambios: [], reacciones: [] }, "ficha"));
      modelo(pasos);
      await entrada(id, mensaje, canal === "instagram" ? instagram : cuenta, hilo);
    }
    await avanzar();
  }
  async function mostrar() {
    const chats = await db.conversation.findMany({
      where: { tenantId },
      include: { messages: { orderBy: { id: "asc" } }, vendedor: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    const usuarios = [
      ["Administrador", equipo.admin],
      ["Vendedor", equipo.agente],
      ["Segundo vendedor", segundo],
      ["Vendedor de otra inmobiliaria", ajeno.agente],
    ];
    return `<!doctype html><html lang="es"><meta charset="utf-8"><title>Simulador local de Martina</title><main><h1>Simulador local de Martina</h1>
    <p>Los canales y las respuestas del modelo son simulados. Los mensajes, las búsquedas, las asignaciones y los permisos pasan por la API y la base de prueba.</p>
    <h2>Panel inmobiliario</h2><a href="${panel}/ingresar">Ingresar al dashboard</a> · Abrí cada usuario en un perfil de navegador separado.
    <ul>${usuarios.map(([rol, u]) => `<li>${rol}: <code>${escapar(u.email)}</code></li>`).join("")}</ul><p>Clave local de ensayo: <code>${escapar(password)}</code></p>
    <p><a href="http://127.0.0.1:56380/v1/chat/${tenantId}">Abrir el chat web como visitante</a></p><h2>Actuar como lead</h2><form method="post"><input type="hidden" name="csrf" value="${csrf}">
    <label>Canal <select name="canal"><option>whatsapp</option><option>instagram</option></select></label>
    <label>Mensaje libre <input maxlength="2000" name="mensaje"></label><p>${Object.entries(acciones)
      .map(([v, l]) => `<button name="accion" value="${v}">${l}</button>`)
      .join(" ")}</p></form>
    <h2>Conversaciones</h2><a href="/">Actualizar historial</a>${chats
      .map(
        (c) => `<section><h3>${escapar(c.canal)} · ${escapar(c.estado)}</h3>
    <p>${escapar(c.vendedor?.email || "A cargo de Martina")} · <a href="${panel}/consultas/${c.leadId}/ficha">Abrir ficha en el dashboard</a></p><ol>${c.messages.map((m) => `<li>${escapar(m.rol)} · ${escapar(m.contenido)} ${escapar(m.estadoEnvio)}</li>`).join("")}</ol></section>`,
      )
      .join("")}</main></html>`;
  }
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      if (req.headers.host !== "127.0.0.1:56382" || req.url !== "/") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(await mostrar());
        return;
      }
      if (req.method !== "POST" || req.headers.origin !== origen) {
        res.writeHead(403).end();
        return;
      }
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 20000) {
          res.writeHead(413).end();
          return;
        }
      }
      const form = new URLSearchParams(body);
      if (form.get("csrf") !== csrf) {
        res.writeHead(403).end();
        return;
      }
      if (ocupado) {
        res.writeHead(409).end("Reintentá en un instante");
        return;
      }
      ocupado = true;
      try {
        await actuar(form);
      } finally {
        ocupado = false;
      }
      res.writeHead(303, { Location: "/" }).end();
    } catch (err) {
      error(err);
      res.writeHead(400).end("No se pudo completar la acción local. Revisá la terminal.");
    }
  });
  server.listen(56382, "127.0.0.1");
  await once(server, "listening");
  const timer = setInterval(async () => {
    if (ocupado) return;
    ocupado = true;
    try {
      modelo([
        tool("registrar_ficha", { cambios: [], reacciones: [] }, "ficha"),
        texto("Recibí tu consulta en el chat web de prueba."),
      ]);
      await avanzar();
    } catch (err) {
      error(err);
    } finally {
      ocupado = false;
    }
  }, 750);
  log("Simulador listo en " + origen + " · Dashboard " + panel);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  clearInterval(timer);
  await server[Symbol.asyncDispose]();
}
