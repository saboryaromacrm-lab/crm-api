-- DEPÓSITOS DEL COLABORADOR (16/12/2026, pedido de Lucas: «le paso la cuenta del
-- proveedor, le mando cuánto es y después me manda la foto del depósito»).
-- El dueño PIDE el depósito con el mismo pago de la caja central (facturas,
-- fletes, parte de Coffit) guardado en `pago`; el colaborador lo hace, sube la
-- foto y recién ahí nace el pago al proveedor y el egreso del Cash Flow.
CREATE TABLE IF NOT EXISTS "depositos" (
  "id" serial PRIMARY KEY,
  "proveedor_id" integer NOT NULL REFERENCES "proveedores"("id") ON DELETE RESTRICT,
  "cuenta_id" integer REFERENCES "proveedor_cuentas"("id") ON DELETE SET NULL,
  "importe" double precision NOT NULL CHECK ("importe" > 0),
  "pago" jsonb NOT NULL,
  "para_cuando" date,
  "nota" text NOT NULL DEFAULT '',
  "estado" text NOT NULL DEFAULT 'pendiente'
    CHECK ("estado" IN ('pendiente', 'no_pude', 'depositado', 'controlado', 'cancelado')),
  "motivo" text NOT NULL DEFAULT '',
  "pedido_por" integer REFERENCES "usuarios"("id") ON DELETE SET NULL,
  "pedido_en" timestamptz NOT NULL DEFAULT now(),
  "depositado_por" integer REFERENCES "usuarios"("id") ON DELETE SET NULL,
  "depositado_en" timestamptz,
  "fecha_deposito" date,
  "comprobante" text NOT NULL DEFAULT '',
  "cuenta_usada" text NOT NULL DEFAULT '',
  "foto_nombre" text NOT NULL DEFAULT '',
  "foto_mime" text,
  "foto_data" text,
  "movimiento_id" integer REFERENCES "cashflow_movimientos"("id") ON DELETE SET NULL,
  "error_pago" text NOT NULL DEFAULT '',
  "controlado_por" integer REFERENCES "usuarios"("id") ON DELETE SET NULL,
  "controlado_en" timestamptz,
  -- Depositado = con foto; controlado = con el pago registrado.
  CONSTRAINT "ck_depositos_foto" CHECK ("estado" NOT IN ('depositado', 'controlado') OR "foto_data" IS NOT NULL),
  CONSTRAINT "ck_depositos_controlado" CHECK ("estado" <> 'controlado' OR "movimiento_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_depositos_estado" ON "depositos" ("estado", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ux_depositos_movimiento" ON "depositos" ("movimiento_id") WHERE "movimiento_id" IS NOT NULL;
