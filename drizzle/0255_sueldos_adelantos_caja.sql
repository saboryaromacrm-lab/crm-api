-- SUELDOS: LOS ADELANTOS DE LA CAJA ENTRAN SOLOS (10/12/2026, auditoría de Sueldos con el dueño).
-- Hasta ahora había que traerlos a mano (Sueldos › Adelantos › «Traer de la caja»): mientras nadie lo hacía, A pagar
-- armaba el sobre sin descontarlos (riesgo de pagarlos dos veces). Ahora Sueldos los trae solo (src/sueldos/
-- adelantos_caja.ts) y borra los que se anulan en la caja.
-- Esta tabla guarda los que se borraron A MANO en Sueldos, para que no vuelvan a entrar: la caja de un local no
-- siempre se puede corregir (un turno cerrado no se anula) y el dueño tiene que poder sacarlo de la liquidación.
CREATE TABLE IF NOT EXISTS sue_adelantos_descartados (
  ext_id  varchar(40) PRIMARY KEY,
  quien   varchar(120) NOT NULL DEFAULT '',
  cuando  timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')
);
