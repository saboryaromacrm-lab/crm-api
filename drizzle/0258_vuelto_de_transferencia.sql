-- VUELTO EN EFECTIVO DE UNA TRANSFERENCIA (10/12/2026, pedido de Lucas).
-- Caso real: venta 0001-00008328 de $72.329; la clienta transfirió $87.461 a la
-- cuenta disponible de BEDEME SA (3 ARROYOS) y la caja le dio $15.132 en
-- efectivo. El cobro no tenía cómo decirlo: se cargaron $72.329 y la diferencia
-- quedó fuera del sistema (la caja iba a cerrar en falta y la cuenta disponible
-- creía que había recibido menos).
--
-- venta_pagos.vuelto: lo que el cliente transfirió DE MÁS por este renglón y se
--   le devolvió en efectivo. `importe` sigue siendo lo que paga de la venta (los
--   pagos suman el total, como siempre); lo transferido es importe + vuelto.
-- caja_movimientos.venta_pago_id: el egreso del cajón que nace de ese vuelto,
--   atado a su renglón (muere con la venta).

ALTER TABLE venta_pagos ADD COLUMN IF NOT EXISTS vuelto double precision NOT NULL DEFAULT 0;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_venta_pagos_vuelto') THEN
    ALTER TABLE venta_pagos ADD CONSTRAINT ck_venta_pagos_vuelto CHECK (vuelto >= 0);
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE caja_movimientos ADD COLUMN IF NOT EXISTS venta_pago_id integer REFERENCES venta_pagos(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS ux_caja_mov_venta_pago ON caja_movimientos (venta_pago_id)
  WHERE venta_pago_id IS NOT NULL AND anulado_en IS NULL;
--> statement-breakpoint
-- El caso que lo originó ya se corrigió a mano el 10/12 (egreso #141 de la caja
-- #211 + pago de un tercero #254 en la cuenta de BEDEME). Acá solo se anota, en el
-- pago de la venta y en su espejo del proveedor, que los dos pagos son UNA sola
-- transferencia. Con candados: si no es exactamente ese pago, no toca nada.
UPDATE cuenta_disponible_pagos cdp
   SET observaciones = 'Una sola transferencia de $87.461 (op. MP 193310907831): estos $72.329 cobran la venta 0001-00008328 y los $15.132 de más están en el pago de un tercero #254 (Lilian Noemi Martinez), devueltos en efectivo de la caja #211. Hecho por Claude a pedido de Lucas.'
 WHERE cdp.id = 252 AND cdp.cuenta_id = 19 AND cdp.venta_pago_id = 19238 AND cdp.importe = 72329
   AND cdp.observaciones = '' AND cdp.anulado_en IS NULL;
--> statement-breakpoint
UPDATE proveedor_pagos pp
   SET observaciones = 'Una sola transferencia de $87.461 (op. MP 193310907831) junto con el pago de un tercero de $15.132 (Lilian Noemi Martinez), que se le devolvió en efectivo de la caja #211. Hecho por Claude a pedido de Lucas.'
  FROM cuenta_disponible_pagos cdp
 WHERE cdp.id = 252 AND cdp.cuenta_id = 19 AND cdp.venta_pago_id = 19238 AND cdp.importe = 72329
   AND pp.id = cdp.proveedor_pago_id AND pp.importe = 72329 AND pp.observaciones = '' AND pp.estado = 'activo';
