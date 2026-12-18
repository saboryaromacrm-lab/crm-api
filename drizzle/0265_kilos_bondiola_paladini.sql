-- KILOS DEL PAPEL DE LA BONDIOLA (18/12/2026, Lucas: «sí, son 20,140 kg, arreglalo»). En la FA A 0001-00437597 de
-- PALADINI (16/12) el renglón «Bondiola de cerdo paladini x20.140» quedó con 20.140 kg (veinte mil) para 1 unidad: el
-- punto del papel se tomó como de miles. Pasa a 20,14 kg; con eso Ingredientes de Coffit saca el costo del kilo real.
--
-- A prueba de producción: si el renglón no está exactamente así, no toca NADA y deja el motivo en Auditoría — la
-- migración nunca frena el arranque de la API.
DO $$
DECLARE
  r record;
BEGIN
  BEGIN
    SELECT ci.id, c.proveedor_id INTO r
      FROM comprobante_items ci JOIN comprobantes c ON c.id = ci.comprobante_id
     WHERE ci.comprobante_id = 305 AND ci.producto_id = 3121 AND ci.cantidad = 1 AND ci.kg_papel = 20140
       AND c.numero = 437597;
    IF r.id IS NULL THEN RAISE EXCEPTION 'el renglón de la bondiola no está como se relevó (20.140 kg, 1 u)'; END IF;
    IF (SELECT count(*) FROM comprobante_items WHERE comprobante_id = 305 AND producto_id = 3121) <> 1 THEN
      RAISE EXCEPTION 'la bondiola aparece más de una vez en la factura';
    END IF;

    UPDATE comprobante_items SET kg_papel = 20.14 WHERE id = r.id;

    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('proveedor', r.proveedor_id, 'Factura modificada',
      'FA A 0001-00437597 · Bondiola de cerdo paladini · Hecho por Claude a pedido de Lucas (18/12/2026): el papel dice 20,140 kg',
      'Kilos del papel', '20.140 kg', '20,14 kg');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('proveedor', 0, 'Factura modificada',
      'Intento de Claude a pedido de Lucas (18/12/2026). No se tocó nada: ' || SQLERRM,
      'NO se corrigieron los kilos de la bondiola (FA 0001-00437597 de Paladini)', '', '');
  END;
END $$;
