-- EL ENVASE QUE TRAE UNIDADES (15/12/2026, pedido de Lucas: el maple de 30 huevos).
-- La pantalla y la API ya aceptaban 'u' en «Qué trae el envase», pero el CHECK de
-- 0140 solo dejaba g/kg/ml/l y el guardado fallaba con error del servidor.
ALTER TABLE "coffit_ingredientes" DROP CONSTRAINT IF EXISTS "coffit_ingredientes_contenido_unidad_check";
--> statement-breakpoint
ALTER TABLE "coffit_ingredientes" ADD CONSTRAINT "coffit_ingredientes_contenido_unidad_check"
  CHECK ("contenido_unidad" IN ('g', 'kg', 'ml', 'l', 'u'));
