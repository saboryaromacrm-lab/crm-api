-- PROMO POR CANTIDAD (14/12/2026, pedido de Lucas): «productos que se venden con
-- distinto markup llevando 3 unidades del mismo producto o de distinto sabor,
-- pudiendo ser de una forma de pago». Mecánica nueva de ofertas:
--   lleva       desde cuántas unidades del GRUPO (los productos del alcance se suman entre sí)
--   porcentaje  dónde cae el precio entre el minorista (0) y el mayorista (100); 50 = el promedio
--   precio      precio final por unidad fijado a mano (> 0 pisa al porcentaje)
-- Corre solo sobre la lista minorista (la de mostrador). Nada usa el valor nuevo
-- en esta misma migración (ver 0204).
ALTER TYPE "tipo_oferta" ADD VALUE IF NOT EXISTS 'cantidad';
