-- EL REDONDEO DE LAS FACTURAS (26/12/2026, pedido del dueño: «si faltan menos de 10 pesos que no se arme nada»).
-- Si a una factura ya pagada le faltan menos de $10, queda paga: la diferencia es un ajuste al haber atado a ella.
-- Uno por factura; lo pone y lo saca el sistema (ver `pagos/redondeo.ts`). NULL = ajuste a mano, como los de siempre.
ALTER TABLE "proveedor_ajustes" ADD COLUMN IF NOT EXISTS "comprobante_id" integer REFERENCES "comprobantes"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ux_proveedor_ajustes_redondeo" ON "proveedor_ajustes" ("comprobante_id") WHERE "comprobante_id" IS NOT NULL;
--> statement-breakpoint
-- CGA: la factura 0001-37069 ($787.561,20) se pagó con un echeq de $787.561 y armó otro pendiente de $0,20 (PEND-179).
-- Queda paga con su redondeo y ese pendiente se elimina, como pidió. Si algo no está como se relevó, no se toca nada y
-- queda dicho en Auditoría; la migración nunca frena el arranque de la API.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM proveedor_echeqs WHERE id = 35 AND numero = 'PEND-179') THEN RETURN; END IF;
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM comprobantes WHERE id = 324 AND proveedor_id = 55 AND tipo = 'factura' AND estado = 'confirmado'
                     AND abs(total - 787561.2) < 0.001 AND abs(pagado - 787561) < 0.001)
       OR EXISTS (SELECT 1 FROM comprobantes WHERE ref_comprobante_id = 324 AND estado = 'confirmado')
       OR NOT EXISTS (SELECT 1 FROM proveedor_imputaciones i JOIN proveedor_pagos p ON p.id = i.pago_id
                       WHERE i.comprobante_id = 324 AND p.id = 560 AND p.estado = 'activo' AND abs(i.importe - 787561) < 0.001)
       OR NOT EXISTS (SELECT 1 FROM proveedor_echeqs WHERE id = 35 AND proveedor_id = 55 AND estado = 'pendiente' AND pago_id IS NULL AND importe < 10)
       OR (SELECT count(*) FROM proveedor_compromisos WHERE echeq_id = 35 OR (comprobante_id = 324 AND NOT pagado)) <> 1
       OR NOT EXISTS (SELECT 1 FROM proveedor_compromisos WHERE echeq_id = 35 AND comprobante_id = 324 AND NOT pagado)
    THEN RAISE EXCEPTION 'la factura, su pago o el pendiente no están como se relevaron'; END IF;
    INSERT INTO proveedor_ajustes (proveedor_id, comprobante_id, importe, motivo)
    VALUES (55, 324, -0.2, 'Automático: a la Factura A 0001-00037069 le faltaban $0,20 y quedó paga (menos de $10). Hecho por Claude a pedido de Lucas.');
    UPDATE comprobantes SET pagado = 787561.2 WHERE id = 324;
    UPDATE proveedor_compromisos SET pagado = true, pago_id = 560, echeq_id = NULL WHERE echeq_id = 35;
    DELETE FROM proveedor_echeqs WHERE id = 35;
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('proveedor', 55, 'Echeqs', 'Hecho por Claude a pedido de Lucas (26/12/2026): eran los centavos de la Factura A 0001-00037069',
            'Echeq pendiente PEND-179', '$0,20', 'Eliminado: la factura quedó paga con un redondeo');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO auditoria (entidad, entidad_id, ambito, detalle, campo, antes, despues)
    VALUES ('proveedor', 55, 'Echeqs', left('Intento de Claude a pedido de Lucas (26/12/2026). No se tocó: ' || SQLERRM, 300),
            'NO se eliminó el echeq pendiente PEND-179 de $0,20', '', '');
  END;
END $$;
