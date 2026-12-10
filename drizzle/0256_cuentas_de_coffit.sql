-- LAS CUENTAS DE COFFIT (10/12/2026, pedido del dueño: «la cuenta que dice cafefit y coffit son cuentas de COFFIT, esos
-- pagos solo me tienen que habilitar cuando opto pagar con Coffit; la que dice saboryaroma es la única de Sabor y Aroma»).
-- Cada cuenta de Mis cuentas dice de qué negocio es: 'sya' (Sabor y Aroma) o 'coffit'. Una transferencia de Sabor y Aroma
-- sale solo de una cuenta suya; lo que paga Coffit («Lo pagó Coffit») sale de una cuenta de Coffit. Las de Coffit no
-- cuentan en «¿Dónde está mi plata?» (no es plata de la empresa).
-- Arranca marcando de Coffit las que se llaman así (en producción: «coffit» y «cafefit. maca»). Los pagos viejos no se
-- tocan acá.
ALTER TABLE cuentas_propias ADD COLUMN IF NOT EXISTS negocio text NOT NULL DEFAULT 'sya';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_cuentas_propias_negocio') THEN
    ALTER TABLE cuentas_propias ADD CONSTRAINT ck_cuentas_propias_negocio CHECK (negocio IN ('sya', 'coffit'));
  END IF;
END $$;
UPDATE cuentas_propias SET negocio = 'coffit', es_mercado_pago = false
 WHERE negocio = 'sya' AND (lower(nombre) LIKE '%coffit%' OR lower(nombre) LIKE '%cafefit%');
