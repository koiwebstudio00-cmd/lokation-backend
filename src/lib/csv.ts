// Archivos para Excel: punto y coma, por la coma decimal, y BOM, por los acentos.

/** Un texto que empieza como fórmula se guarda como texto: Excel la ejecutaría al abrir el archivo. */
function celda(valor: unknown) {
  const texto = valor == null ? "" : typeof valor === "object" ? JSON.stringify(valor) : String(valor);
  const seguro = /^[=+\-@\t\r]/.test(texto) && !/^-?[\d.,]+$/.test(texto) ? `'${texto}` : texto;
  return /[";\n\r]/.test(seguro) ? `"${seguro.replaceAll('"', '""')}"` : seguro;
}

export const csv = (encabezado: string[], filas: unknown[][]) =>
  "\uFEFF" + [encabezado, ...filas].map((fila) => fila.map(celda).join(";")).join("\r\n");
