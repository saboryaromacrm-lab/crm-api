-- «¿Dónde está mi plata?» por mes (2/12/2026, pedido del dueño: «quiero una vista POR MES, para saber cómo
-- terminé exactamente un mes que elija»). El efectivo, lo que te deben y lo que debés se arman a cualquier
-- fecha con los movimientos; el saldo de un banco no: el ERP solo lo sabe si el dueño lo carga. Para cerrar
-- un mes pasado se carga el saldo que dice el resumen AL CIERRE DE UN DÍA (no «ahora»): `al_cierre` marca
-- esos saldos, y entonces todo lo pagado o cobrado ese mismo día ya está adentro, se haya cargado cuando sea.
ALTER TABLE cuenta_saldos ADD COLUMN IF NOT EXISTS al_cierre boolean NOT NULL DEFAULT false;
