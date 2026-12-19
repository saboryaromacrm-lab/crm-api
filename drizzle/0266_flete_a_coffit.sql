-- EL FLETE DE LO DE COFFIT (18/12/2026, Lucas: «a esas compras no tengo en cuenta el flete que se pagó, y es parte del costo
-- de la mercadería a Coffit»). Cuando un renglón de flete queda atado a la factura de un proveedor, Coffit paga la parte de
-- ese flete que le toca a lo suyo. Para que ese cargo entre en la cuenta EL DÍA EN QUE SE ATÓ (y nunca en un mes ya
-- cerrado o conciliado), se anota cuándo se ató; lo hace la base sola, venga de Gastos, de Compras o de Gastos › Fletes.
ALTER TABLE "gasto_items" ADD COLUMN IF NOT EXISTS "flete_vinculado_en" timestamptz;
--> statement-breakpoint
-- Los que ya estaban atados entran hoy (en el mes abierto), nunca en un período cerrado o conciliado.
UPDATE "gasto_items" SET "flete_vinculado_en" = now() WHERE "flete_comprobante_id" IS NOT NULL AND "flete_vinculado_en" IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION anotar_flete_vinculado() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.flete_comprobante_id IS NULL THEN
    NEW.flete_vinculado_en := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    -- Al editar un gasto sus renglones se rearman (delete + insert): el que ya estaba atado trae su fecha.
    NEW.flete_vinculado_en := coalesce(NEW.flete_vinculado_en, now());
  ELSIF OLD.flete_comprobante_id IS DISTINCT FROM NEW.flete_comprobante_id THEN
    NEW.flete_vinculado_en := now();
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS tg_flete_vinculado ON "gasto_items";
--> statement-breakpoint
CREATE TRIGGER tg_flete_vinculado BEFORE INSERT OR UPDATE OF flete_comprobante_id ON "gasto_items"
  FOR EACH ROW EXECUTE FUNCTION anotar_flete_vinculado();
