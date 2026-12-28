import { vi } from "vitest";

type Remota = { id: string; name: string; language: string; category: string; status: string; rejected_reason?: string; components: Record<string, unknown>[] };
type Pedido = { method: string; path: string; cuenta: string | null; body?: Record<string, unknown> };

/** Zernio y Meta en memoria: una lista de plantillas por cuenta. Lo que no va a Zernio sigue de largo. */
export function simularMeta() {
  const cuentas = new Map<string, Remota[]>(), pedidos: Pedido[] = [];
  const estado = { fallar: null as null | { status: number; body: object } };
  let id = 1000;
  const de = (cuenta: string) => cuentas.get(cuenta) ?? cuentas.set(cuenta, []).get(cuenta)!;
  const real = globalThis.fetch;
  // Meta devuelve los tipos en mayúscula.
  const comoMeta = (c: Record<string, unknown>[]) => c.map((x) => ({ ...x, type: String(x.type).toUpperCase() }));
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    if (u.host !== "zernio.com") return real(url, init);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    const path = u.pathname.replace("/api/v1", ""), method = init.method ?? "GET", cuenta = u.searchParams.get("accountId") ?? (body?.accountId as string | undefined) ?? null;
    pedidos.push({ method, path, cuenta, body });
    const json = (v: object, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (estado.fallar) return json(estado.fallar.body, estado.fallar.status);
    if (path.endsWith("/messages")) return json({ success: true, data: { messageId: `wamid.${++id}` } });
    const lista = de(cuenta!), nombre = decodeURIComponent(path.split("/").at(-1)!);
    if (path === "/whatsapp/templates" && method === "GET") return json({ success: true, templates: lista.map(({ rejected_reason: _, ...t }) => t) });
    if (path === "/whatsapp/templates") {
      const t = { id: String(++id), name: String(body!.name), language: String(body!.language), category: String(body!.category), status: "PENDING", components: comoMeta(body!.components as Record<string, unknown>[]) };
      lista.push(t);
      return json({ success: true, template: t });
    }
    if (path.startsWith("/whatsapp/templates/id/")) return json({ success: true, template: lista.find((t) => t.id === nombre) });
    const t = lista.find((x) => x.name === nombre && x.language === (u.searchParams.get("language") ?? body?.language));
    if (!t) return json({ error: "Template not found", code: "template_not_found" }, 404);
    if (method === "DELETE") { lista.splice(lista.indexOf(t), 1); return json({ success: true, scope: "language" }); }
    Object.assign(t, { components: comoMeta(body!.components as Record<string, unknown>[]), status: "PENDING", rejected_reason: undefined });
    return json({ success: true, template: t });
  });
  return { de, pedidos, estado, resolver: (cuenta: string, name: string, cambio: Partial<Remota>) => Object.assign(de(cuenta).find((t) => t.name === name)!, cambio) };
}
