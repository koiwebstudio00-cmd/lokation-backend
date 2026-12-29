import { webPhotos, webRows } from "../prisma/demo-inmobiliaria/web-listings.js";
import { prepararWeb } from "../prisma/demo-inmobiliaria/web.js";
import assert from "node:assert/strict";
import dotenv from "dotenv";
import { config } from "../src/config.js";
import { hashPassword } from "../src/lib/passwords.js";
import type { Tx } from "../src/lib/prisma.js";
import { publicUrl } from "../src/lib/storage.js";
import { faltantes } from "../src/modules/properties/completitud.js";
import { recordActivity } from "../src/modules/rentals/activity.js";
import { admin, channels, contacts, documents, domain, id, listings, parties, propertyRows,
  relative, slug, staffId, states, taskDescriptions, taskStates, taskTitles, team, tenantId } from "../prisma/demo-inmobiliaria/fixtures.js";
import { installAssets, readAssets, type Assets } from "../prisma/demo-inmobiliaria/media.js";
import { cargarCasosCRM } from "../prisma/demo-inmobiliaria/crm.js";
import { localOwner } from "../prisma/demo-inmobiliaria/local.js";

dotenv.config({ path: ".env.mirador.local" });
const db = localOwner();

async function staff(tx: Tx) {
  for (const [alias, nombre, rol] of team) {
    const userId = staffId(alias);
    const email = alias + "@" + domain;
    if (await tx.user.findUnique({ where: { id: userId, tenantId, email, rol } })) continue;
    const password = process.env.DEMO_INMOBILIARIA_PASSWORD;
    assert(password && password.length >= 12, "Definí DEMO_INMOBILIARIA_PASSWORD (12 caracteres o más) para crear el equipo.");
    await tx.user.create({ data: { id: userId, tenantId, email, rol, nombre, passwordHash: await hashPassword(password) } });
  }
}

async function properties(tx: Tx, base: Date, assets: Assets) {
  for (const [i, property] of propertyRows(base).entries()) {
    const {code} = listings[i]!;
    const propertyId = id(code);
    const internal = { propertyId, tenantId, llaves: i < 3 ? "inquilino" as const : "oficina" as const,
      visitas: i < 3 ? "Coordinar con la persona inquilina y el responsable." : "Solicitar turno al vendedor con un día de anticipación." };
    const missing = faltantes({ ...property, datosInternos: internal });
    assert.deepEqual(missing, [], code);
    await tx.property.upsert({ where: { id: propertyId, tenantId, slug: property.slug }, create: property, update: {} });
    await tx.propertyDatosInternos.upsert({ where: { propertyId, tenantId }, create: internal, update: {} });
    const asset = assets.find(a => a.file === code.toLowerCase() + ".webp")!;
    const row = { id: id("image/" + code), tenantId, propertyId, storageKey: asset.key,
      url: publicUrl(asset.key), esPortada: true, orden: 0 };
    await tx.propertyImage.upsert({ where: { id: row.id, tenantId, propertyId, storageKey: row.storageKey }, create: row, update: {} });
  }
}

async function catalog(tx:Tx,base:Date,assets:Assets) {
  const photos=webPhotos(assets);
  for (const property of webRows(base)) {
    const propertyId=property.id!;
    const internal={propertyId,tenantId,llaves:"oficina" as const,visitas:"Solicitar turno al vendedor."};
    assert.deepEqual(faltantes({...property,datosInternos:internal}),[],property.slug);
    await tx.property.upsert({where:{id:propertyId,tenantId,slug:property.slug},create:property,update:{}});
    await tx.propertyDatosInternos.upsert({where:{propertyId,tenantId},create:internal,update:{}});
    const existing=await tx.propertyImage.findMany({where:{tenantId,propertyId}});
    const expected=photos.filter(p=>p.propertyId===propertyId);
    if (existing.some(img=>!expected.some(p=>p.imageId===img.id && p.key===img.storageKey &&
        p.orden===img.orden && img.esPortada===(p.orden===0)))) {
      throw new Error("Se encontraron fotos personalizadas en "+property.slug+". Se conserva la galería.");
    }
    for(const {imageId,key,orden} of expected) {
      await tx.propertyImage.upsert({where:{id:imageId,tenantId,propertyId,storageKey:key},update:{},
        create:{id:imageId,tenantId,propertyId,storageKey:key,url:publicUrl(key),esPortada:orden===0,orden,createdAt:property.createdAt}});
    }
  }
  await installAssets(photos);
}

