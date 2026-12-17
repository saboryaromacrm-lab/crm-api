-- CON LA FOTO, YA CONTROLADO (17/12/2026, pedido de Lucas: «cuando sube la foto
-- del comprobante ya dale por hecho al depósito, ya controlado»). Desde ahora el
-- pago registrado deja el depósito en «controlado» solo; los que quedaron
-- esperando el «Controlado» del dueño pasan igual (sin quién lo controló).
UPDATE "depositos" SET "estado" = 'controlado', "controlado_en" = now(), "controlado_por" = NULL
WHERE "estado" = 'depositado' AND "movimiento_id" IS NOT NULL;
