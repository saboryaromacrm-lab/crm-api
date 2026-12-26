-- ECHEQ DEL PAGO (0268, pedido del dueño: «al crear un echeq desde el mismo proveedor igual tiene que mostrarse en
-- Proveedores › Echeqs, porque son echeqs también»). Un pago con medio echeq que no nace de «Cobrar» un echeq de la
-- cartera ahora crea su echeq cobrado con ese pago. `del_pago` lo marca: al anular el pago se anula (no vuelve a la
-- cartera, porque no hay papel que volver a cobrar). Los echeqs que ya existían quedan en false, como antes.
ALTER TABLE "proveedor_echeqs" ADD COLUMN IF NOT EXISTS "del_pago" boolean NOT NULL DEFAULT false;