async function rentals(tx: Tx, base: Date) {
  for (const [i, [owner, renter, start, end]] of parties.entries()) {
    const {code, precio: rent} = listings[i]!;
    const propertyId = id(code);
    const contractId = id("contract/" + code);
    for (const [role, nombre] of [["propietario",owner], ["inquilino",renter]] as const) {
      const personId = id(code + "/" + role);
      const email = role + "." + code.toLowerCase() + "@" + domain;
      await tx.rentalPerson.upsert({ where: { id: personId, tenantId, email }, update: {}, create: {
        id: personId, tenantId, nombre, email, roles: [role], createdById: admin,
        telefono: "+54 381 000 " + String(1100 + i * 2 + Number(role === "inquilino")),
        createdAt: relative(base,start-3), updatedAt: relative(base,start-3)
      } });
      await tx.fic_profiles.upsert({ where: { person_id: personId, tenant_id: tenantId }, update: {},
        create: { person_id: personId, tenant_id: tenantId, same_phone: true } });
    }
    if (await tx.rentalContract.findUnique({ where: { id: contractId, tenantId, propertyId } })) continue;
    const startDate = relative(base,start), endDate = relative(base,end);
    await tx.rentalContract.create({ data: { id: contractId, tenantId, propertyId, createdById: admin,
      ownerPersonId: id(code + "/propietario"), tenantPersonId: id(code + "/inquilino"), startDate, endDate,
      monthlyRent: rent, currency: "ARS", dueDay: 10, createdAt: relative(base,start-2) } });
    // Depósito y moneda están en la migración de Alquileres y aún no en el modelo generado.
    await tx.$executeRaw`UPDATE rental_contracts SET deposit = ${rent}, deposit_currency = 'ARS', status = 'vigente'
      WHERE id = ${contractId}::uuid AND tenant_id = ${tenantId}::uuid`;
    const activity = [["contrato.creado", start-2], ["contrato.activado", start]] as [string,number][];
    if (end < 0) {
      await tx.rentalContract.update({ where: { id: contractId, tenantId }, data: { status: "finalizado", closedAt: endDate } });
      await recordActivity(tx, { contractId, propertyId, action: "propiedad.republicada", summary: "Volvió a publicar la propiedad tras la entrega de llaves." });
      activity.push(["contrato.finalizado", end], ["propiedad.republicada", end+1]);
    }
    // Fechar únicamente los eventos del contrato que se acaba de crear en esta transacción.
    for (const [action, day] of activity) {
      const { count } = await tx.rentalActivity.updateMany({ where: { tenantId, contractId, action }, data: { createdAt: relative(base,day,15) } });
      assert.equal(count, 1, code + " " + action);
    }
  }
}

