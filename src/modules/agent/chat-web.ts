import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { runWithContext } from "../../lib/prisma.js";
import { ApiError } from "../../lib/errors.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { TIPOS_FILTRO } from "../../lib/property-opciones.js";
import { publishedSite } from "../public-site/routes.js";
import { byPublicSlug } from "../public-site/privacy.js";
import { countEvent } from "../public-site/metrics.js";
import { paginaChat, scriptChat } from "./chat-web-pagina.js";

export const chatWebRoutes = Router();
// Misma sesión y cola que el chat independiente. Sólo cambia la resolución del sitio.
const managed = new WeakMap<Request, Awaited<ReturnType<typeof publishedSite>>>();
chatWebRoutes.use(async (req, res, next) => {
  const match = req.path.match(/^\/public\/sites\/([a-z0-9][a-z0-9-]{1,48})\/chat\/(sesion|mensajes)$/);
  if (!match) return next();
  const site = await publishedSite(match[1]!);
  if (!site.public.martina) throw new ApiError("NOT_FOUND", "Chat no disponible.");
  managed.set(req, site);
  req.url = "/chat/" + site.id + "/" + match[2] + req.url.slice(req.path.length);
  next();
});
const screen = z
  .object({
    propiedad: z
      .string()
      .regex(/^[a-z0-9-]{1,200}$/)
      .optional(),
    op: z.enum(["venta", "alquiler"]).optional(),
    tipo: z.enum(TIPOS_FILTRO).optional(),
    moneda: z.enum(["USD", "ARS"]).optional(),
    dormitorios: z
      .string()
      .regex(/^\d{1,2}$/)
      .optional(),
    max: z
      .string()
      .regex(/^\d{1,12}$/)
      .optional()
  })
  .strict();
const ruta = "/chat/:tenant";
const uuid = z.string().uuid();
const worker = (tenantId: string) => ({ rol: "worker" as const, tenantId });
const hash = (texto: string) => createHash("sha256").update(texto).digest("hex");
const escritura = rateLimit({ windowMs: 60000, limit: 40, standardHeaders: "draft-7", legacyHeaders: false });
function tenantWeb(req: Request) {
  return uuid.parse(req.params.tenant);
}

chatWebRoutes.post("/integrations/chat-web", requireAuth, requireRole("admin"), async (req, res) => {
  const { activo } = z.object({ activo: z.boolean() }).strict().parse(req.body);
  const { tenantId, userId } = req.auth!;
  await runWithContext({ rol: "admin", tenantId, userId }, async (tx) => {
    const id = "web:" + tenantId;
    if (activo)
      await tx.channelAccount.upsert({
        where: { zernioAccountId: id },
        create: {
          tenantId: tenantId!,
          conectadaPor: userId,
          canal: "web",
          zernioAccountId: id,
          zernioProfileId: id,
          displayName: "Chat del sitio"
        },
        update: { estado: "activa", conectadaPor: userId, disconnectedAt: null }
      });
    else
      await tx.channelAccount.updateMany({
        where: { tenantId, canal: "web" },
        data: { estado: "desconectada", disconnectedAt: new Date() }
      });
  });
  res.json({ activo, ruta: "/v1/chat/" + tenantId });
});

