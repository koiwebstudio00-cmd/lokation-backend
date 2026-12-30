import type { LeadCanal, LeadEtapa } from "@prisma/client";
import type { Tx } from "../../src/lib/prisma.js";
import { domain, id, listings, relative, staffId, tenantId } from "./fixtures.js";

import { cargarChats } from "./chats.js";

const hilos = {
  "CRM-09": ["caliente", 85000, "Hola, Valentina. Soy Julián, ¿cuándo les gustaría ver el departamento?", "Confirmar la visita del jueves"],
  "CRM-10": ["tibia", 165000, "Hola, Facundo. Soy Inés, te preparo el plano de la casa para que lo revises antes de venir.", "Enviar el plano de la casa"],
  "CRM-01": ["tibia", 550000, "Voy a consultar el reglamento del edificio.", "Confirmar si acepta mascotas"],
  "CRM-02": ["caliente", 170000, "Te derivo al equipo de ventas.", "Llamar por la tarde"],
  "CRM-03": ["tibia", 85000, "Te envío las opciones del centro.", "Comparar expensas"],
  "CRM-04": ["caliente", 150000, "Te espero el sábado en la casa.", "Enviar ubicación"],
  "CRM-07": ["fria", 600000, "¿Seguís buscando oficina? Hay otra opción en el centro.", "Esperar respuesta"],
  "CRM-08": ["tibia", 155000, "Podemos coordinar una segunda visita.", "Proponer horarios"]
} as const;

export const casosCRM = [
  ["CRM-09", "tiktok", "en_seguimiento", "Valentina Roldán", "P06", "¡Hola! Vi el video del depto con la barra en la cocina. ¿Sigue disponible?", 2],
  ["CRM-10", "tiktok", "en_seguimiento", "Facundo Molina", "P05", "Vengo de TikTok, ¿en qué parte de Yerba Buena queda la casa del video? ¿El jardín es compartido?", 5],
  ["CRM-01", "whatsapp", "con_agente", "Ana Díaz", "P04", "¿El departamento admite mascotas?", 1],
  ["CRM-02", "instagram", "para_contactar", "Pablo Nieto", "P05", "Me gustaría hablar con un vendedor sobre la casa.", 2],
  ["CRM-03", "whatsapp", "en_seguimiento", "Elena Navarro", "P06", "Busco departamento u oficina por hasta USD 85000.", 7],
  ["CRM-04", "instagram", "visita", "Martín Correa", "P08", "Confirmo la visita del sábado a las 10.", 6],
  ["CRM-05", "web", "negociacion", "Irene Ocampo", "P05", "¿Aceptarían USD 158000 al contado?", 12],
  ["CRM-06", "manual", "dormida", "César Ríos", "P04", "Quedó en revisar las garantías y volver a llamar.", 18],
  ["CRM-07", "whatsapp", "recontacto", "Noelia Vélez", "P07", "Estoy evaluando la oficina del centro.", 15],
  ["CRM-08", "instagram", "en_seguimiento", "Lautaro Vidal", "P08", "Gracias por volver a escribirme, sigo interesado.", 21]
] as const satisfies ReadonlyArray<readonly [string, LeadCanal, LeadEtapa, string, string, string, number]>;

export const totalesCRM = {
  con_agente: 1, para_contactar: 5, en_seguimiento: 8, visita: 1,
  negociacion: 1, dormida: 1, recontacto: 1, ganada: 4, perdida: 4
} satisfies Record<LeadEtapa, number>;

