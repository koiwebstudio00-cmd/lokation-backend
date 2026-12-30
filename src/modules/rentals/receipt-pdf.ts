import PDFDocument from "pdfkit";

/** Recibo de un cobro de alquiler, en una hoja A4. Solo dibuja: los datos llegan completos. */
export type ReceiptPerson = { nombre: string; dni?: string | null; cuit?: string | null };
export type ReceiptData = {
  pagador: ReceiptPerson; inquilino: ReceiptPerson; propietario: string | null; propiedad: string; direccion: string;
  detalle: { concepto: string; periodo: string; importe: string; saldo: string }[];
};
export type ReceiptIssuer = {
  nombre: string; razon_social?: string | null; cuit?: string | null; direccion?: string | null; ciudad?: string | null;
  telefono?: string | null; email?: string | null;
};
export type Receipt = {
  number: string; issuer: ReceiptIssuer; data: ReceiptData; currency: "ARS" | "USD"; amount: string; paidAt: Date; method: string;
  reference: string | null; issuedAt: Date; issuedBy: string; revisedAt: Date | null; voidedAt: Date | null;
  /** PNG de la inmobiliaria. Sin logo va el de Cubiko. */
  logo: Buffer | null;
};

const UNITS = ["cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece", "catorce", "quince",
  "dieciséis", "diecisiete", "dieciocho", "diecinueve", "veinte", "veintiuno", "veintidós", "veintitrés", "veinticuatro", "veinticinco", "veintiséis",
  "veintisiete", "veintiocho", "veintinueve"];
const TENS = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
const HUNDREDS = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos", "ochocientos", "novecientos"];

/** Hasta 999. `short`: «un» y «veintiún», como van antes de mil y de millones. */
function hundreds(n: number, short: boolean): string {
  if (n === 100) return "cien";
  if (n > 100) return [HUNDREDS[Math.floor(n / 100)], n % 100 ? hundreds(n % 100, short) : ""].filter(Boolean).join(" ");
  const text = n < 30 ? UNITS[n]! : TENS[Math.floor(n / 10)]! + (n % 10 ? ` y ${UNITS[n % 10]}` : "");
  return short ? text.replace("veintiuno", "veintiún").replace(/uno$/, "un") : text;
}
function thousands(n: number, short: boolean): string {
  const high = Math.floor(n / 1000), low = n % 1000;
  return [high === 1 ? "mil" : high ? `${hundreds(high, true)} mil` : "", low || !high ? hundreds(low, short) : ""].filter(Boolean).join(" ");
}
/** «385000.50» → «trescientos ochenta y cinco mil con 50/100». Hasta 999.999.999.999. */
export function amountInWords(amount: string) {
  const [whole, cents = ""] = amount.split(".");
  const n = Number(whole), high = Math.floor(n / 1_000_000), low = n % 1_000_000;
  const words = [high === 1 ? "un millón" : high ? `${thousands(high, true)} millones` : "", low || !high ? thousands(low, false) : ""].filter(Boolean).join(" ");
  return `${words} con ${cents.padEnd(2, "0")}/100`;
}

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const longDay = (d: Date) => `${d.getUTCDate()} de ${MONTHS[d.getUTCMonth()]} de ${d.getUTCFullYear()}`;
const localDay = (d: Date) => new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Tucuman", day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
const money = (currency: string, amount: string) =>
  `${currency === "USD" ? "US$" : "$"} ${new Intl.NumberFormat("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(amount))}`;
const month = (period: string) => period.split("-").reverse().join("/");
export const formatCuit = (cuit: string) => cuit.replace(/^(\d{2})(\d{8})(\d)$/, "$1-$2-$3");
const dni = (value: string) => (/^\d{7,8}$/.test(value.replace(/\D/g, "")) ? new Intl.NumberFormat("es-AR").format(Number(value.replace(/\D/g, ""))) : value);
const documentOf = (p: ReceiptPerson) => (p.cuit ? `CUIT ${formatCuit(p.cuit)}` : p.dni ? `DNI ${dni(p.dni)}` : "");

