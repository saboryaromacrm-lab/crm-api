-- LA X3 COMBINA SABORES (15/12/2026, pedido de Lucas: «que se pueda combinar
-- siempre y cuando el precio de lista de venta es el mismo»). Con la marca de
-- la lista encendida, el mínimo de unidades se cuenta entre los productos de la
-- MISMA MARCA con el MISMO PRECIO en esa lista (2 Coca Original + 1 Zero = 3),
-- no producto por producto. Apagada por defecto: las demás listas no cambian.
ALTER TABLE "listas_venta" ADD COLUMN IF NOT EXISTS "combina_marca" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE "listas_venta" SET "combina_marca" = true WHERE lower(trim("nombre")) = 'especial x3';
