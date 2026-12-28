-- ENVIAR MERCADERÍA SIN QUE LA PIDAN (0272, pedido del dueño con el administrador de la Distribuidora: «si los otros
-- locales nos quieren enviar algo, nosotros tenemos que pedirles»). El local que tiene la mercadería carga el envío,
-- administración le da el visto bueno (despacha) y el destino lo recibe contando. Es la misma transferencia de siempre:
-- `es_envio` dice que la inició el origen. Las que ya existen son pedidos y quedan en false.
ALTER TABLE "transferencias" ADD COLUMN IF NOT EXISTS "es_envio" boolean NOT NULL DEFAULT false;
