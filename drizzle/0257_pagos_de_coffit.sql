-- PAGOS DE COFFIT QUE QUEDARON COMO DE SABOR Y AROMA (10/12/2026, relevamiento pedido por el dueño: «cafefit y coffit son
-- cuentas de COFFIT»). Tres pagos salieron de «cafefit. maca» (cuenta de Coffit) y se registraron como transferencias de
-- Sabor y Aroma: la cuenta con Coffit no los veía a su favor.
--   · #257 MILKAUT $157.125,03 y #496 LA SERENISIMA $1.861.568,36 → pasan enteros a «Lo pagó Coffit».
--   · #462 JOTABE $944.779,94 (mixto: $335.236 desde cafefit. maca + $609.543,94 desde saboryaroma) → queda el pago de
--     Sabor y Aroma por $609.543,94 y nace un «Lo pagó Coffit» por $335.236, los dos aplicados a la misma factura.
-- Las facturas siguen pagadas igual y el proveedor ve el mismo total. La cuenta con Coffit baja $2.353.929,39 (a su favor).
-- Los pagos #139 y #161 (coffit, 29/10 y 2/11) NO se tocan: son anteriores al ajuste a cero del 16/11.
--
-- A prueba de producción: si algún pago no está exactamente como se relevó, o la cuenta con Coffit está cerrada o
-- conciliada en esas fechas, no toca NADA y deja el motivo en Auditoría — la migración nunca frena el arranque de la API.
DO $$
DECLARE
  cafefit int;
  sya int;
  nuevo int;
  imp int;
  p record;