export async function cargarCasosCRM(tx: Tx, base: Date) {
  for (const [clave, canal, etapa, nombre, code, mensaje, edad] of casosCRM) {
    const leadId = id("crm/" + clave);
    const actorId = staffId(listings.find(p => p.code === code)!.seller);
    const atendida = etapa !== "con_agente" && etapa !== "para_contactar";
    const creado = relative(base, -edad, 10);
    const toma = relative(base, -edad + 1, 12);
    const desde = atendida ? relative(base, etapa === "dormida" ? -10 : -1, 16) : creado;
    const data = {
      id: leadId, tenantId, nombre, canal, mensaje, etapa, etapaDesde: desde,
      propertyId: id(code), assignedTo: etapa === "con_agente" ? null : actorId,
      estado: atendida ? "en_contacto" as const : "nueva" as const,
      canalRef: canal === "web" || canal === "manual" ? null : "mirador-" + leadId,
      email: clave.toLowerCase() + "@" + domain,
      telefono: "+54 381 000 13" + clave.slice(-2), clasificacion: "potencial" as const,
      createdAt: creado, updatedAt: desde,
      ...(atendida && { tomadoPor: actorId, tomadoAt: toma, tomadoOrigen: "panel" as const })
    };
    await tx.lead.upsert({ where: { id: leadId, tenantId, canal }, create: data, update: {} });
    if (atendida) {
      const event = { id: id(clave + "/contacto"), tenantId, leadId, actorId,
        fromState: "nueva", toState: "en_contacto", createdAt: toma } as const;
      await tx.leadStatusHistory.upsert({ where: { id: event.id, tenantId, leadId }, create: event, update: {} });
    }
    if (canal === "web" || canal === "manual") {
      const note = { id: id(clave + "/nota"), tenantId, leadId, userId: actorId, createdAt: desde,
        nota: canal === "web" ? "Consultar la oferta con el propietario y responder por email."
          : "Llamé para revisar garantías. Sin respuesta desde el último contacto." };
      await tx.leadNote.upsert({ where: { id: note.id, tenantId, leadId }, create: note, update: {} });
      continue;
    }
    const inmueble = listings.find(p => p.code === code)!;
    const intencion = inmueble.operacion === "venta" ? "comprar" : "alquilar";
    const tipoPropiedad = clave === "CRM-03" ? ["departamento", "oficina"] : [inmueble.tipo];
    const zonas = [inmueble.zona];
    const [temperatura, presupuestoMax, respuesta, siguientePaso] = hilos[clave];
    const moneda = intencion === "comprar" ? "USD" : "ARS";
    const conversationId = id("chat/" + clave);
    const pendiente = etapa === "para_contactar";
    const bot = etapa === "con_agente";
    const respuestaAt = atendida ? toma : new Date(creado.getTime() + 60000);
    // Los mensajes se insertan junto con su hilo, sin cuenta conectada
    // ni operación de envío. Una repetición respeta cualquier edición manual.
    await tx.conversation.upsert({
      where: { id: conversationId, tenantId, leadId }, update: {},
      create: {
        id: conversationId, tenantId, leadId, canal, canalRef: data.canalRef!,
        estado: bot ? "bot" : pendiente ? "esperando_humano" : "humano",
        vendedorId: data.assignedTo, propertyId: data.propertyId, temperatura,
        intencion, tipoPropiedad, zonas, ciudad: inmueble.ciudad, moneda, presupuestoMax,
        createdAt: creado, updatedAt: respuestaAt, lastLeadMessageAt: creado,
        messages: { create: [
          { tenantId, rol: "lead", contenido: mensaje, createdAt: creado, providerMessageId: id(clave + "/entrada") },
          { tenantId, rol: atendida ? "vendedor" : "agente_ia", contenido: respuesta,
            createdAt: respuestaAt, providerMessageId: id(clave + "/respuesta") }
        ] },
        ...(pendiente && { handoffs: { create: { id: id(clave + "/pase"), tenantId,
          vendedorId: actorId, motivo: "pedido_humano", asignadoAt: respuestaAt, reassignable: false } } }),
        martinaBusquedas: { create: { id: id(clave + "/principal"), tenantId, leadId,
          nombre: "Búsqueda principal", principal: true, creadaAt: creado, siguientePaso,
          criterios: { operacion: intencion, tipo_propiedad: tipoPropiedad, zonas, ciudad: inmueble.ciudad,
            moneda, presupuesto_max: presupuestoMax } } }
      }
    });
    // Historia previa al pase vigente. No modifica asignaciones existentes
    // ni deja reintentos que pueda reclamar un worker.
    if (!bot) {
      const pase = {
        id: id(clave + "/historia"), tenantId, conversationId,
        vendedorId: pendiente ? staffId("ventas.b") : actorId,
        asignadoAt: new Date(creado.getTime() + 30000),
        resultado: pendiente ? "timeout_reasignado" as const : "tomado" as const,
        tomadoAt: pendiente ? null : toma, reassignable: false, motivo: "pedido_humano"
      };
      await tx.handoff.upsert({ where: { id: pase.id, tenantId, conversationId }, create: pase, update: {} });
    }
    if (clave === "CRM-07" || clave === "CRM-08") {
      // Sólo ampliar instantáneas originales, nunca reconstruir una ficha ya operada.
      const original = await tx.lead.findFirst({ where: { id: leadId, tenantId, etapa, etapaVersion: 1,
        etapaDesde: desde, assignedTo: actorId, updatedAt: desde, recontactoVenceAt: null } });
      const hilo = await tx.conversation.findFirst({ where: { id: conversationId, tenantId, leadId,
        channelAccountId: null, vendedorId: actorId, lastLeadMessageAt: creado } });
      if (!original || !hilo || await tx.conversationMessage.count({where:{tenantId,conversationId}}) !== 2) continue;
      const envio = clave === "CRM-07" ? desde : relative(base,-2,12);
      await tx.conversationMessage.create({ data: { tenantId, conversationId, rol:"vendedor", autorPanelId:actorId,
        contenido:clave === "CRM-07" ? "¿Querés visitar la oficina esta semana?" : "¿Retomamos la visita a la casa?",
        createdAt:envio, aceptadoAt:envio, providerMessageId:id(clave+"/recontacto") } });
      if (clave === "CRM-07") continue;
      await tx.conversationMessage.create({ data: { tenantId, conversationId, rol:"lead",
        contenido:"Sí, puedo ir el viernes por la tarde.", createdAt:desde, providerMessageId:id(clave+"/retorno") } });
      await tx.conversation.update({where:{id:conversationId,tenantId},data:{lastLeadMessageAt:desde}});

      // Cargar historia sobre la instantánea conservando la fecha y la etapa final.
      // El trigger reserva las versiones de corrección sin producir transiciones
      // en vivo. Sólo el owner local completa sus fechas y evidencia histórica.
      const historia = [
        ["en_seguimiento", toma, "contacto"], ["dormida", relative(base,-9,12), "movimiento"],
        ["recontacto", envio, "envio_confirmado"], ["en_seguimiento", desde, "respuesta_entrante"]
      ] as const;
      for (const [i,[paso,fecha,evento]] of historia.entries()) {
        if (i > 0) {
          const meta = JSON.stringify({tipo:"correccion", operacion_id:id(clave+"/paso/"+i)});
          await tx.$executeRaw`SELECT set_config('app.crm_evento',${meta},true)`;
          await tx.lead.update({where:{id:leadId,tenantId,etapaVersion:i},data:{etapa}});
        }
        await tx.leadMovimiento.update({ where:{tenantId_leadId_version:{tenantId,leadId,version:i+1}},
          data:{anterior:historia[i-1]?.[0] ?? null, etapa:paso, desde:fecha, fecha, evento} });
      }
      await tx.$executeRaw`SELECT set_config('app.crm_evento','',true)`;
      const vence = relative(base,1,12);
      await tx.$executeRaw`INSERT INTO crm_plazos(id,tenant_id,lead_id,responsable,version,ciclo,regla,inicio,vence,estado,proximo)
        VALUES(${id(clave+"/plazo")}::uuid,${tenantId}::uuid,${leadId}::uuid,${actorId}::uuid,3,
          'mirador-08','sin_respuesta',${envio},${vence},'cancelado',${vence})`;
    }
    if (clave === "CRM-03") {
      // Historia de demostración. Sin cuenta conectada, despacho ni trabajos de envío.
      const propiedadId = id("P06");
      const propiedad = await tx.property.findUniqueOrThrow({where:{id:propiedadId,tenantId}});
      const entrada = await tx.conversationMessage.findFirstOrThrow({where:{tenantId,conversationId,providerMessageId:id(clave+"/entrada")}});
      const alcance = {tenantId,leadId};
      const principal = id(clave+"/principal");
      const busquedaId = id("CRM-03/alquiler");
      await tx.martinaBusqueda.createMany({skipDuplicates:true,data:[{
        ...alcance,id:busquedaId,conversationId,nombre:"Oficina para alquilar",creadaAt:relative(base,-4,13),
        criterios:{operacion:"alquilar",tipo_propiedad:["oficina"],moneda:"ARS",presupuesto_max:520000},
        siguientePaso:"Confirmar expensas",fechaPaso:relative(base,2,12)
      }]});
      await tx.martinaOportunidad.createMany({skipDuplicates:true,data:[{
        id:id("CRM-03/oferta"),tenantId,conversationId,propiedadId,busquedaId:principal,detectadaAt:relative(base,-5,9)
      }]});
      // En una demo usada el worker pudo registrar previamente esta coincidencia.
      const {id:oportunidadId} = await tx.martinaOportunidad.findFirstOrThrow({
        where:{tenantId,conversationId,propiedadId,busquedaId:principal},select:{id:true}
      });
      const mensajes = [
        {rol:"vendedor" as const,contenido:"Te recomiendo "+propiedad.titulo+".",meta:{oportunidad_id:oportunidadId},
          autorPanelId:actorId,createdAt:relative(base,-5,10)},
        {rol:"lead" as const,contenido:"Me interesa ese departamento. Puedo subir hasta USD 88000. ¿Lo visitamos?",createdAt:relative(base,-5,11)},
        {rol:"lead" as const,contenido:"También busco una oficina para alquilar hasta ARS 520000.",createdAt:relative(base,-4,12)}
      ];
      for (const [i,dato] of mensajes.entries()) {
        await tx.conversationMessage.createMany({data:[{...dato,tenantId,conversationId,providerMessageId:id(clave+"/ficha/"+i)}],skipDuplicates:true});
      }
      const [envio,reaccion,segunda] = await Promise.all(mensajes.map((_,i)=>tx.conversationMessage.findFirstOrThrow({
        where:{tenantId,conversationId,providerMessageId:id(clave+"/ficha/"+i)}
      })));
      await tx.leadFichaCambio.createMany({skipDuplicates:true,data:[
        {...alcance,mensajeId:entrada.id,campo:"presupuesto_max",cita:"hasta USD 85000",valor:85000,creadoAt:creado},
        {...alcance,mensajeId:entrada.id,campo:"moneda",cita:"USD",valor:"USD",creadoAt:creado},
        {...alcance,mensajeId:reaccion!.id,campo:"presupuesto_max",cita:"hasta USD 88000",valor:88000,creadoAt:reaccion!.createdAt}
      ]});
      await tx.martinaEvidenciaBusqueda.createMany({skipDuplicates:true,data:Object.entries({
        operacion:"alquilar",tipo_propiedad:["oficina"],moneda:"ARS",presupuesto_max:520000
      }).map(([campo,valor])=>({tenantId,busquedaId,mensajeId:segunda!.id,campo,valor,cita:segunda!.contenido}))});
      await tx.leadPropiedadCompartida.createMany({skipDuplicates:true,data:[{...alcance,propiedadId,mensajeId:envio!.id,
        titulo:propiedad.titulo,slug:propiedad.slug,orden:1}]});
      await tx.leadPropiedadReaccion.createMany({skipDuplicates:true,data:["interes","solicitud_visita"].map(tipo=>({
        ...alcance,conversacionId:conversationId,mensajeId:reaccion!.id,envioId:envio!.id,propiedadId,tipo,cita:reaccion!.contenido
      }))});
      await tx.martinaAvance.createMany({skipDuplicates:true,data:[{tenantId,conversationId,actorId,oportunidadId,
        id:id("CRM-03/avance"),etapa:"contacto",nota:"Revisamos expensas antes de agendar.",creadoAt:relative(base,-3,10)}]});
      if (!await tx.leadFichaEdicion.count({where:alcance})) {
        await tx.leadFichaEdicion.create({data:{...alcance,version:1,actorId,campo:"presupuesto_max",accion:"corregir",
          valor:85000,motivo:"Confirmó por teléfono que reserva USD 3000 para gastos.",fecha:relative(base,-2,10)}});
        await tx.$executeRaw`UPDATE martina_busquedas SET criterios=jsonb_set(criterios,'{presupuesto_max}','88000')
          WHERE id=${id(clave+"/principal")}::uuid AND criterios->>'presupuesto_max'='85000'`;
      }

      const note = { id: id(clave + "/nota"), tenantId, leadId, userId: actorId,
        nota: "Prefiere recibir el detalle de expensas antes de visitar.", createdAt: desde };
      await tx.leadNote.upsert({ where: { id: note.id, tenantId, leadId }, create: note, update: {} });
    }
  }
  await cargarChats(tx);
}
