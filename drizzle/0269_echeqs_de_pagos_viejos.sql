-- LOS ECHEQS DE SEIS PAGOS VIEJOS (26/12/2026, pedido del dueño: «agregámelos para que me tome bien y aparezca bien, que no
-- se duplique nada»). Se registraron como pago con medio echeq antes de la 0268 y nunca entraron en Proveedores › Echeqs.
-- Los datos salen de los comprobantes del Banco de Formosa que pasó Lucas. Cada echeq nace atado a su pago (`pago_id`, con
-- `del_pago` en false): espera al banco, el saldo del proveedor no se mueve y «Ya debitado» no registra otro pago.
--   · QNM ya se debitó el 21/12: entra como cobrado.
--   · CUARTO CRECIENTE #592 se había cargado por $1.809.004 y el papel dice $1.189.004: se corrige el pago.
--   · TRUST FOODS: el pago #446 es el de la factura 0001-7786. Se le aplica, y se cae el pendiente PEND-154 (la misma deuda).
--   · CGA: el echeq N° 232 ($1.213.017) repite al N° 1855 ($1.213.017,60), ya cobrado: se anula.
--   · GOMEZ: el echeq de $1.872.368,28 ya estaba; solo se le completa el número.
--
-- A prueba de producción: cada caso va aparte. Si algo no está como se relevó no lo toca y deja el motivo en Auditoría;
-- la migración nunca frena el arranque de la API.
DO $$
DECLARE
  r record;
  p record;
  falta float8;
  n int;
  nota constant text := 'Cargado del comprobante del banco. Hecho por Claude a pedido de Lucas (26/12/2026).';