async function crm(tx: Tx, base: Date) {
  for (const [c, canal] of channels.entries()) {
    for (const [s, estado] of states.entries()) {
      const [nombre, code, age, mensaje, nota] = contacts[c]![s]!;
      const listing = listings.find(property => property.code === code)!;
      const actorId = staffId(listing.seller);
      const leadId = id(canal + "/" + estado);
      const createdAt = relative(base,-age,13);
      const takenAt = relative(base,-age+1,13);
      const attended = estado !== "nueva";
      const closed = estado === "ganada" || estado === "perdida";
      const noteAt = relative(base, -age + (attended ? 1 : 0), 17);
      const last = closed ? relative(base,-age+4,18) : noteAt;
      await tx.lead.upsert({ where: { id: leadId, tenantId, canal }, update: {}, create: {
        id: leadId, tenantId, canal, canalRef: ["instagram","whatsapp"].includes(canal) ? "mirador-" + leadId : null,
        propertyId: id(code), assignedTo: actorId, nombre, estado, mensaje, clasificacion: "potencial",
        email: canal + "." + estado + "@" + domain, telefono: "+54 381 000 " + String(1200 + c*4+s),
        createdAt, updatedAt: last, etapaDesde: closed ? last : attended ? takenAt : createdAt, ...(attended && { tomadoPor: actorId, tomadoAt: takenAt, tomadoOrigen: "panel" })
      } });
      const noteId = id(leadId + "/note");
      await tx.leadNote.upsert({ where: { id: noteId, tenantId, leadId }, update: {},
        create: { id: noteId, tenantId, leadId, userId: actorId, origen: "humano", nota, createdAt: closed ? last : noteAt } });
      if (attended) {
        const event = { id: id(leadId + "/contact"), tenantId, leadId, actorId, fromState: "nueva", toState: "en_contacto", createdAt: takenAt } as const;
        await tx.leadStatusHistory.upsert({ where: { id: event.id, tenantId, leadId }, create: event, update: {} });
      }
      if (closed) {
        const event = { id: id(leadId + "/close"), tenantId, leadId, actorId, fromState: "en_contacto",
          toState: estado, createdAt: last, note: nota,
          operation: estado === "ganada" ? listing.operacion : null,
          reason: estado === "perdida" ? ["presupuesto","eligio_otra","presupuesto","no_califica"][c] : null } as const;
        await tx.leadStatusHistory.upsert({ where: { id: event.id, tenantId, leadId }, create: event, update: {} });
      }
    }
  }
}

async function workspace(tx: Tx, base: Date, assets: Assets) {
  for (const [i, [alias]] of team.entries()) {
    for (const [j,status] of taskStates.entries()) {
      const taskId = id(alias + "/" + status);
      const data = { id: taskId, tenantId, title: taskTitles[i]![j]!, description: taskDescriptions[i]![j]!,
        createdById: admin, assignedToId: staffId(alias), priority: ["normal","alta","normal","baja"][j], status,
        createdAt: relative(base,-10), updatedAt: relative(base,-1), dueDate: relative(base,[5,2,-3,-4][j]!) };
      const visita = alias === "ventas.b" && status === "pendiente";
      const neutra = { title: "Coordinar visita", description: "" };
      const tarea = await tx.teamTask.upsert({ where: { id: taskId, tenantId },
        create: { ...data, ...(visita && neutra) }, update: {} });
      if (visita && tarea.assignedToId === data.assignedToId) {
        // Actualizar sólo el texto original de la demo anterior, nunca ediciones de usuarios.
        if (tarea.title === data.title && tarea.description === data.description) {
          await tx.teamTask.update({ where: { id: taskId, tenantId }, data: { ...neutra, updatedAt: tarea.updatedAt } });
        } else if (tarea.title !== neutra.title || tarea.description) continue;
        const leadId = id("crm/CRM-04");
        if (await tx.lead.count({ where: { tenantId, id: leadId, assignedTo: tarea.assignedToId } }))
          await tx.tareaConsulta.createMany({ data: [{ tenantId, taskId, leadId }], skipDuplicates: true });
      }
    }
  }
  for (const [name,accessMode,title,file] of documents) {
    const folderId = id("folder/" + file);
    const grants = accessMode === "selected" ? [
      { userId: staffId("ventas.a"), permission: "edit" }, { userId: staffId("ventas.b"), permission: "read" }
    ] : [];
    await tx.vaultFolder.upsert({ where: { id: folderId, tenantId }, update: {}, create: {
      id: folderId, tenantId, name, accessMode, teamPermission: "read", grants,
      parentId: accessMode === "inherit" ? id("folder/guia-publicaciones.pdf") : null
    } });
    const asset = assets.find(a => a.file === file)!;
    await tx.rentalDocument.upsert({ where: { id: id(file), tenantId, storageKey: asset.key }, update: {}, create: {
      id: id(file), tenantId, folderId, title, kind: "otro", visibility: "interna", accessMode: "inherit",
      uploadedById: admin, storageKey: asset.key, originalName: file, size: asset.bytes.length, mimeType: "application/pdf"
    } });
  }
  for (const [tipo, who, titulo, descripcion, page, day] of [
    ["sugerencia",4,"Sumar portada vertical","Nos serviría previsualizar el recorte vertical de cada propiedad antes de publicar en redes.","/propiedades",-6],
    ["error",2,"Miniatura girada en la galería","En la ficha de Marcos Paz la miniatura aparecía rotada. Corregimos la orientación y comprobamos la portada en el panel.","/mis-propiedades",-11],
    ["problema",1,"Identificar el acta de entrega","Al buscar el acta de Barrio Sur necesito distinguirla del inventario sin abrir ambos archivos.","/archivos",-2]
  ] as const) {
    const [alias,autorNombre,rol] = team[who];
    const autorId = staffId(alias);
    await tx.$executeRaw`SELECT set_config('app.user_id', ${autorId}, true), set_config('app.rol', ${rol}, true)`;
    await tx.feedbackItem.upsert({ where: { id: id(tipo), tenantId, autorId }, update: {}, create: {
      id: id(tipo), tenantId, autorId, autorNombre, tipo, titulo, descripcion, urlContexto: page,
      estado: tipo === "error" ? "resuelta" : "nuevo", createdAt: relative(base,day), updatedAt: relative(base,day+1)
    } });
  }
}

