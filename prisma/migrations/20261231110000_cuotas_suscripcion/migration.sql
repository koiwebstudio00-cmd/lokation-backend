BEGIN;

-- Los pagos anteriores no se convierten en deuda. Cada acuerdo fija su precio
-- y cada vencimiento abre un tramo de cobertura de fechas inclusivas.
CREATE TABLE acuerdos_suscripcion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  desde date NOT NULL, hasta date NOT NULL,
  moneda text NOT NULL CHECK (moneda IN ('USD','ARS')),
  precio numeric(12,2) NOT NULL CHECK (precio > 0),
  creado_por uuid REFERENCES users(id) ON DELETE SET NULL,
  creado_at timestamptz NOT NULL DEFAULT now(),
  anulado_por uuid REFERENCES users(id) ON DELETE SET NULL,
  anulado_at timestamptz, motivo text,
  UNIQUE (tenant_id,id),
  CHECK (hasta = make_date(extract(year FROM desde)::int+1,extract(month FROM desde)::int,1)
    + (extract(day FROM desde)::int-2)),
  CHECK ((anulado_at IS NULL AND motivo IS NULL) OR (anulado_at IS NOT NULL AND length(trim(motivo)) >= 3))
);
CREATE INDEX acuerdos_periodo ON acuerdos_suscripcion(tenant_id, hasta DESC);
CREATE TABLE cuotas_suscripcion (
  tenant_id uuid NOT NULL, acuerdo_id uuid NOT NULL, numero integer NOT NULL CHECK (numero BETWEEN 1 AND 12),
  importe numeric(12,2) NOT NULL CHECK (importe>0),
  vencimiento date NOT NULL, hasta date NOT NULL CHECK (hasta>=vencimiento),
  PRIMARY KEY (tenant_id,acuerdo_id,numero),
  FOREIGN KEY(tenant_id,acuerdo_id) REFERENCES acuerdos_suscripcion(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE pagos_suscripcion ADD COLUMN acuerdo_id uuid, ADD COLUMN operacion_id uuid,
  ADD CONSTRAINT pago_acuerdo_fk FOREIGN KEY(tenant_id,acuerdo_id) REFERENCES acuerdos_suscripcion(tenant_id,id) ON DELETE CASCADE,
  ADD CONSTRAINT pago_con_operacion CHECK ((acuerdo_id IS NULL) = (operacion_id IS NULL)),
  ADD UNIQUE(tenant_id,operacion_id), ADD UNIQUE(tenant_id,acuerdo_id,id);
CREATE TABLE imputaciones_suscripcion (
  tenant_id uuid NOT NULL, acuerdo_id uuid NOT NULL, numero integer NOT NULL,
  pago_id uuid NOT NULL, importe numeric(12,2) NOT NULL CHECK (importe>0),
  PRIMARY KEY (tenant_id,acuerdo_id,pago_id,numero),
  FOREIGN KEY(tenant_id,acuerdo_id,numero) REFERENCES cuotas_suscripcion(tenant_id,acuerdo_id,numero) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,acuerdo_id,pago_id) REFERENCES pagos_suscripcion(tenant_id,acuerdo_id,id) ON DELETE CASCADE
);
CREATE TABLE avisos_cuotas (
  tenant_id uuid NOT NULL, acuerdo_id uuid NOT NULL, numero integer NOT NULL, vencida boolean NOT NULL,
  PRIMARY KEY (tenant_id,acuerdo_id,numero,vencida),
  FOREIGN KEY(tenant_id,acuerdo_id,numero) REFERENCES cuotas_suscripcion(tenant_id,acuerdo_id,numero) ON DELETE CASCADE
);

-- Solo el operador completo escribe. El cliente recibe el resumen de su propia cuenta.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['acuerdos_suscripcion','cuotas_suscripcion','imputaciones_suscripcion','avisos_cuotas'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON %I FROM app_rt',t);
    IF t <> 'avisos_cuotas' THEN
      EXECUTE format('CREATE POLICY plataforma ON %I USING (is_super_admin() AND NOT es_soporte()) WITH CHECK (is_super_admin() AND NOT es_soporte())',t);
      EXECUTE format('GRANT SELECT, INSERT ON %I TO app_rt',t);
    END IF;
  END LOOP;
END $$;
GRANT UPDATE(anulado_at,anulado_por,motivo) ON acuerdos_suscripcion TO app_rt;

-- Verificación diferida porque el encabezado y sus cuotas se insertan juntos.
CREATE FUNCTION verificar_plan_cuotas() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE a acuerdos_suscripcion;
BEGIN
  IF TG_TABLE_NAME='acuerdos_suscripcion' THEN a:=NEW;
  ELSE SELECT * INTO STRICT a FROM acuerdos_suscripcion WHERE tenant_id=NEW.tenant_id AND id=NEW.acuerdo_id; END IF;
  IF NOT EXISTS (
    SELECT FROM (
      SELECT c.*,lag(c.hasta) OVER (ORDER BY numero) AS anterior
      FROM cuotas_suscripcion c WHERE tenant_id=a.tenant_id AND acuerdo_id=a.id
    ) q HAVING count(*)>=2 AND min(numero)=1 AND max(numero)=count(*) AND sum(importe)=a.precio
      AND bool_and(vencimiento=coalesce(anterior+1,a.desde)) AND max(hasta)=a.hasta
  ) THEN RAISE EXCEPTION 'Las cuotas no cubren el período y el precio pactados' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER acuerdo_completo AFTER INSERT ON acuerdos_suscripcion DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION verificar_plan_cuotas();
CREATE CONSTRAINT TRIGGER cuotas_completas AFTER INSERT ON cuotas_suscripcion DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION verificar_plan_cuotas();

-- Los importes siempre se derivan de las imputaciones vigentes. Al anular un
-- pago se conserva su reparto para auditoría y se corta la cobertura en el primer hueco.
CREATE VIEW saldos_cuotas AS
SELECT c.*, c.importe-coalesce(sum(i.importe) FILTER (WHERE p.anulado_at IS NULL),0) AS saldo
FROM cuotas_suscripcion c
LEFT JOIN imputaciones_suscripcion i USING(tenant_id,acuerdo_id,numero)
LEFT JOIN pagos_suscripcion p ON p.id=i.pago_id AND p.tenant_id=i.tenant_id AND p.acuerdo_id=i.acuerdo_id
GROUP BY c.tenant_id,c.acuerdo_id,c.numero;
CREATE VIEW saldos_acuerdos AS
SELECT a.tenant_id,a.id,a.desde,a.hasta,a.moneda,a.precio,sum(q.saldo) AS saldo,
  min(q.vencimiento) FILTER (WHERE q.saldo>0) AS proximo,
  nullif(coalesce(min(q.vencimiento) FILTER (WHERE q.saldo>0)-1,a.hasta),a.desde-1) AS cubierto
FROM acuerdos_suscripcion a JOIN saldos_cuotas q ON q.tenant_id=a.tenant_id AND q.acuerdo_id=a.id
WHERE a.anulado_at IS NULL GROUP BY a.id;
REVOKE ALL ON saldos_cuotas,saldos_acuerdos FROM PUBLIC,app_rt;

CREATE FUNCTION verificar_imputaciones() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE p pagos_suscripcion;
BEGIN
  IF TG_TABLE_NAME='pagos_suscripcion' THEN p:=NEW;
  ELSE SELECT * INTO STRICT p FROM pagos_suscripcion WHERE id=NEW.pago_id; END IF;
  IF NOT EXISTS (SELECT FROM acuerdos_suscripcion a WHERE a.id=p.acuerdo_id AND a.tenant_id=p.tenant_id
        AND a.anulado_at IS NULL AND a.moneda=p.moneda)
     OR p.importe IS DISTINCT FROM (SELECT sum(importe) FROM imputaciones_suscripcion
          WHERE tenant_id=p.tenant_id AND acuerdo_id=p.acuerdo_id AND pago_id=p.id)
     OR EXISTS (SELECT FROM saldos_cuotas WHERE tenant_id=p.tenant_id AND acuerdo_id=p.acuerdo_id AND saldo<0)
  THEN RAISE EXCEPTION 'Imputación de cuota inválida' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER pago_imputado AFTER INSERT ON pagos_suscripcion DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.acuerdo_id IS NOT NULL) EXECUTE FUNCTION verificar_imputaciones();
CREATE CONSTRAINT TRIGGER imputacion_valida AFTER INSERT ON imputaciones_suscripcion DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION verificar_imputaciones();
REVOKE ALL ON FUNCTION verificar_imputaciones(),verificar_plan_cuotas() FROM PUBLIC;

CREATE FUNCTION acuerdos_de(solo uuid DEFAULT NULL) RETURNS TABLE(tenant_id uuid,acuerdo jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT DISTINCT ON (a.tenant_id) a.tenant_id, jsonb_build_object(
    'id',a.id,'desde',a.desde,'hasta',a.hasta,'moneda',a.moneda,'precio',a.precio::text,
    'saldo',a.saldo::text,'proximo',a.proximo,'cubierto',a.cubierto,
    'cuotas',(SELECT jsonb_agg(jsonb_build_object('numero',q.numero,'vencimiento',q.vencimiento,
      'hasta',q.hasta,'importe',q.importe::text,'saldo',q.saldo::text) ORDER BY q.numero)
      FROM saldos_cuotas q WHERE q.tenant_id=a.tenant_id AND q.acuerdo_id=a.id))
  FROM saldos_acuerdos a
  WHERE (solo IS NULL OR a.tenant_id=solo) AND
    ((is_super_admin() AND NOT es_soporte()) OR (ctx_rol()='admin' AND ctx_tenant_id()=a.tenant_id))
  ORDER BY a.tenant_id, (a.saldo>0) DESC,a.hasta DESC
$$;
REVOKE ALL ON FUNCTION acuerdos_de(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION acuerdos_de(uuid) TO app_rt;

-- Vence sigue siendo el último día cubierto. El vencimiento de la próxima
-- cuota es otra fecha y puede caer al día siguiente.
CREATE OR REPLACE FUNCTION cuentas(hoy date, solo uuid DEFAULT NULL)
RETURNS TABLE(tenant_id uuid, estado text, vence date, moneda text, precio numeric, precio_propio boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id,
    CASE WHEN c.baja_at IS NOT NULL THEN 'baja' WHEN t.estado = 'suspendido' THEN 'suspendida' WHEN v.vence IS NULL THEN 'sin_vencimiento'
      WHEN v.vence < hoy THEN 'vencida' WHEN pagado.hasta >= hoy THEN 'al_dia' ELSE 'prueba' END,
    v.vence, CASE WHEN x.propio THEN c.precio_moneda ELSE p.moneda END,
    CASE WHEN x.propio THEN c.precio WHEN t.ciclo = 'anual' THEN p.precio_anual ELSE p.precio_mensual END, x.propio
  FROM tenants t LEFT JOIN clientes c ON c.tenant_id = t.id LEFT JOIN planes p ON p.id = t.plan_id
  LEFT JOIN LATERAL (
    SELECT greatest(
      (SELECT max(hasta) FROM pagos_suscripcion WHERE tenant_id=t.id AND anulado_at IS NULL AND acuerdo_id IS NULL),
      (SELECT max(a.cubierto) FROM saldos_acuerdos a WHERE a.tenant_id=t.id)
    ) AS hasta
  ) pagado ON true
  CROSS JOIN LATERAL (SELECT greatest(t.prueba_hasta, pagado.hasta) AS vence) v
  CROSS JOIN LATERAL (SELECT coalesce(c.precio_ciclo = t.ciclo AND (c.precio_hasta IS NULL OR c.precio_hasta >= hoy), false) AS propio) x
  WHERE (solo IS NULL OR t.id = solo) AND (ctx_rol() IN ('super_admin', 'worker') OR (ctx_rol() = 'admin' AND t.id = ctx_tenant_id()))
$$;

INSERT INTO avisos_automaticos(tipo,nombre,orden,correo,titulo_original,texto_original,variables) VALUES
 ('cuota_proxima','Cuota por vencer',8,true,'Cuota {numero} por vencer','La cuota {numero} vence el {fecha}. Quedan {importe} de esa cuota.','{inmobiliaria,numero,fecha,importe}'),
 ('cuota_vencida','Cuota vencida',9,true,'Cuota {numero} vencida','La cuota {numero} venció el {fecha}. Quedan {importe} de esa cuota.','{inmobiliaria,numero,fecha,importe}'),
 ('cuota_pago','Pago a cuenta del año',10,true,'Pago registrado','Recibimos {importe}. Saldo del acuerdo anual pendiente de pago {saldo}.','{inmobiliaria,importe,saldo}');

CREATE FUNCTION avisar_pago_cuotas(inmo uuid, importe text, saldo text) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT avisar_inmobiliaria(inmo,'cuota_pago',jsonb_build_object('importe',importe,'saldo',saldo),'/cuenta')
  WHERE is_super_admin() AND NOT es_soporte()
$$;
REVOKE ALL ON FUNCTION avisar_pago_cuotas(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION avisar_pago_cuotas(uuid,text,text) TO app_rt;

CREATE OR REPLACE FUNCTION avisar_suscripciones(hoy date) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n avisos_suscripcion; total integer := 0; fecha text; nombre text; q record;
BEGIN
  IF ctx_rol() IS DISTINCT FROM 'worker' THEN RAISE EXCEPTION 'Operación no permitida' USING ERRCODE = '42501'; END IF;
  FOR q IN
    WITH nuevas AS (
      INSERT INTO avisos_cuotas(tenant_id,acuerdo_id,numero,vencida)
      SELECT s.tenant_id,s.acuerdo_id,s.numero,s.vencimiento<hoy
      FROM saldos_cuotas s JOIN acuerdos_suscripcion a ON a.id=s.acuerdo_id AND a.tenant_id=s.tenant_id
      JOIN tenants t ON t.id=a.tenant_id LEFT JOIN clientes cl ON cl.tenant_id=t.id
      WHERE a.anulado_at IS NULL AND t.estado='activo' AND cl.baja_at IS NULL
        AND s.saldo>0 AND s.vencimiento<=hoy+5
      ON CONFLICT DO NOTHING RETURNING *
    )
    SELECT x.*,s.vencimiento,s.saldo,a.moneda,t.nombre FROM nuevas x JOIN saldos_cuotas s USING(tenant_id,acuerdo_id,numero)
    JOIN acuerdos_suscripcion a ON a.id=x.acuerdo_id JOIN tenants t ON t.id=x.tenant_id
  LOOP
    fecha := to_char(q.vencimiento,'DD/MM/YYYY');
    total := total + avisar_inmobiliaria(q.tenant_id,CASE WHEN q.vencida THEN 'cuota_vencida' ELSE 'cuota_proxima' END,
       jsonb_build_object('numero',q.numero,'fecha',fecha,'importe',q.moneda||' '||replace(q.saldo::text,'.',',')),'/cuenta')
      + avisar_plataforma(CASE WHEN q.vencida THEN 'vencido' ELSE 'por_vencer' END,
        CASE WHEN q.vencida THEN 'Cuota vencida' ELSE 'Cuota por vencer' END,
        q.nombre||' · Cuota '||q.numero||CASE WHEN q.vencida THEN ' venció el ' ELSE ' vence el ' END||fecha||'.',
        '/inmobiliarias/'||q.tenant_id||'?seccion=suscripcion');
  END LOOP;

  FOR n IN INSERT INTO avisos_suscripcion(tenant_id, vence, vencida)
    SELECT c.tenant_id, c.vence, c.vence < hoy FROM cuentas(hoy) c
    WHERE c.estado IN ('prueba','al_dia','vencida') AND c.vence<=hoy+5
      AND NOT EXISTS (SELECT FROM saldos_acuerdos a WHERE a.tenant_id=c.tenant_id AND a.saldo>0)
    ON CONFLICT DO NOTHING RETURNING *
  LOOP
    fecha := to_char(n.vence, 'DD/MM/YYYY'); nombre := (SELECT t.nombre FROM tenants t WHERE t.id = n.tenant_id);
    total := total + avisar_inmobiliaria(n.tenant_id, CASE WHEN n.vencida THEN 'vencido' ELSE 'por_vencer' END, jsonb_build_object('fecha', fecha), '/cuenta')
      + CASE WHEN n.vencida THEN avisar_plataforma('vencido', 'Plan vencido', nombre || ': el plan venció el ' || fecha || '.', '/inmobiliarias/' || n.tenant_id || '?seccion=suscripcion')
        ELSE avisar_plataforma('por_vencer', 'Plan por vencer', nombre || ': el plan vence el ' || fecha || '.', '/inmobiliarias/' || n.tenant_id || '?seccion=suscripcion') END;
  END LOOP;
  RETURN total;
END $$;
COMMIT;
