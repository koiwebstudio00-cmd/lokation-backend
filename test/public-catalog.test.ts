import { beforeEach,describe,it,expect } from "vitest";
import request from "supertest";
import { buildTestApp } from "./http-app.js";
import { adminDb,DB_AVAILABLE,seedTenantWithUsers,truncateAll } from "./helpers.js";

describe.runIf(DB_AVAILABLE)("Catálogo por inmobiliaria",()=>{
  const app=buildTestApp();
  const base="/v1/public/sites/catalogo-a";
  const search=(q:Record<string,string|number>={})=>request(app).get(base+"/catalogo").query(q);
  let a:Awaited<ReturnType<typeof seedTenantWithUsers>>;
  const row=(n:number, owner=a)=>({
    tenantId:owner.tenant.id,userId:owner.admin.id,titulo:"Casa "+n,slug:"casa-"+n,
    operacion:"venta" as const,tipo:"casa" as const,precio:90000,moneda:"USD" as const,
    zona:"Centro",ciudad:"Capital",notas:"Confidencial",createdAt:new Date("2026-01-01")
  });
  beforeEach(async()=>{
    await truncateAll();
    a=await seedTenantWithUsers("catalogo-a");
    const b=await seedTenantWithUsers("catalogo-b");
    await adminDb().tenant.updateMany({where:{id:{in:[a.tenant.id,b.tenant.id]}},data:{sitePublished:true}});
    await adminDb().property.createMany({data:[{...row(500,b),ciudad:"Ajena"},
      {...row(501),ciudad:"Borrador",estado:"borrador"},{...row(502),ciudad:"Interna",administrationOnly:true},
      {...row(503),ciudad:"Alquilada",estado:"alquilada"}]});
  });
  it("resuelve 0, 1, 12 y 13, desempata, limita fotos y mantiene las descargas",async()=>{
    expect((await search().expect(200)).body).toMatchObject({data:[],total:0,pagina:1,paginas:1,opciones:{ubicaciones:[],combinaciones:[]}});
    const first=await adminDb().property.create({data:{...row(0),destacada:true}});
    await adminDb().propertyImage.createMany({data:Array.from({length:5},(_,orden)=>({
      tenantId:a.tenant.id,propertyId:first.id,orden,esPortada:orden===4,storageKey:"test"+orden,url:"https://example.test/"+orden
    }))});
    const single=(await search().expect(200)).body;
    expect(single.total).toBe(1);
    expect(single.data[0].images.map((i:{orden:number})=>i.orden)).toEqual([4,0,1]);
    expect(JSON.stringify(single)).not.toMatch(/Ajena|Interna|Borrador|Alquilada|Confidencial|tenantId|userId|direccion|descripcion|storageKey/);
    await adminDb().property.createMany({data:Array.from({length:11},(_,i)=>row(i+1))});
    expect((await search({pagina:2})).body).toMatchObject({total:12,pagina:1,tamano:12,paginas:1});
    await adminDb().property.create({data:row(12)});
    const page1=(await search()).body;
    const page2=(await search({pagina:2})).body;
    expect(page1.data).toHaveLength(12);
    expect(page2.data).toHaveLength(1);
    expect(page2).toMatchObject({total:13,pagina:2,paginas:2});
    expect(new Set([...page1.data,...page2.data].map(p=>p.slug)).size).toBe(13);
    expect((await search()).body.data).toEqual(page1.data);
    expect((await search({vista:"inicio"})).body.data).toEqual(page1.data.slice(0,4));
    expect((await request(app).get(base+"/properties")).body.data[0].images).toHaveLength(5);
    expect((await request(app).get(base+"/export")).body.properties).toHaveLength(13);
    await adminDb().tenant.update({where:{id:a.tenant.id},data:{sitePublished:false}});
    await search().expect(404);
  });
  it("en inicio respeta las destacadas y completa con fotos públicas sin reordenar el catálogo",async()=>{
    const db=adminDb();
    for (const n of [1,2,3,4,5]) {
      const property=await db.property.create({data:{
        ...row(n),destacada:n===1,createdAt:new Date(2026,0,n),webLocation:n===4?"oculta":"exacta"
      }});
      if (n!==1 && n!==5) await db.propertyImage.create({data:{
        tenantId:a.tenant.id,propertyId:property.id,orden:0,esPortada:true,storageKey:"foto-"+n,url:"https://example.test/"+n
      }});
    }
    const home=(await search({vista:"inicio"}).expect(200)).body;
    expect(home.total).toBe(5);
    expect(home.data.map((p:{slug:string})=>p.slug)).toEqual(["casa-1","casa-3","casa-2","casa-5"]);
    const catalog=(await search().expect(200)).body;
    expect(catalog.data.map((p:{slug:string})=>p.slug)).toEqual(["casa-1","casa-5",expect.stringMatching(/^ref-/),"casa-3","casa-2"]);
    expect(catalog.data[2].images).toEqual([]);
  });
  it("aplica filtros combinados, monoambiente, moneda efectiva y ubicación",async()=>{
    await adminDb().property.createMany({data:[
      {...row(1),titulo:"Estudio 100%",tipo:"departamento",operacion:"ambos",monedaAlquiler:"ARS",precioAlquiler:350000,
        dormitorios:0,banios:1,cochera:"un_auto",supTotal:50,supCubierta:44,mascotas:"se_permiten",amoblado:"amoblado",disponibilidad:"inmediata"},
      {...row(2),operacion:"alquiler",moneda:"ARS",precio:200000,dormitorios:3,ciudad:"San Pablo"},
      {...row(3),tipo:"departamento",dormitorios:2,precio:70000},
      {...row(4),operacion:"ambos",monedaAlquiler:"USD",precioAlquiler:null}
    ]});
    const slugs=async(q:Record<string,string|number>)=>(await search(q).expect(200)).body.data.map((p:{slug:string})=>p.slug);
    expect(await slugs({op:"alquiler",moneda:"ARS",min:300000,max:350000,tipo:"monoambiente",q:"100%",ciudad:"Capital",zona:"Centro",
      cochera:"un_auto",banios:1,sup_min:50,sup_max:50,cubierta_min:40,cubierta_max:45,mascotas:"se_permiten",amoblado:"amoblado",disponibilidad:"inmediata"})).toEqual(["casa-1"]);
    expect(await slugs({zona:"Centro",ciudad:"San Pablo"})).toEqual(["casa-2"]);
    expect(await slugs({dormitorios:2,sort:"price-asc"})).toEqual(["casa-2","casa-3"]);
    expect(await slugs({moneda:"ARS",min:300000})).toEqual([]);
    expect(await slugs({op:"alquiler",sort:"price-desc"})).toEqual(["casa-1","casa-2","casa-4"]);
    expect(await slugs({op:"alquiler",moneda:"USD",min:1})).toEqual([]);
    expect(await slugs({tipo:"departamento",sort:"price-asc"})).toEqual(["casa-3","casa-1"]);
    for(const q of [{min:1},{pagina:0},{sort:"invalid"},{min:40,max:10,moneda:"ARS"},{tipo:"privado"}])
      await search(q).expect(400);
  });
});
