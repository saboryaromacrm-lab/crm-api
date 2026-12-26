-- LOS KILOS DEL PAPEL ESCRITOS EN GRAMOS (26/12/2026, hecho por Claude; ver `cafeteria/kilos-papel.ts`).
-- En la factura de Paladini 0001-00437596 cinco renglones tienen los kilos en gramos (12.000 por 12 kg): Coffit
-- recibía esos costos mil veces más baratos. Ninguna unidad pesa 100 kg o más: esos números son gramos.
-- No cambia importes, stock ni deuda: solo los kilos con los que se saca el costo por kg.
WITH mal AS (
  SELECT ci.id, ci.comprobante_id, ci.kg_papel AS antes
    FROM comprobante_items ci JOIN productos p ON p.id = ci.producto_id
   WHERE p.tipo <> 'granel' AND ci.cantidad > 0 AND ci.kg_papel / ci.cantidad >= 100
), hecho AS (
  UPDATE comprobante_items ci SET kg_papel = round(mal.antes::numeric) / 1000 FROM mal WHERE ci.id = mal.id
  RETURNING ci.comprobante_id, ci.producto_id, mal.antes, ci.kg_papel AS despues
)
INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
SELECT 'producto', producto_id, 'Coffit', 'Hecho por Claude a pedido de Lucas (26/12/2026): los kilos del papel estaban en gramos (comprobante #' || comprobante_id || ')',
       'Kilos del papel', antes::text, despues::text
  FROM hecho;