async function cuentaWeb(tenant: string) {
  const c = await runWithContext(worker(tenant), (tx) =>
    tx.channelAccount.findFirst({
      where: { tenantId: tenant, canal: "web", estado: "activa" },
      select: { id: true, zernioAccountId: true, tenant: { select: { estado: true, agentEnabled: true } } }
    })
  );
  if (!c || c.tenant.estado !== "activo") throw new ApiError("NOT_FOUND", "Chat no disponible.");
  return c;
}
async function visitante(req: Request, tenant: string, cuenta: string) {
  const token = req.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (token) {
    const [v] = await runWithContext(
      worker(tenant),
      (tx) => tx.$queryRaw<{ hilo: string }[]>`SELECT hilo FROM martina_visitantes
      WHERE hash=${hash(token)} AND tenant_id=${tenant}::uuid AND cuenta_id=${cuenta}::uuid AND vence_at>now()
        AND (contexto IS NOT NULL)=${managed.has(req)}`
    );
    if (v) return v.hilo;
  }
  throw new ApiError("UNAUTHORIZED", "La sesión del chat expiró.");
}
chatWebRoutes.use(ruta, (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
chatWebRoutes.get(ruta, async (req, res) => {
  await cuentaWeb(tenantWeb(req));
  res.set(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  res.type("html").send(paginaChat.replace("{{cliente}}", "/v1/chat/" + tenantWeb(req) + "/cliente.js"));
});
chatWebRoutes.get(ruta + "/cliente.js", (req, res) => {
  tenantWeb(req);
  res.type("application/javascript").send(scriptChat);
});
chatWebRoutes.post(ruta + "/sesion", escritura, async (req, res) => {
  const tenant = tenantWeb(req),
    cuenta = await cuentaWeb(tenant);
  if (!cuenta.tenant.agentEnabled)
    throw new ApiError("CONFLICT", "La atención del chat está pausada.");
  const token = randomBytes(32).toString("hex");
  await runWithContext(worker(tenant), async (tx) => {
    await tx.$executeRaw`DELETE FROM martina_visitantes WHERE tenant_id=${tenant}::uuid AND vence_at<=now()`;
    await tx.$executeRaw`INSERT INTO martina_visitantes(hash,tenant_id,cuenta_id,hilo,contexto) VALUES(${hash(token)},${tenant}::uuid,${cuenta.id}::uuid,${randomUUID()}::uuid,${managed.has(req) ? "{}" : null}::jsonb)`;
  });
  res.status(201).json({ token });
});
chatWebRoutes.post(ruta + "/mensajes", escritura, async (req, res) => {
  const tenant = tenantWeb(req),
    cuenta = await cuentaWeb(tenant);
  const hilo = await visitante(req, tenant, cuenta.id);
  const { id, texto, contexto } = z
    .object({ id: uuid, contexto: screen.optional(), texto: z.string().trim().min(1).max(2000) })
    .strict()
    .parse(req.body);
  const site = managed.get(req);
  if (contexto && !site) throw new ApiError("VALIDATION_ERROR", "El contexto requiere un sitio publicado.");
  const clave = "web:" + hilo + ":" + id;
  // No retener una conexión de worker mientras se lee el catálogo público.
  // Validar el resultado solo para un alta, incluso si se retiró la ficha durante un reintento.
  const visible =
    !contexto?.propiedad ||
    !site ||
    (await runWithContext({ rol: "public", tenantId: tenant }, (p) =>
      p.property.findFirst({
        where: {
          tenantId: tenant,
          ...byPublicSlug(contexto.propiedad!, site.privacy),
          estado: "disponible",
          administrationOnly: false
        },
        select: { id: true }
      })
    ));
  const first = await runWithContext(worker(tenant), async (tx) => {
    const vigente = await tx.conversation.findFirst({
      where: {
        tenantId: tenant,
        channelAccountId: cuenta.id,
        providerConversationId: hilo,
        estado: { not: "cerrada" }
      },
      select: { estado: true }
    });
    if ((!vigente || vigente.estado === "bot") && !cuenta.tenant.agentEnabled)
      throw new ApiError("CONFLICT", "La atención del chat está pausada.");
    const payload = {
      id: clave,
      event: "message.received",
      account: { id: cuenta.zernioAccountId, platform: "web" },
      message: { platformMessageId: clave, conversationId: hilo, sender: { id: hilo }, text: texto }
    };
    const creada = await tx.channelWebhookEvent.createMany({
      data: [{ zernioEventId: clave, evento: "message.received", payload }],
      skipDuplicates: true
    });
    if (creada.count && site) {
      if (!visible) throw new ApiError("NOT_FOUND", "La propiedad ya no está disponible.");
      const [visitor] = await tx.$queryRaw<
        { started: boolean }[]
      >`SELECT contexto ? 'inicio' AS started FROM martina_visitantes WHERE tenant_id=${tenant}::uuid AND hilo=${hilo}::uuid FOR UPDATE`;
      await tx.$executeRaw`UPDATE martina_visitantes SET contexto=${JSON.stringify({ ...contexto, inicio: true })}::jsonb WHERE tenant_id=${tenant}::uuid AND hilo=${hilo}::uuid`;
      return !visitor?.started;
    }
    if (!creada.count) {
      const fila = await tx.channelWebhookEvent.findUniqueOrThrow({
        where: { zernioEventId: clave },
        select: { payload: true }
      });
      if ((fila.payload as typeof payload).message.text !== texto)
        throw new ApiError("CONFLICT", "La operación pertenece a otro mensaje.");
    }
  });
  if (first) await countEvent(tenant, "chat");
  res.status(202).json({ id });
});
chatWebRoutes.get(ruta + "/mensajes", async (req, res) => {
  const tenant = tenantWeb(req),
    cuenta = await cuentaWeb(tenant),
    hilo = await visitante(req, tenant, cuenta.id);
  const cursor = z
    .string()
    .regex(/^\d{1,18}$/)
    .default("0")
    .parse(req.query.desde);
  const rows = await runWithContext({ rol: "agent", tenantId: tenant }, (tx) =>
    tx.conversationMessage.findMany({
      where: {
        tenantId: tenant,
        id: { gt: BigInt(cursor) },
        conversation: { channelAccountId: cuenta.id, providerConversationId: hilo, canalRef: hilo },
        OR: [
          { rol: "lead" },
          { rol: "agente_ia", providerMessageId: { not: null } },
          { rol: "vendedor", estadoEnvio: { in: ["aceptado", "entregado", "leido"] } }
        ]
      },
      select: { id: true, rol: true, contenido: true },
      orderBy: { id: "asc" },
      take: 100
    })
  );
  res.json({ mensajes: rows.map((m) => ({ id: String(m.id), rol: m.rol, texto: m.contenido })) });
});