BEGIN
  -- Base sin estos pagos (local, instalación nueva): no hay nada que cargar.
  IF NOT EXISTS (SELECT 1 FROM proveedor_pagos WHERE id IN (446, 461, 485, 492, 560, 592)) THEN RETURN; END IF;

  FOR r IN SELECT * FROM (VALUES
    (461, 152, 2038245::float8, 2038245::float8, '98305051', '2026-12-04', '2026-12-21', 'cobrado', ''),
    (560,  55,  787561,          787561,         '98305055', '2026-12-17', '2027-01-01', 'emitido', 'A nombre de LELIO GROPPONI SRL. '),
    (446, 176, 1830828,         1830828,         '98225050', '2026-12-02', '2027-01-04', 'emitido', ''),
    (485,  31, 2802940,         2802940,         '98305053', '2026-12-07', '2027-01-08', 'emitido', ''),
    (492,  84, 4232466,         4232466,         '98305054', '2026-12-09', '2027-01-10', 'emitido', ''),
    (592,  65, 1809004,         1189004,         '98305057', '2026-12-21', '2027-01-22', 'emitido', '')
  ) AS v(pago, prov, cargado, papel, numero, emision, cobro, estado, extra) LOOP
    BEGIN
      SELECT * INTO p FROM proveedor_pagos WHERE id = r.pago FOR UPDATE;
      IF p.id IS NULL OR p.estado <> 'activo' OR p.proveedor_id IS DISTINCT FROM r.prov OR p.medio <> 'echeq'
         OR EXISTS (SELECT 1 FROM pago_formas f WHERE f.pago_id = r.pago)
         OR (abs(p.importe - r.papel) > 0.01 AND abs(p.importe - r.cargado) > 0.01)
      THEN RAISE EXCEPTION 'el pago no está como se relevó'; END IF;
      IF EXISTS (SELECT 1 FROM proveedor_echeqs e WHERE e.pago_id = r.pago OR (e.estado <> 'anulado'
                   AND (e.numero = r.numero OR (e.proveedor_id = r.prov AND abs(e.importe - r.papel) < 1))))
      THEN RAISE EXCEPTION 'ese echeq ya está en la cartera'; END IF;

      IF abs(p.importe - r.papel) > 0.01 THEN
        IF p.aplicado > r.papel + 0.009 THEN RAISE EXCEPTION 'el pago tiene aplicado más que el importe del papel'; END IF;
        UPDATE proveedor_pagos SET importe = r.papel WHERE id = r.pago;
        INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
        VALUES ('proveedor', r.prov, 'Pago modificado',
          'Pago #' || r.pago || ' · Hecho por Claude a pedido de Lucas (26/12/2026): se había cargado mal, el echeq N° ' || r.numero || ' es por menos',
          'Importe',
          '$' || translate(to_char(p.importe, 'FM999,999,990.00'), ',.', '.,'),
          '$' || translate(to_char(r.papel, 'FM999,999,990.00'), ',.', '.,'));
      END IF;

      INSERT INTO proveedor_echeqs (numero, banco, importe, fecha_emision, fecha_venc, proveedor_id, pago_id, del_pago, estado, obs)
      VALUES (r.numero, 'Banco de Formosa', r.papel,
              r.emision::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires',
              r.cobro::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires',
              r.prov, r.pago, false, r.estado::estado_echeq, r.extra || nota);
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
      VALUES ('proveedor', r.prov, 'Echeqs', left('Intento de Claude a pedido de Lucas (26/12/2026). No se tocó: ' || SQLERRM, 300),
              'NO se cargó el echeq N° ' || r.numero || ' del pago #' || r.pago, '', '');
    END;
  END LOOP;

  /* TRUST FOODS: el pago #446 a su factura (lo mismo que hace «Aplicar a facturas»), y el pendiente repetido se cae. */
  BEGIN
    SELECT c.total - c.pagado + coalesce((SELECT sum(CASE WHEN x.tipo = 'nota_debito' THEN x.total ELSE -x.total END) FROM comprobantes x
             WHERE x.ref_comprobante_id = c.id AND x.estado = 'confirmado' AND x.tipo IN ('nota_credito', 'nota_debito')), 0)
      INTO falta FROM comprobantes c
     WHERE c.id = 268 AND c.proveedor_id = 176 AND c.tipo = 'factura' AND c.estado = 'confirmado' AND abs(c.pagado) < 0.01 FOR UPDATE;
    IF falta IS NULL OR abs(falta - 1750989.07) > 0.01
       OR NOT EXISTS (SELECT 1 FROM proveedor_pagos WHERE id = 446 AND estado = 'activo' AND proveedor_id = 176 AND destino = 'mercaderia'
                        AND abs(importe - 1830828) < 0.01 AND abs(aplicado) < 0.01)
       OR NOT EXISTS (SELECT 1 FROM proveedor_echeqs WHERE id = 32 AND proveedor_id = 176 AND estado = 'pendiente' AND pago_id IS NULL)
       OR (SELECT count(*) FROM proveedor_compromisos WHERE echeq_id = 32 OR comprobante_id = 268) <> 1
       OR NOT EXISTS (SELECT 1 FROM proveedor_compromisos WHERE echeq_id = 32 AND comprobante_id = 268 AND NOT pagado)
    THEN RAISE EXCEPTION 'la factura 0001-7786, el pago #446 o el pendiente no están como se relevaron'; END IF;
    INSERT INTO proveedor_imputaciones (pago_id, comprobante_id, importe, usuario_id)
    SELECT 446, 268, 1750989.07, usuario_id FROM proveedor_pagos WHERE id = 446;
    UPDATE proveedor_pagos SET aplicado = 1750989.07 WHERE id = 446;
    UPDATE comprobantes SET pagado = 1750989.07 WHERE id = 268;
    UPDATE proveedor_compromisos SET pagado = true, pago_id = 446, echeq_id = NULL WHERE echeq_id = 32;
    UPDATE proveedor_echeqs SET estado = 'anulado',
           obs = 'No se hizo aparte: la factura se pagó con el echeq N° 98225050 (pago #446). Hecho por Claude a pedido de Lucas (26/12/2026).'
     WHERE id = 32;
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('proveedor', 176, 'Echeqs', 'Hecho por Claude a pedido de Lucas (26/12/2026): el pendiente PEND-154 repetía la deuda que paga el echeq N° 98225050',
            'Pago #446', 'Sin aplicar', 'Aplicado a la Factura A 0001-00007786 por $1.750.989,07');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('proveedor', 176, 'Echeqs', left('Intento de Claude a pedido de Lucas (26/12/2026). No se tocó: ' || SQLERRM, 300),
            'NO se aplicó el pago #446 a la factura 0001-7786', '', '');
  END;

  /* CGA: el N° 232 repite al N° 1855, que ya se cobró. */
  UPDATE proveedor_echeqs e SET estado = 'anulado',
         obs = btrim(e.obs || ' Repetido: es el mismo que el N° 1855, ya cobrado (pago #406). Anulado por Claude a pedido de Lucas (26/12/2026).')
   WHERE e.id = 21 AND e.proveedor_id = 55 AND e.numero = '232' AND e.estado = 'emitido' AND e.pago_id IS NULL AND abs(e.importe - 1213017) < 0.01
     AND NOT EXISTS (SELECT 1 FROM proveedor_compromisos k WHERE k.echeq_id = e.id)
     AND EXISTS (SELECT 1 FROM proveedor_echeqs o WHERE o.id = 23 AND o.proveedor_id = 55 AND o.estado = 'cobrado' AND o.pago_id = 406);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
  VALUES ('proveedor', 55, 'Echeqs', 'Hecho por Claude a pedido de Lucas (26/12/2026): repetía al N° 1855, ya cobrado',
          CASE WHEN n = 1 THEN 'Echeq N° 232 de $1.213.017' ELSE 'NO se anuló el echeq N° 232: no estaba como se relevó' END,
          CASE WHEN n = 1 THEN 'Emitido' ELSE '' END, CASE WHEN n = 1 THEN 'Anulado' ELSE '' END);

  /* GOMEZ: ya estaba en la cartera, sin número. */
  UPDATE proveedor_echeqs SET numero = '98305059', banco = CASE WHEN banco = '' THEN 'Banco de Formosa' ELSE banco END
   WHERE id = 36 AND proveedor_id = 102 AND numero = '' AND estado IN ('emitido', 'entregado') AND abs(importe - 1872368.28) < 0.01
     AND NOT EXISTS (SELECT 1 FROM proveedor_echeqs o WHERE o.numero = '98305059' AND o.estado <> 'anulado');
END $$;
