import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { ApiError, SOPORTE_NO_GUARDA } from "../lib/errors.js";

export function notFoundHandler(_req: Request, res: Response) {
  res.status(404).json({
    error: { code: "NOT_FOUND", message: "El recurso no existe." }
  });
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  if (err instanceof ApiError) {
    res.status(err.status).json({
      error: { code: err.code, message: err.message, details: err.details }
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Datos inválidos.",
        details: err.issues.map((i) => ({
          field: i.path.join("."),
          message: i.message
        }))
      }
    });
    return;
  }

  // Cuerpo más grande que el límite de la ruta (por ejemplo, un comprobante de más de 10 MB).
  if (typeof err === "object" && err !== null && (err as { type?: string }).type === "entity.too.large") {
    res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "El archivo supera el tamaño permitido (10 MB)." } });
    return;
  }

  // Una escritura dentro de una transacción de solo lectura (sesión de soporte).
  if (err instanceof Error && /25006|read-only transaction/.test(err.message)) {
    res.status(403).json({ error: { code: "FORBIDDEN", message: SOPORTE_NO_GUARDA } });
    return;
  }

  // Nunca filtrar detalles internos.
  console.error(err);
  res.status(500).json({
    error: { code: "INTERNAL", message: "Error interno del servidor." }
  });
}