/** La letra del PDF cubre el español y el resto de Europa occidental; a lo demás se le quita el acento o se omite. */
const latin = (text: string) => text.normalize("NFC").replace(/[^\n\x20-\x7e\xa0-\xff–—‘’“”…•€]/gu, (c) => c.normalize("NFD").replace(/[^\x20-\x7e]/gu, ""));

// Símbolo de Cubiko, el mismo del panel (components/logo.tsx).
function cubiko(doc: PDFKit.PDFDocument, x: number, y: number, size: number) {
  const orange = "#ff5a00";
  doc.save().translate(x, y).scale(size / 100).lineJoin("round").lineCap("round");
  doc.path("M29 82H21C13 82 8 76 8 68V47C8 43 9 40 12 37L46 7C48 5 51 5 54 7L88 37C91 40 92 43 92 47V68C92 76 86 82 78 82H47L29 95V65C29 51 40 41 53 41H71")
    .lineWidth(9).stroke(orange);
  doc.path("M72 23V10H81V31").lineWidth(5).fillAndStroke(orange, orange);
  for (const cx of [48, 62, 76]) doc.circle(cx, 63, 4.5).fill(orange);
  doc.restore();
}

const INK = "#1c1917", SOFT = "#57534e", LINE = "#d6d3d1", RED = "#b91c1c";
const LEFT = 48, RIGHT = 595.28 - 48, WIDTH = RIGHT - LEFT, BOTTOM = 841.89 - 48;

