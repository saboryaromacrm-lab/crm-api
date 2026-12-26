/**
 * EL RESTO QUE NO SE COBRA (26/12/2026, pedido del dueño: «si faltan menos de 10
 * pesos que no se arme nada»). Un echeq o una transferencia se hacen redondeados:
 * $787.561 por una factura de $787.561,20. Esos centavos quedaban como deuda y
 * armaban un echeq pendiente de $0,20 que nadie iba a hacer.
 *
 * Regla: si a una factura ya pagada le faltan menos de $10, queda paga. La
 * diferencia se anota sola en el estado de cuenta como «Redondeo» (un ajuste al
 * haber atado a esa factura, `proveedor_ajustes.comprobante_id`) y se saca sola si
 * el pago se desaplica o se anula. En cuenta libre no: ahí lo que falta lo cubre
 * el próximo pago.
 */
export const TOPE_REDONDEO = 10;

const EPS = 0.009;
const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Lo que se perdona de un documento que debe `debe` y al que ya se le pagó `pagado`: 0 si no corresponde. */
export function restoRedondeo(debe: number, pagado: number): number {
  const falta = money(debe - pagado);
  return pagado > EPS && falta > EPS && falta < TOPE_REDONDEO ? falta : 0;
}

/** ¿Esta parte de una factura es solo el resto de lo que ya cubre otro pago o echeq? No arma compromiso ni echeq. */
export const esRestoChico = (parte: number, total: number) => money(parte) < TOPE_REDONDEO && money(total) >= TOPE_REDONDEO;
