-- CUÁNDO SE ENVIÓ EL PEDIDO (22/12/2026, Lucas: «cuando dice enviado así en verde, que ahí me muestre chico también en una
-- línea hace cuánto se envió el pedido»). Hasta ahora «pedido enviado» era un sí/no. Se anota el momento en que se marca;
-- se borra cuando se desmarca o la tarjeta cambia de columna (igual que el sí/no).
ALTER TABLE "pedidos_proveedor" ADD COLUMN IF NOT EXISTS "pedido_enviado_en" timestamptz;
--> statement-breakpoint
-- Los que ya estaban enviados: la última vez que se mandó la orden de pedido de esa tarjeta, o si no el último mensaje de
-- pedido del proveedor posterior a la tarjeta. Los que se tildaron a mano sin mandar nada quedan sin fecha.
UPDATE "pedidos_proveedor" p SET "pedido_enviado_en" = coalesce(
  (SELECT max(e.fecha) FROM "pedidos_proveedor_enviados" e WHERE e.pedido_id = p.id),
  (SELECT u.fecha FROM "ultimo_pedido_proveedor" u WHERE u.proveedor_id = p.proveedor_id AND u.fecha >= p.fecha_alta)
)
WHERE p.pedido_enviado AND p.estado = 'solicitado' AND p.pedido_enviado_en IS NULL;
