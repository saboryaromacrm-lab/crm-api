-- UNIFICAR COSTA OLIVA (23) Y CARLOS OLIVAA (49) (1/12/2026, pedido del dueño: «son el mismo
-- proveedor, que quede COSTA OLIVA CARLOS y unificá todo ahí»). La cuenta disponible kayak.26.pay
-- se abrió en COSTA OLIVA y la deuda vivía en CARLOS OLIVAA: las transferencias no aparecían donde
-- se las buscaba. Queda el 23 con todo lo del 49 (facturas, pagos, cuentas disponibles, ajustes,
-- echeqs, gastos, productos, pedidos, métricas y la auditoría) y el 49 se borra.
--
-- A prueba de producción: si los dos no están con esos nombres, no hace nada; si algo no se puede
-- unir solo (el mismo número de factura en los dos, el mismo mes facturado), deshace TODO lo de
-- adentro y deja el motivo en Auditoría — la migración nunca frena el arranque de la API.
DO $$
DECLARE
  a constant int := 23;
  b constant int := 49;
  pa proveedores%ROWTYPE;
  pb proveedores%ROWTYPE;
  abierta_a int;
  abierta_b int;
  n int;
  movido text := '';
  difs text := '';
BEGIN
  SELECT * INTO pa FROM proveedores WHERE id = a AND upper(btrim(nombre)) = 'COSTA OLIVA';
  SELECT * INTO pb FROM proveedores WHERE id = b AND upper(btrim(nombre)) = 'CARLOS OLIVAA';
  IF pa.id IS NULL OR pb.id IS NULL THEN
    RAISE NOTICE 'Unificar COSTA OLIVA: no están los dos proveedores con esos nombres, no se toca nada.';
    RETURN;
  END IF;

  BEGIN
    /* Lo que no se puede unir solo: mejor no tocar nada y avisar. */
    IF EXISTS (
      SELECT 1 FROM comprobantes x JOIN comprobantes y
        ON (x.tipo, x.letra, x.punto_venta, x.numero) = (y.tipo, y.letra, y.punto_venta, y.numero)
      WHERE x.proveedor_id = a AND y.proveedor_id = b AND x.estado <> 'anulado' AND y.estado <> 'anulado'
    ) THEN
      RAISE EXCEPTION 'el mismo comprobante está cargado en los dos proveedores';
    END IF;
    IF EXISTS (
      SELECT 1 FROM facturaciones_mes x JOIN facturaciones_mes y ON x.mes = y.mes
      WHERE x.proveedor_id = a AND y.proveedor_id = b AND x.estado = 'activa' AND y.estado = 'activa'
    ) OR EXISTS (
      SELECT 1 FROM facturaciones_mes_facturas x JOIN facturaciones_mes_facturas y
        ON (x.letra, x.punto_venta, x.numero) = (y.letra, y.punto_venta, y.numero)
      WHERE x.proveedor_id = a AND y.proveedor_id = b AND x.activa AND y.activa
    ) THEN
      RAISE EXCEPTION 'el mismo mes facturado está en los dos proveedores';
    END IF;

    /* Productos que estaban en los dos: queda un solo formato por producto (el que da el precio;
     * si empatan, el más nuevo) y el historial de costos del otro pasa al que queda. */
    CREATE TEMP TABLE _formatos_repetidos ON COMMIT DROP AS
      SELECT id, first_value(id) OVER w AS queda, row_number() OVER w AS rn
      FROM producto_proveedores
      WHERE proveedor_id IN (a, b) AND producto_id IN (
        SELECT producto_id FROM producto_proveedores WHERE proveedor_id IN (a, b)
        GROUP BY producto_id HAVING count(DISTINCT proveedor_id) > 1)
      WINDOW w AS (PARTITION BY producto_id ORDER BY usar_para_precio DESC, id DESC);
    UPDATE producto_proveedor_costos c SET producto_proveedor_id = r.queda
      FROM _formatos_repetidos r WHERE r.rn > 1 AND c.producto_proveedor_id = r.id;
    DELETE FROM producto_proveedores WHERE id IN (SELECT id FROM _formatos_repetidos WHERE rn > 1);
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN movido := movido || format(' · %s formato(s) repetido(s) unido(s)', n); END IF;
    UPDATE producto_proveedores SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s producto(s)', n);

    /* Códigos de artículo: si el código ya está en COSTA OLIVA, queda ese. */
    DELETE FROM proveedor_articulos x WHERE x.proveedor_id = b
      AND EXISTS (SELECT 1 FROM proveedor_articulos y WHERE y.proveedor_id = a AND y.codigo = x.codigo);
    UPDATE proveedor_articulos SET proveedor_id = a WHERE proveedor_id = b;

    /* Una sola tarjeta abierta de pedido: si los dos tenían, las notas se juntan en la de COSTA OLIVA. */
    SELECT id INTO abierta_a FROM pedidos_proveedor WHERE proveedor_id = a AND estado <> 'recibido';
    SELECT id INTO abierta_b FROM pedidos_proveedor WHERE proveedor_id = b AND estado <> 'recibido';
    IF abierta_a IS NOT NULL AND abierta_b IS NOT NULL THEN
      UPDATE pedidos_proveedor SET notas = btrim(notas || E'\n' || (SELECT notas FROM pedidos_proveedor WHERE id = abierta_b), E'\n')
        WHERE id = abierta_a;
      UPDATE pedidos_proveedor_enviados SET pedido_id = abierta_a WHERE pedido_id = abierta_b;
      DELETE FROM pedidos_proveedor WHERE id = abierta_b;
    END IF;
    UPDATE pedidos_proveedor SET proveedor_id = a WHERE proveedor_id = b;

    /* El último pedido copiado: queda el más nuevo. */
    DELETE FROM ultimo_pedido_proveedor x WHERE x.proveedor_id IN (a, b)
      AND EXISTS (SELECT 1 FROM ultimo_pedido_proveedor y WHERE y.proveedor_id IN (a, b) AND y.proveedor_id <> x.proveedor_id AND y.fecha > x.fecha);
    DELETE FROM ultimo_pedido_proveedor WHERE proveedor_id = b AND EXISTS (SELECT 1 FROM ultimo_pedido_proveedor WHERE proveedor_id = a);
    UPDATE ultimo_pedido_proveedor SET proveedor_id = a WHERE proveedor_id = b;

    /* Métricas de compra por día: los días que estaban en los dos se suman. */
    UPDATE metricas_compra_prov_dia x SET neto = x.neto + y.neto, iva = x.iva + y.iva, total = x.total + y.total,
      comprobantes = x.comprobantes + y.comprobantes
      FROM metricas_compra_prov_dia y WHERE x.proveedor_id = a AND y.proveedor_id = b AND y.dia = x.dia;
    DELETE FROM metricas_compra_prov_dia y WHERE y.proveedor_id = b
      AND EXISTS (SELECT 1 FROM metricas_compra_prov_dia x WHERE x.proveedor_id = a AND x.dia = y.dia);
    UPDATE metricas_compra_prov_dia SET proveedor_id = a WHERE proveedor_id = b;

    /* El resto pasa entero. */
    UPDATE comprobantes SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s comprobante(s)', n);
    UPDATE proveedor_pagos SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s pago(s)', n);
    UPDATE cuentas_disponibles SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s cuenta(s) disponible(s)', n);
    UPDATE proveedor_ajustes SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s ajuste(s)', n);
    UPDATE proveedor_echeqs SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s echeq(s)', n);
    UPDATE gastos SET proveedor_id = a WHERE proveedor_id = b;
    GET DIAGNOSTICS n = ROW_COUNT; movido := movido || format(' · %s gasto(s)', n);
    UPDATE gasto_items SET flete_proveedor_id = a WHERE flete_proveedor_id = b;
    UPDATE gastos_recurrentes SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE entrega_diferencias SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE factura_lecturas SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE facturaciones_mes SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE facturaciones_mes_facturas SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE pedidos_proveedor_enviados SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE proveedor_compromisos SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE proveedor_cuentas SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE proveedor_percepciones SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE proveedor_reposiciones SET proveedor_id = a WHERE proveedor_id = b;
    UPDATE auditoria SET entidad_id = a WHERE entidad = 'proveedor' AND entidad_id = b;

    /* La ficha: manda la de COSTA OLIVA; lo que tenga vacío lo completa CARLOS OLIVAA. Lo que
     * difiere y no se puede sumar queda en la auditoría para revisarlo. */
    IF pa.condicion_iva IS DISTINCT FROM pb.condicion_iva THEN difs := difs || format(' · IVA %s', pb.condicion_iva); END IF;
    IF pa.condicion_compra IS DISTINCT FROM pb.condicion_compra THEN difs := difs || format(' · compra %s', pb.condicion_compra); END IF;
    IF pa.modo_cuenta IS DISTINCT FROM pb.modo_cuenta THEN difs := difs || format(' · cuenta %s', pb.modo_cuenta); END IF;
    IF pa.dias_pago IS NOT NULL AND pb.dias_pago IS NOT NULL AND pa.dias_pago <> pb.dias_pago THEN
      difs := difs || format(' · %s días de pago', pb.dias_pago);
    END IF;
    IF pa.porc_sin_factura IS DISTINCT FROM pb.porc_sin_factura THEN difs := difs || format(' · %s %% sin factura', pb.porc_sin_factura); END IF;

    UPDATE proveedores SET
      nombre = 'COSTA OLIVA CARLOS',
      cuit = coalesce(nullif(cuit, ''), pb.cuit),
      direccion = coalesce(nullif(direccion, ''), pb.direccion),
      telefono = coalesce(nullif(telefono, ''), pb.telefono),
      email = coalesce(nullif(email, ''), pb.email),
      letra_gasto = coalesce(letra_gasto, pb.letra_gasto),
      medio_habitual = coalesce(medio_habitual, pb.medio_habitual),
      dias_pago = coalesce(dias_pago, pb.dias_pago),
      formato_factura = coalesce(nullif(formato_factura, ''), pb.formato_factura),
      plantilla_factura = coalesce(plantilla_factura, pb.plantilla_factura),
      rubro_gasto_id = coalesce(rubro_gasto_id, pb.rubro_gasto_id),
      minimo_transferencia = CASE WHEN coalesce(minimo_transferencia, 0) = 0 THEN pb.minimo_transferencia ELSE minimo_transferencia END,
      productos_esperados = CASE WHEN coalesce(productos_esperados, 0) = 0 THEN pb.productos_esperados ELSE productos_esperados END,
      provee_mercaderia = provee_mercaderia OR pb.provee_mercaderia,
      provee_gastos = provee_gastos OR pb.provee_gastos,
      trae_mercaderia = trae_mercaderia OR pb.trae_mercaderia,
      migracion_lista = migracion_lista OR pb.migracion_lista,
      factura_mensual = factura_mensual OR pb.factura_mensual,
      es_local = es_local OR pb.es_local,
      nota_pedido = btrim(coalesce(nota_pedido, '') || E'\n' || coalesce(pb.nota_pedido, ''), E'\n'),
      nota_pedido_en = greatest(nota_pedido_en, pb.nota_pedido_en),
      nota_pedido_por = coalesce(nota_pedido_por, pb.nota_pedido_por),
      /* Conciliado: solo hasta donde lo estaban los dos. */
      conciliado_hasta = CASE WHEN conciliado_hasta IS NOT NULL AND pb.conciliado_hasta IS NOT NULL THEN least(conciliado_hasta, pb.conciliado_hasta) END,
      conciliado_por = CASE WHEN conciliado_hasta IS NOT NULL AND pb.conciliado_hasta IS NOT NULL THEN conciliado_por END,
      conciliado_at = CASE WHEN conciliado_hasta IS NOT NULL AND pb.conciliado_hasta IS NOT NULL THEN conciliado_at END
    WHERE id = a;

    DELETE FROM proveedores WHERE id = b;

    INSERT INTO auditoria (entidad, entidad_id, ambito, campo, detalle, antes, despues)
    VALUES ('proveedor', a, 'Proveedores', 'Unificado con CARLOS OLIVAA (49)',
      'Hecho por Claude a pedido de Lucas (1/12/2026): eran el mismo proveedor.'
        || CASE WHEN difs <> '' THEN ' CARLOS OLIVAA tenía distinto: ' || substr(difs, 4) || '; quedó lo de COSTA OLIVA.' ELSE '' END,
      'COSTA OLIVA (23) y CARLOS OLIVAA (49)',
      'COSTA OLIVA CARLOS (23)' || movido);
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO auditoria (entidad, entidad_id, ambito, campo, detalle, antes, despues)
    VALUES ('proveedor', a, 'Proveedores', 'NO se unificó con CARLOS OLIVAA (49)',
      'Intento de Claude a pedido de Lucas (1/12/2026). No se tocó nada: ' || SQLERRM, '', '');
  END;
END $$;
