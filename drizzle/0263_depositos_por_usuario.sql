-- DEPÓSITOS POR USUARIO, NO POR ROL (17/12/2026, pedido de Lucas: «que se haga
-- por USUARIO, no por rol, porque si no entran muchos que no tienen nada que ver»).
-- La llave `depositos.hacer` deja de ser de rol: la da la marca del usuario
-- (la suma la sesión, como `sueldos`). Nadie la hereda de su rol; el dueño
-- marca a la persona en Sistema › Usuarios.
ALTER TABLE "usuarios" ADD COLUMN "hace_depositos" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE "roles" SET "permisos" = "permisos" - 'depositos.hacer' WHERE "permisos" ? 'depositos.hacer';