export function receiptPdf(r: Receipt): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 48, lang: "es-AR", info: { Title: `Recibo N.º ${r.number}`, Author: r.issuer.nombre } });
  const parts: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (part: Buffer) => parts.push(part)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
  });
  const write = (text: string, x: number, y: number, width: number, { size = 10, bold = false, color = INK, align = "left" as "left" | "right" | "center" } = {}) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color).text(latin(text), x, y, { width, align, lineGap: 2 });
    return doc.y;
  };
  const line = (y: number, color = LINE) => doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.75).stroke(color);
  /** Pasa de hoja si lo que sigue no entra. */
  const room = (y: number, height: number) => {
    if (y + height <= BOTTOM) return y;
    doc.addPage();
    return LEFT;
  };

  // ── Membrete ──
  const issuer = r.issuer;
  if (r.logo) doc.image(r.logo, LEFT, 48, { fit: [170, 56] });
  else cubiko(doc, LEFT, 48, 52);
  let left = 114;
  left = write(issuer.nombre, LEFT, left, 290, { size: 13, bold: true });
  for (const text of [
    [issuer.razon_social && issuer.razon_social !== issuer.nombre ? issuer.razon_social : "", issuer.cuit ? `CUIT ${formatCuit(issuer.cuit)}` : ""],
    [issuer.direccion, issuer.ciudad],
    [issuer.telefono, issuer.email],
  ].map((row) => row.filter(Boolean).join(" · "))) if (text) left = write(text, LEFT, left, 290, { size: 9, color: SOFT });

  let right = write("RECIBO", LEFT + 190, 50, WIDTH - 190, { size: 22, bold: true, align: "right" });
  right = write(`N.º ${r.number}`, LEFT + 190, right, WIDTH - 190, { size: 13, align: "right" });
  right = write([issuer.ciudad, longDay(r.paidAt)].filter(Boolean).join(", "), LEFT + 190, right + 4, WIDTH - 190, { size: 9, color: SOFT, align: "right" });
  let y = Math.max(left, right) + 10;
  line(y, INK);
  y += 16;

  if (r.voidedAt) {
    doc.rect(LEFT, y, WIDTH, 26).lineWidth(1).stroke(RED);
    write(`ANULADO el ${localDay(r.voidedAt)}. Este recibo no acredita un pago.`, LEFT, y + 8, WIDTH, { bold: true, color: RED, align: "center" });
    y += 42;
  }

  // ── Quién pagó y cuánto ──
  const row = (label: string, text: string, bold = false) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 11 : 10);
    y = room(y, doc.heightOfString(latin(text), { width: WIDTH - 130, lineGap: 2 }) + 6);
    const top = y;
    write(label, LEFT, top + (bold ? 1 : 0), 120, { color: SOFT });
    y = write(text, LEFT + 130, top, WIDTH - 130, { size: bold ? 11 : 10, bold }) + 6;
  };
  const { data } = r;
  row("Recibimos de", [data.pagador.nombre, documentOf(data.pagador)].filter(Boolean).join(" · "), true);
  row("La suma de", `${r.currency === "USD" ? "Dólares estadounidenses" : "Pesos"} ${amountInWords(r.amount)}`);
  row("Forma de pago", [r.method, r.reference].filter(Boolean).join(" · "));
  y += 6;

  // ── Qué se cobró ──
  const columns = [LEFT + 8, LEFT + 230, LEFT + 300, LEFT + 395] as const;
  const cells = (texts: [string, string, string, string], top: number, bold: boolean, color = INK) => Math.max(
    write(texts[0], columns[0], top, 215, { size: 9.5, bold, color }), write(texts[1], columns[1], top, 60, { size: 9.5, bold, color }),
    write(texts[2], columns[2], top, 90, { size: 9.5, bold, color, align: "right" }), write(texts[3], columns[3], top, WIDTH - 403, { size: 9.5, bold, color, align: "right" }));
  const tableHead = () => {
    doc.rect(LEFT, y, WIDTH, 22).fill("#f5f5f4");
    cells(["Concepto", "Período", "Queda por pagar", "Importe"], y + 6, true, SOFT);
    y += 28;
  };
  y = room(y, 80);
  tableHead();
  for (const item of data.detalle) {
    const name = item.concepto === "alquiler" ? "Alquiler" : item.concepto;
    doc.font("Helvetica").fontSize(9.5);
    const height = doc.heightOfString(latin(name), { width: 215, lineGap: 2 }) + 10;
    if (y + height > BOTTOM) { y = room(y, height); tableHead(); }
    const owed = Number(item.saldo) > 0;
    y = cells([name, month(item.periodo), owed ? money(r.currency, item.saldo) : "—", money(r.currency, item.importe)], y, false) + 4;
    line(y);
    y += 6;
  }
  y = room(y, 40);
  write("Total recibido", LEFT + 8, y + 4, 215, { size: 12, bold: true });
  write(money(r.currency, r.amount), LEFT + 230, y + 4, WIDTH - 238, { size: 14, bold: true, align: "right" });
  y += 40;

  // ── De qué alquiler ──
  row("Propiedad", [...new Set([data.propiedad, data.direccion].filter(Boolean))].join(" · "));
  if (data.inquilino.nombre !== data.pagador.nombre) row("Inquilino", [data.inquilino.nombre, documentOf(data.inquilino)].filter(Boolean).join(" · "));
  if (data.propietario) row("Por cuenta de", `${data.propietario} (propietario)`);

  // ── Firma ──
  y = room(y, 130) + 62;
  doc.moveTo(RIGHT - 210, y).lineTo(RIGHT, y).lineWidth(0.75).stroke(SOFT);
  write("Firma y aclaración", RIGHT - 210, y + 6, 210, { size: 9, color: SOFT, align: "center" });
  y += 36;
  write([`Emitido el ${localDay(r.issuedAt)} por ${r.issuedBy}.`, r.revisedAt ? `Corregido el ${localDay(r.revisedAt)}: reemplaza al entregado antes.` : "",
    "Documento no válido como factura."].filter(Boolean).join(" "), LEFT, y, WIDTH, { size: 8, color: SOFT });
  doc.end();
  return finished;
}
