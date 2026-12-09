import type { Server as HttpServer } from "node:http";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { Server, type Socket } from "socket.io";
import { Prisma } from "@prisma/client";
import { config } from "../../config.js";
import { runWithContext } from "../../lib/prisma.js";
import { sha256, type AccessClaims } from "../../lib/tokens.js";
import { validarSesionActiva } from "../../middleware/auth.js";

type Sesion = AccessClaims & { expira: number };
const interno = { rol: "worker" as const };

export async function emitirTicket(auth: AccessClaims, expira: number) {
  const ticket = randomBytes(32).toString("base64url");
  await runWithContext(interno, async tx => {
    await tx.$executeRaw`DELETE FROM bandeja_tickets WHERE vence_at <= now()`;
    await tx.$executeRaw`INSERT INTO bandeja_tickets(hash,sesion,vence_at)
      VALUES (${sha256(ticket)}, ${JSON.stringify({ ...auth, expira })}::jsonb, now()+interval '30 seconds')`;
  });
  return { ticket, url: new URL(config.BANDEJA_PUBLIC_URL ?? config.LOCAL_STORAGE_URL).origin };
}

async function consumirTicket(ticket: unknown) {
  if (typeof ticket !== "string" || !/^[\w-]{43}$/.test(ticket)) throw new Error("Ticket inválido");
  const [fila] = await runWithContext(interno, tx => tx.$queryRaw<{ sesion: Sesion }[]>`
    DELETE FROM bandeja_tickets WHERE hash=${sha256(ticket)} AND vence_at>now() RETURNING sesion`);
  if (!fila || fila.sesion.expira <= Date.now()) throw new Error("Ticket vencido");
  await validarSesionActiva(fila.sesion);
  return fila.sesion;
}

/** Cada réplica observa las versiones confirmadas de sus audiencias. Los datos del chat viajan por la API con RLS. */
export function conectarBandeja(http: HttpServer) {
  const origen = new URL(config.FRONT_URL).origin;
  const io = new Server(http, { path: "/bandeja/socket.io", transports: ["websocket"], serveClient: false,
    allowRequest: (req, done) => done(null, req.headers.origin === origen) });
  type Cliente = { sesion: Sesion; audiencia: string; version?: bigint; verificada: number };
  const clientes = new Map<Socket, Cliente>();
  io.use(async (socket, next) => {
    try { socket.data.sesion = await consumirTicket(socket.handshake.auth.ticket); next(); }
    catch { next(new Error("Sesión vencida")); }
  });
  let fin = false;
  let listener: Client | undefined;
  let escuchando = false;
  let reintento: NodeJS.Timeout | undefined;
  let pendiente: NodeJS.Timeout | undefined;
  let consultando = false;
  let hayCambios = false;

  // NOTIFY se entrega después del commit. La versión persistida permite agrupar
  // avisos y recuperar el estado aun si se perdió la conexión a PostgreSQL.
  function despertar() {
    if (fin || !clientes.size) return;
    hayCambios = true;
    if (consultando || pendiente) return;
    pendiente = setTimeout(() => {
      pendiente = undefined;
      void sincronizar();
    }, 20);
  }

  async function escuchar() {
    if (fin || listener || !clientes.size) return;
    const pg = new Client({ connectionString: config.BANDEJA_LISTEN_URL ?? config.DATABASE_URL, connectionTimeoutMillis: 5000 });
    listener = pg;
    function reconectar() {
      if (listener !== pg || fin) return;
      listener = undefined;
      escuchando = false;
      void pg.end().catch(() => {});
      reintento = setTimeout(() => { reintento = undefined; void escuchar(); }, 2000);
      reintento.unref();
    }
    pg.on("error", reconectar);
    pg.once("end", reconectar);
    pg.on("notification", despertar);
    try {
      await pg.connect();
      await pg.query("LISTEN cubiko_bandeja");
      if (fin || listener !== pg) return;
      escuchando = true;
      despertar();
    } catch {
      reconectar();
    }
  }

  io.on("connection", socket => {
    const sesion: Sesion = socket.data.sesion;
    clientes.set(socket, { sesion, audiencia: sesion.rol === "admin" ? "admin" : sesion.userId, verificada: Date.now() });
    socket.on("disconnect", () => clientes.delete(socket));
    if (!reintento) void escuchar();
    despertar();
  });

  async function sincronizar() {
    if (fin || !clientes.size) return;
    consultando = true;
    hayCambios = false;
    try {
      const audiencias = new Map<string, Prisma.Sql>();
      for (const { sesion, audiencia } of clientes.values()) {
        audiencias.set(sesion.tenantId + audiencia, Prisma.sql`(${sesion.tenantId}::uuid,${audiencia})`);
      }
      const versiones = await runWithContext(interno, tx => tx.$queryRaw<{ tenant_id: string; audiencia: string; version: bigint }[]>`
        SELECT tenant_id,audiencia,version FROM bandeja_versiones
        WHERE (tenant_id,audiencia) IN (${Prisma.join([...audiencias.values()])})`);
      const porAudiencia = new Map(versiones.map(v => [v.tenant_id + v.audiencia, v.version]));
      await Promise.all([...clientes].map(async ([socket, c]) => {
        if (c.sesion.expira <= Date.now()) return socket.disconnect(true);
        const actual = porAudiencia.get(c.sesion.tenantId + c.audiencia) ?? 0n;
        if (Date.now() - c.verificada >= 15000 || actual !== c.version) {
          try { await validarSesionActiva(c.sesion); } catch { return socket.disconnect(true); }
          c.verificada = Date.now();
        }
        if (actual !== c.version) {
          c.version = actual;
          socket.emit("bandeja.actualizada", { version: String(actual) });
        }
      }));
    } catch { /* El pulso recupera cambios si la base estuvo fuera de servicio. */ }
    finally {
      consultando = false;
      if (hayCambios) despertar();
    }
  }

  let ultimaRevision = Date.now();
  const timer = setInterval(() => {
    if (!escuchando || Date.now() - ultimaRevision >= 15000) {
      ultimaRevision = Date.now();
      despertar();
    }
  }, 500);
  timer.unref();
  http.once("close", () => {
    fin = true;
    clearInterval(timer);
    clearTimeout(pendiente);
    clearTimeout(reintento);
    void listener?.end().catch(() => {});
  });
  return io;
}