BEGIN
  BEGIN
    SELECT id INTO cafefit FROM cuentas_propias WHERE negocio = 'coffit' AND lower(nombre) LIKE 'cafefit%';
    SELECT id INTO sya FROM cuentas_propias WHERE negocio = 'sya' AND lower(nombre) = 'saboryaroma';
    IF cafefit IS NULL OR sya IS NULL THEN RAISE EXCEPTION 'no están las cuentas «cafefit. maca» (Coffit) y «saboryaroma»'; END IF;

    /* #257 y #496: enteros, de un solo medio, desde cafefit. maca. */
    FOR p IN SELECT * FROM (VALUES (257, 157125.03::float8), (496, 1861568.36::float8)) AS v(id, importe) LOOP
      IF NOT EXISTS (
        SELECT 1 FROM proveedor_pagos x WHERE x.id = p.id AND x.estado = 'activo' AND x.medio = 'transferencia'
           AND x.cuenta_propia_id = cafefit AND abs(x.importe - p.importe) < 0.01 AND abs(x.aplicado - p.importe) < 0.01
           AND x.cambio_por IS NULL AND x.caja_movimiento_id IS NULL AND x.venta_pago_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM pago_formas f WHERE f.pago_id = x.id)
      ) THEN RAISE EXCEPTION 'el pago #% no está como se relevó', p.id; END IF;
    END LOOP;

    /* #462: mixto, las dos partes exactas, una sola aplicación por el total. */
    IF NOT EXISTS (
      SELECT 1 FROM proveedor_pagos x WHERE x.id = 462 AND x.estado = 'activo' AND abs(x.importe - 944779.94) < 0.01
         AND abs(x.aplicado - 944779.94) < 0.01 AND x.caja_movimiento_id IS NULL AND x.cambio_por IS NULL AND x.venta_pago_id IS NULL
    ) OR (SELECT count(*) FROM pago_formas WHERE pago_id = 462) <> 2
      OR NOT EXISTS (SELECT 1 FROM pago_formas WHERE pago_id = 462 AND medio = 'transferencia' AND cuenta_propia_id = cafefit AND abs(importe - 335236) < 0.01)
      OR NOT EXISTS (SELECT 1 FROM pago_formas WHERE pago_id = 462 AND medio = 'transferencia' AND cuenta_propia_id = sya AND abs(importe - 609543.94) < 0.01)
      OR (SELECT count(*) FROM proveedor_imputaciones WHERE pago_id = 462 AND comprobante_id IS NOT NULL AND abs(importe - 944779.94) < 0.01) <> 1
      OR (SELECT count(*) FROM proveedor_imputaciones WHERE pago_id = 462) <> 1
    THEN RAISE EXCEPTION 'el pago #462 no está como se relevó'; END IF;

    /* Ninguno salió del Cash Flow (eso movería la caja del dueño). */
    IF EXISTS (SELECT 1 FROM cashflow_movimientos WHERE pago_id IN (257, 462, 496) AND anulado_en IS NULL) THEN
      RAISE EXCEPTION 'alguno de los pagos salió del Cash Flow';
    END IF;
    /* La cuenta con Coffit no puede estar cerrada ni conciliada en esas fechas (desde el 17/11). */
    IF EXISTS (SELECT 1 FROM coffit_cierres WHERE NOT anulado AND hasta >= '2026-11-17') THEN
      RAISE EXCEPTION 'la cuenta con Coffit tiene un cierre que tapa esas fechas';
    END IF;
    IF EXISTS (SELECT 1 FROM configuracion WHERE clave = 'coffit_conciliado'
                AND ((valor->>'at')::timestamptz AT TIME ZONE 'America/Argentina/Buenos_Aires')::date > '2026-11-17') THEN
      RAISE EXCEPTION 'la cuenta con Coffit está conciliada después del 17/11';
    END IF;

    /* #257 y #496: pasan a «Lo pagó Coffit» (siguen desde cafefit. maca, que ahora es de Coffit). */
    UPDATE proveedor_pagos SET
      medio = 'pago_coffit',
      concepto = left('Lo pagó Coffit · ' || concepto, 300),
      observaciones = btrim(observaciones || ' Corregido el 10/12/2026: lo pagó Coffit desde «cafefit. maca» y se había registrado como transferencia de Sabor y Aroma. Hecho por Claude a pedido de Lucas.')
    WHERE id IN (257, 496);

    /* #462: el de Sabor y Aroma queda por lo suyo; nace el de Coffit por su parte. */
    SELECT id INTO imp FROM proveedor_imputaciones WHERE pago_id = 462;
    UPDATE proveedor_pagos SET
      importe = 609543.94, aplicado = 609543.94, medio = 'transferencia', cuenta_propia_id = sya, cuenta_a_mano = NULL,
      observaciones = btrim(observaciones || ' Corregido el 10/12/2026: era mixto, $335.236 los pagó Coffit desde «cafefit. maca» (ahora es el pago «Lo pagó Coffit» aparte). Hecho por Claude a pedido de Lucas.')
    WHERE id = 462;
    DELETE FROM pago_formas WHERE pago_id = 462;
    UPDATE proveedor_imputaciones SET importe = 609543.94 WHERE id = imp;
    INSERT INTO proveedor_pagos (fecha, creado_en, proveedor_id, medio, importe, destino, aplicado, concepto, referencia,
                                 sucursal_id, usuario_id, estado, observaciones, cuenta_propia_id)
    SELECT fecha, now(), proveedor_id, 'pago_coffit', 335236, destino, 335236, left('Lo pagó Coffit · ' || concepto, 300), referencia,
           sucursal_id, usuario_id, 'activo',
           'Su parte, junto con el pago #462 de Sabor y Aroma. Separado el 10/12/2026 (estaba dentro del #462). Hecho por Claude a pedido de Lucas.',
           cafefit
      FROM proveedor_pagos WHERE id = 462
    RETURNING id INTO nuevo;
    INSERT INTO proveedor_imputaciones (pago_id, comprobante_id, importe, fecha, usuario_id)
    SELECT nuevo, comprobante_id, 335236, fecha, usuario_id FROM proveedor_imputaciones WHERE id = imp;

    /* Auditoría del proveedor, como «Modificar el pago». */
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    SELECT 'proveedor', x.proveedor_id, 'Pago modificado',
           'Pago #' || x.id || ' · Hecho por Claude a pedido de Lucas (10/12/2026): salió de una cuenta de Coffit',
           'Cómo se pagó',
           'Transferencia desde cafefit. maca $' || translate(to_char(x.importe, 'FM999,999,990.00'), ',.', '.,'),
           'Lo pagó Coffit desde cafefit. maca $' || translate(to_char(x.importe, 'FM999,999,990.00'), ',.', '.,')
      FROM proveedor_pagos x WHERE x.id IN (257, 496);
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    SELECT 'proveedor', x.proveedor_id, 'Pago modificado',
           'Pago #462 · Hecho por Claude a pedido de Lucas (10/12/2026): la parte de cafefit. maca era de Coffit',
           'Cómo se pagó',
           'Mixto: transferencia desde cafefit. maca $335.236,00 + transferencia desde saboryaroma $609.543,94',
           'Transferencia desde saboryaroma $609.543,94 + pago #' || nuevo || ' «Lo pagó Coffit» desde cafefit. maca $335.236,00'
      FROM proveedor_pagos x WHERE x.id = 462;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('cuenta_propia', coalesce(cafefit, 0), 'Mis cuentas',
      'Intento de Claude a pedido de Lucas (10/12/2026). No se tocó nada: ' || SQLERRM,
      'NO se corrigieron los pagos #257, #462 y #496 (de Coffit)', '', '');
  END;
END $$;