try {
  const assets = await readAssets();
  const result = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${slug}))`;
    const existing = await tx.tenant.findUnique({ where: { id: tenantId, slug } });
    const localDay = new Date(Date.now() + config.TZ_OFFSET_HORAS * 3600000).toISOString().slice(0,10);
    const date = process.env.DEMO_INMOBILIARIA_FECHA ?? existing?.createdAt.toISOString().slice(0,10) ?? localDay;
    const base = new Date(date + "T12:00:00Z");
    assert(/^\d{4}-\d{2}-\d{2}$/.test(date) && base.toISOString().startsWith(date), "Fecha base inválida.");
    if (existing) assert.equal(existing.createdAt.toISOString().slice(0,10), date, "La demo ya tiene otra fecha base.");
    else await tx.tenant.create({ data: { id: tenantId, slug, nombre: "Inmobiliaria Mirador Demo",
      agentEnabled: false, followupEnabled: false, crmAutomatizaciones: false, crmAvisos: false, createdAt: base } });
    await tx.$executeRaw`SELECT set_config('app.crm_demo','1',true)`;
    await staff(tx);
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true),
      set_config('app.user_id', ${admin}, true), set_config('app.rol','admin',true)`;
    await properties(tx, base, assets);
    await rentals(tx, base);
    await crm(tx, base);
    await cargarCasosCRM(tx, base);
    await workspace(tx, base, assets);
    await installAssets(assets);
    if (process.argv.includes("--web")) {
      await catalog(tx,base,assets);
      await prepararWeb(tx,process.argv.includes("--publicar-web"));
    }
    return {date, count:await tx.property.count({where:{tenantId}})};
  }, { timeout: 60_000, maxWait: 30_000 });
  console.log("Mirador · base " + result.date + " · 5 usuarios, " + result.count + " propiedades con portada, 4 contratos, 26 consultas de CRM en 9 etapas, 20 tareas, 4 carpetas, 4 PDF y 3 publicaciones.");
} finally {
  await db.$disconnect();
}
