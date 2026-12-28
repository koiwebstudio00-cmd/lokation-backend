import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { config } from "../config.js";

const LIMIT = 5 * 1024 * 1024;

// Direcciones que no son de internet: el servidor no las consulta por pedido de nadie.
const internal = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) internal.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) internal.addSubnet(net, bits, "ipv6");

export function isInternalAddress(address: string) {
  const family = isIP(address);
  return !family || internal.check(address, family === 6 ? "ipv6" : "ipv4");
}

/**
 * Descarga una imagen publicada en otra web, como un logo cargado por dirección.
 * No sigue redirecciones ni llega a la red interna; en desarrollo se permite,
 * porque ahí la web corre en la misma computadora.
 */
export function fetchRemoteImage(address: string): Promise<Buffer> {
  const url = new URL(address);
  const allowed = (ip: string) => config.NODE_ENV === "development" || !isInternalAddress(ip);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    if (!["http:", "https:"].includes(url.protocol) || (isIP(host) && !allowed(host))) return reject(new Error("Dirección no permitida"));
    // Se revisa la dirección ya resuelta, que es a la que se conecta.
    const safeLookup: typeof lookup = ((name: string, options: { all?: boolean }, done: (error: Error | null, address?: unknown, family?: number) => void) =>
      lookup(name, { ...options, all: true }, (error, found) => {
        if (error) return done(error);
        if (!found.length || found.some((f) => !allowed(f.address))) return done(new Error("Dirección no permitida"));
        if (options.all) done(null, found);
        else done(null, found[0]!.address, found[0]!.family);
      })) as typeof lookup;
    const request = (url.protocol === "https:" ? https : http).get(url, { lookup: safeLookup, signal: AbortSignal.timeout(5000), headers: { accept: "image/*" } }, (response) => {
      if (response.statusCode !== 200) return void request.destroy(new Error(`Respuesta ${response.statusCode}`));
      const parts: Buffer[] = [];
      let size = 0;
      response.on("data", (part: Buffer) => {
        size += part.length;
        if (size > LIMIT) request.destroy(new Error("Imagen demasiado grande"));
        else parts.push(part);
      }).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
    }).on("error", reject);
  });
}
