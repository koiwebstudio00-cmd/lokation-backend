import type { Tx } from "../../src/lib/prisma.js";
import { id, listings, staffId, tenantId } from "./fixtures.js";

// Minutos desde el ingreso. Los hitos originales de CRM-01 a CRM-08 se
// mantienen, incluidos los mensajes que respaldan la ficha y los recontactos.
type Linea = readonly [number, "lead" | "agente_ia" | "vendedor", string];
type Guion = { resumen: string; paso?: string; presupuesto?: number; lineas: Linea[] };
const guiones: Record<string, Guion> = {
  "whatsapp/nueva": {
    resumen: "Julia quiere visitar el departamento de Barrio Sur el sábado por la mañana. Necesita espacio para trabajar y quiere calcular el costo mensual con expensas.",
    paso: "Confirmar el horario y el valor de las expensas", presupuesto: 600000,
    lineas: [
      [1,"agente_ia","¡Hola, Julia! Soy Martina, de Mirador. ¿Es por el de un dormitorio en Barrio Sur?"],
      [2,"lead","Sí, el que tiene un ventanal en el living."],
      [3,"lead","Trabajo desde casa. ¿Entra un escritorio ahí?"],
      [5,"agente_ia","Sí, el estar tiene lugar para armar un espacio de trabajo. Son 48 m² en total."],
      [6,"agente_ia","El alquiler es de $520.000 por mes. ¿Tenés un horario en mente para verlo?"],
      [9,"lead","A las 10 me vendría bárbaro. Después de las 12 ya no puedo."],
      [10,"lead","¿Cuánto se paga de expensas? Con todo incluido puedo llegar a $600.000."],
      [12,"agente_ia","Le paso a Julián tu horario y le pido el último importe de expensas. Te confirma las dos cosas por acá."],
      [14,"lead","Genial, gracias. Quedo atenta 😊"]
    ]
  },
  "whatsapp/en_contacto": {
    resumen: "Pedro y su socia necesitan despachos separados y una recepción en el centro. Acordaron visitar la oficina por la tarde.",
    paso: "Recibir a Pedro y su socia en la galería", presupuesto: 620000,
    lineas: [
      [2,"agente_ia","¡Claro! La oficina de la galería tiene dos despachos y una recepción. ¿Qué uso le darían?"],
      [6,"lead","Somos contadores. A veces atendemos a dos clientes al mismo tiempo."],
      [7,"agente_ia","Los despachos están separados por divisiones de vidrio. ¿Les queda mejor a la mañana o a la tarde?"],
      [10,"lead","Después de las 16. Tenemos hasta 620 mil de presupuesto."],
      [1441,"vendedor","Hola, Pedro. Soy Inés. El alquiler está en $580.000. ¿Pueden pasar hoy a las 17?"],
      [1444,"lead","Sí, podemos los dos. ¿Nos encontramos ahí?"],
      [1445,"vendedor","Sí, los espero en la recepción de Galería del Mirador 84."]
    ]
  },
  "whatsapp/ganada": {
    resumen: "Eva presentó una oferta por el departamento del centro. La parte vendedora aceptó y ambas partes acordaron la reserva.",
    paso: "Coordinar la firma de la reserva", presupuesto: 82000,
    lineas: [
      [1,"agente_ia","¡Hola, Eva! ¿El de dos dormitorios con la cocina abierta?"],
      [5,"lead","Ese mismo, ya lo vi el jueves con Julián."],
      [7,"agente_ia","Le aviso a Julián para que sigan con la propuesta."],
      [1442,"vendedor","Hola, Eva. ¿Querés que presentemos la oferta por escrito?"],
      [1446,"lead","Sí, por los USD 82.000 publicados. Tengo los fondos disponibles."],
      [4300,"vendedor","Me acaba de confirmar el propietario que acepta. ¿Te queda bien firmar la reserva mañana?"],
      [4303,"lead","Perfecto, paso por la oficina después del trabajo."]
    ]
  },
  "whatsapp/perdida": {
    resumen: "Lucas consultó por los gastos de compra en Marcos Paz. El valor publicado ya consume su presupuesto total y decidió no avanzar.",
    lineas: [
      [1,"agente_ia","Hola, Lucas. ¿Estás viendo la de Marcos Paz, con tres dormitorios?"],
      [3,"lead","Sí, la de USD 165.000. Es justo el límite de lo que puedo gastar."],
      [4,"agente_ia","Entiendo. Le pido a Inés el detalle de los gastos para que puedas evaluar el total."],
      [1441,"vendedor","Hola, Lucas. El precio publicado no incluye honorarios ni gastos de escritura. ¿Querés que veamos una casa de menor valor?"],
      [1443,"lead","Por ahora no, me interesaba esa cuadra por el colegio. Se me va de presupuesto."],
      [1445,"vendedor","Entendido. Gracias por avisarme, Lucas."]
    ]
  },
  "instagram/nueva": {
    resumen: "Mara vio la oficina del centro en Instagram. Busca dos consultorios con recepción y necesita confirmar si se permite atender pacientes.",
    paso: "Consultar los usos permitidos con la administración",
    lineas: [
      [1,"agente_ia","¡Hola, Mara! Sí, la oficina del video tiene una recepción y dos despachos independientes."],
      [4,"lead","Somos dos psicólogas. Nos interesa que cada una tenga su consultorio."],
      [6,"agente_ia","Tiene 72 m² en total. ¿Necesitan saber también si la galería permite atender pacientes?"],
      [7,"lead","Sí, por favor. Sobre todo por el ingreso después de las 18."],
      [9,"agente_ia","Le pido al equipo que consulte el reglamento y los horarios de acceso."],
      [12,"lead","Buenísimo, si se puede me gustaría ir a verla."]
    ]
  },
  "instagram/en_contacto": {
    resumen: "Simón pidió ver el jardín de la casa de San Pablo. Revisó el video y quiere conocer la propiedad con su pareja.",
    paso: "Coordinar una visita por la tarde", presupuesto: 150000,
    lineas: [
      [2,"agente_ia","¡Hola! ¿Nos escribís por la casa de San Pablo que subimos ayer?"],
      [3,"lead","Sí, buscamos tres dormitorios y algo de verde para los chicos."],
      [4,"agente_ia","Esa casa tiene tres dormitorios y ventanales al jardín. Está publicada a USD 148.000."],
      [9,"lead","Nos sirve, tenemos hasta 150 mil. ¿Hay algún video más largo?"],
      [1442,"vendedor","Hola, Simón. Soy Julián. En la última historia del recorrido se ve el jardín desde el living."],
      [1448,"lead","¡Ahí lo vi! Me encantó. ¿Podemos conocerla con mi pareja una tarde?"],
      [1451,"vendedor","Sí, ¿qué día les queda cómodo a los dos?"]
    ]
  },
  "instagram/ganada": {
    resumen: "Lara visitó el departamento de Barrio Sur y aceptó la propuesta de alquiler. Coordinó la reserva con Julián.",
    paso: "Preparar los documentos del contrato",
    lineas: [
      [1,"agente_ia","¡Hola, Lara! Primero podemos coordinar una visita. ¿Ya conocés el departamento?"],
      [6,"lead","Todavía no. Estoy en la zona hasta el viernes."],
      [8,"agente_ia","Le dejo tu consulta a Julián para combinar un horario."],
      [1441,"vendedor","Hola, Lara. Hoy a las 16 puedo mostrarte el departamento, ¿te sirve?"],
      [1443,"lead","Sí, llego perfecto."],
      [1700,"lead","Gracias por la visita. Me gustó mucho y quiero avanzar con el alquiler."],
      [1702,"vendedor","¡Qué bueno! Mañana te espero en la oficina para revisar la documentación de la reserva."],
      [1705,"lead","Dale, paso a primera hora."]
    ]
  },
  "instagram/perdida": {
    resumen: "Iván buscaba una cocina independiente. Al confirmar que la cocina es abierta, eligió otra propiedad.",
    lineas: [
      [1,"agente_ia","Sí, Iván. La cocina del departamento del centro está abierta al living."],
      [4,"lead","¿Hay alguna puerta corrediza que no se vea en la foto?"],
      [5,"agente_ia","No figura en la ficha. Puedo pedirle al equipo que revise el plano."],
      [8,"lead","Dale, gracias. Cocino mucho y prefiero que esté separada."],
      [1442,"vendedor","Hola, Iván. Revisé el plano y no hay división. ¿Seguís buscando por el centro?"],
      [1447,"lead","Ya me decidí por otro que tiene cocina aparte. Gracias por averiguar."]
    ]
  },
  "CRM-01": {
    resumen: "Ana tiene un perro pequeño y le interesa el departamento de Barrio Sur. Antes de visitarlo quiere confirmar que se acepten mascotas.",
    lineas: [
      [2,"agente_ia","¿Qué mascota tenés? Así hago la consulta con todos los datos."],
      [4,"lead","Un perrito de 6 kilos. Ya es adulto y está acostumbrado a vivir en departamento."],
      [6,"agente_ia","Perfecto. ¿Para cuándo necesitás mudarte?"],
      [8,"lead","El mes que viene. Busco un dormitorio y puedo pagar hasta 550 mil de alquiler."],
      [9,"agente_ia","El de Barrio Sur está dentro de ese monto, a $520.000. Te aviso apenas tengamos la respuesta."],
      [11,"lead","¡Gracias! Si aceptan, lo quiero ir a ver."]
    ]
  },
  "CRM-02": {
    resumen: "Pablo quiere hablar con una persona por la casa de Marcos Paz. Tiene hasta USD 170.000 y prefiere que lo llamen después de las 16.",
    lineas: [
      [2,"lead","Es por la de Marcos Paz, la que tiene hogar."],
      [3,"lead","Me interesa saber si el dueño escucha ofertas."],
      [6,"lead","Estamos viendo opciones hasta USD 170.000, con tres dormitorios."],
      [9,"lead","Si me pueden llamar después de las 16, mejor. A la mañana estoy trabajando."]
    ]
  },
  "CRM-03": {
    resumen: "Elena pidió visitar el departamento del centro y conocer sus expensas. También necesita una oficina en alquiler de hasta $520.000 mensuales.",
    lineas: [
      [2,"agente_ia","Hola, Elena. ¿En qué zona te gustaría comprar?"],
      [6,"lead","En el centro. Me sirve que esté cerca de la plaza."],
      [7,"agente_ia","Hay un departamento de dos dormitorios en esa zona. ¿Te interesa conocerlo?"],
      [9,"lead","Sí, me gustaría comparar el precio y las expensas."],
      [2990,"vendedor","Claro, Elena. Antes de reservar un horario te averiguo cuánto están pagando de expensas."],
      [4475,"vendedor","Anoto la oficina como otra búsqueda. ¿Necesitás recepción?"],
      [4481,"lead","Con un despacho y una sala de espera me alcanza."],
      [4483,"vendedor","Perfecto, te mando las alternativas por separado para que puedas comparar."]
    ]
  },
  "CRM-04": {
    resumen: "Martín confirmó la visita a la casa de San Pablo. Va en auto con su pareja y pidió la ubicación y las medidas de la cochera.",
    lineas: [
      [2,"agente_ia","¡Gracias, Martín! Dejo anotado el horario. ¿Vendrías solo?"],
      [4,"lead","Vamos con mi pareja. Nos interesa ver si entra la camioneta en la cochera."],
      [6,"agente_ia","Le paso tu consulta a Julián para que tenga las medidas."],
      [1564,"lead","¿Me pasás la dirección así calculo cuánto tardamos?"],
      [1567,"vendedor","Sí, es Senda del Nogal 418, San Pablo. Nos encontramos en la puerta."],
      [1569,"lead","¡Gracias! Nos vemos ahí."]
    ]
  },
  "CRM-07": {
    resumen: "Noelia está comparando oficinas para su estudio. El equipo retomó el contacto para ofrecer una visita y espera respuesta.",
    lineas: [
      [2,"agente_ia","¡Hola, Noelia! ¿Qué es lo más importante para tu estudio?"],
      [6,"lead","Que tenga recepción y dos espacios separados."],
      [7,"agente_ia","La de la galería cumple con eso. ¿Te sirve un alquiler de $580.000?"],
      [9,"lead","Sí, hasta $600.000 puedo pagar. Esta semana termino de ver otras dos."],
      [10,"agente_ia","Le aviso a Inés para que siga en contacto con vos."]
    ]
  },
  "CRM-08": {
    resumen: "Lautaro retomó la búsqueda de una casa de tres dormitorios en San Pablo. Tiene disponibilidad el viernes por la tarde para una segunda visita.",
    lineas: [
      [1,"agente_ia","¡Qué bueno, Lautaro! ¿Seguís buscando tres dormitorios en San Pablo?"],
      [4,"lead","Sí. Me gustaría volver a ver la que tiene jardín."],
      [6,"agente_ia","¿Querés llevar a alguien esta vez?"],
      [8,"lead","A mi papá, para ver juntos el estado de la casa. Tengo que preguntarle cuándo puede."],
      [1565,"lead","Te escribo cuando me confirme, gracias."]
    ]
  },
  "CRM-09": {
    resumen: "Valentina llegó por el video del departamento con cocina abierta. Busca dos dormitorios en el centro y puede visitarlo después de las 17.",
    lineas: [
      [1,"agente_ia","¡Hola, Valentina! Sí, es el del Pasaje del Sauce. Tiene dos dormitorios y 65 m²."],
      [3,"lead","¿Y cuánto piden? En el video no vi el precio."],
      [5,"agente_ia","Está publicado a USD 82.000. ¿Buscás para vivir o como inversión?"],
      [8,"lead","Para vivir con mi hermana. Tenemos hasta USD 85.000."],
      [9,"lead","Nos encantó cómo queda la cocina abierta al living 😍"],
      [12,"agente_ia","¡Qué bueno! Le paso tu consulta a Julián para que puedan verlo en persona."],
      [1563,"lead","Podemos después de las 17, cuando salimos de trabajar."],
      [1566,"vendedor","Me fijo en la agenda. ¿Les queda mejor el miércoles o el jueves?"],
      [1568,"lead","El jueves sería ideal."]
    ]
  },
  "CRM-10": {
    resumen: "Facundo vio la casa de Marcos Paz en TikTok. Quiere conocer el fondo y revisar el plano antes de decidir si viaja a Yerba Buena.",
    lineas: [
      [1,"agente_ia","¡Hola! Es en Marcos Paz, Yerba Buena. El fondo arbolado es de uso exclusivo de la casa."],
      [4,"lead","Me encantó el árbol que se ve al final del video. ¿Cuántas habitaciones tiene?"],
      [5,"agente_ia","Tiene tres dormitorios y 156 m² cubiertos. Está a USD 165.000."],
      [7,"lead","Entra en lo que tenemos pensado. ¿Me mandarían el plano antes de viajar?"],
      [9,"agente_ia","Sí, le aviso a Inés. ¿Desde dónde vienen?"],
      [10,"lead","Desde Salta, estamos organizando un viaje para el mes que viene."],
      [1562,"lead","Genial, gracias. Sobre todo quería ver cómo se sale al patio."]
    ]
  }
};

