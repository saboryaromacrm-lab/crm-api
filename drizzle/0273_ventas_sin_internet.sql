-- VENDER SIN INTERNET (0273, pedido del dueño: «que mi sistema trabaje sin internet si se corta»). La caja guarda la
-- venta en la PC y la sube cuando vuelve la conexión.
-- `clave_local` es el nombre propio que la PC le puso a esa venta: única, así subirla dos veces no la duplica nunca.
-- `sin_internet` dice cuándo se vendió y cuándo se subió (y qué conviene revisar); vacío = venta común.
ALTER TABLE "ventas" ADD COLUMN IF NOT EXISTS "clave_local" uuid;
ALTER TABLE "ventas" ADD COLUMN IF NOT EXISTS "sin_internet" text NOT NULL DEFAULT '';
-- La fecha con que ARCA emitió la factura: puede no ser la de la venta (se vendió sin internet, o ARCA estaba caído)
-- y es la que llevan el papel y el QR. Vacía = la de la venta.
ALTER TABLE "ventas" ADD COLUMN IF NOT EXISTS "factura_fecha" timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_ventas_clave_local" ON "ventas" ("clave_local") WHERE "clave_local" IS NOT NULL;