export async function cargarChats(tx: Tx) {
  for (const [clave, guion] of Object.entries(guiones)) {
    const adicional = clave.startsWith("CRM-");
    const leadId = id(adicional ? "crm/" + clave : clave);
    const conversationId = id("chat/" + clave);
    const lead = await tx.lead.findUniqueOrThrow({ where: { tenantId, id: leadId } });
    const inmueble = listings.find(p => id(p.code) === lead.propertyId);
    const { canal, createdAt } = lead;
    if (!inmueble || !lead.canalRef || !["whatsapp","instagram","tiktok"].includes(canal)) continue;
    const actorId = staffId(inmueble.seller);
    if (!adicional && (canal === "whatsapp" || canal === "instagram")) {
      // No reemplazar ni superponer un hilo iniciado por el equipo.
      if (await tx.conversation.count({ where: { tenantId, leadId } })) continue;
      const cerrada = lead.estado === "ganada" || lead.estado === "perdida";
      await tx.conversation.create({ data: {
        tenantId, leadId, id: conversationId, canal, canalRef: lead.canalRef,
        estado: cerrada ? "cerrada" : lead.tomadoAt ? "humano" : "bot",
        vendedorId: lead.assignedTo, propertyId: lead.propertyId, createdAt,
        intencion: inmueble.operacion === "venta" ? "comprar" : "alquilar",
        tipoPropiedad: [inmueble.tipo], zonas: [inmueble.zona], ciudad: inmueble.ciudad,
        ...(guion.presupuesto && { presupuestoMax:guion.presupuesto,
          moneda: inmueble.operacion === "venta" ? "USD" : "ARS" }),
        messages: { create: { tenantId, rol:"lead", contenido:lead.mensaje,
          providerMessageId:id(clave+"/entrada"), createdAt } }
      } });
    }
    const chat = await tx.conversation.findFirst({
      where: { tenantId, leadId, id: conversationId, channelAccountId:null, providerConversationId:null },
      select: { resumen:true, messages:{select:{createdAt:true,rol:true,providerMessageId:true}} }
    });
    if (!chat || chat.resumen || !chat.messages.some(m=>m.providerMessageId===id(clave+"/entrada"))) continue;
    const mensajes = guion.lineas.map(([min,rol,contenido],i)=>({
      tenantId, conversationId, rol, contenido, autorPanelId:rol==="vendedor" ? actorId : null,
      createdAt:new Date(createdAt.getTime()+min*60000), providerMessageId:id(clave+"/dialogo/"+i)
    }));
    await tx.conversationMessage.createMany({data:mensajes,skipDuplicates:true});
    const todos = [...chat.messages,...mensajes].sort((a,b)=>b.createdAt.getTime()-a.createdAt.getTime());
    const fecha = todos[0]!.createdAt;
    await tx.conversation.update({where:{id:conversationId,tenantId,leadId},data:{
      resumen:{estado_conversacion:guion.resumen,...(guion.paso && {proximo_paso_sugerido:guion.paso})},
      resumenAt:fecha, updatedAt:fecha, lastLeadMessageAt:todos.find(m=>m.rol==="lead")!.createdAt
    }});
  }
}
