/**
 * VUELTO EN EFECTIVO DE UNA TRANSFERENCIA (0258, 10/12/2026, pedido de Lucas).
 *
 * El caso: la venta es de $72.329, el cliente ya transfirió $87.461 (le habían
 * dicho otro total) y la caja le devuelve $15.132 en efectivo. Antes el cobro
 * no tenía cómo decirlo: se cargaba la transferencia por $72.329, la caja cerraba
 * en falta y la cuenta disponible creía haber recibido menos de lo que recibió.
 *
 * El renglón de pago lleva dos números:
 *   · `importe`: lo que paga de la venta (los pagos siguen sumando el total, y
 *     todo lo que mira «cómo se cobró» no cambia).
 *   · `vuelto`: lo que se transfirió DE MÁS y salió del cajón en efectivo.
 * Lo transferido de verdad es `importe + vuelto`: eso es lo que recibe la cuenta
 * disponible y lo que se espera ver en Mercado Pago. El vuelto sale del cajón
 * como un egreso del turno atado al renglón, así el arqueo, el cierre y los
 * cuadres del efectivo lo cuentan sin que nadie tenga que restarlo aparte.
 */

/** Solo una transferencia: el cliente decide cuánto manda. Con tarjeta o QR el monto lo pone la caja. */
export const MEDIOS_CON_VUELTO: readonly string[] = ['transferencia', 'transferencia_proveedor'];

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export const pesosAr = (n: number) =>
  `$${r2(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** El vuelto de un renglón, redondeado (0 si no tiene). */
export const vueltoDe = (p: { vuelto?: number | null }) => Math.max(0, r2(Number(p.vuelto) || 0));

/** Lo que el cliente transfirió por ese renglón: lo que paga de la venta + lo que se le devolvió. */
export const transferidoDe = (p: { importe: number; vuelto?: number | null }) => r2((Number(p.importe) || 0) + vueltoDe(p));

/**
 * Las reglas del vuelto sobre los renglones TAL COMO LLEGAN (antes de descartar
 * los de importe 0): devuelve el primer error, o null.
 */
export function errorDeVuelto(
  pagos: { medio: string; importe: number; vuelto?: number | null }[],
  condicionPago: string,
  nombreMedio: (m: string) => string = (m) => m,
): string | null {
  for (const p of pagos ?? []) {
    const v = vueltoDe(p);
    if (v <= 0) continue;
    if (!MEDIOS_CON_VUELTO.includes(p.medio)) {
      return `El vuelto en efectivo es solo para una transferencia: «${nombreMedio(p.medio)}» no lleva vuelto.`;
    }
    if (condicionPago !== 'contado') {
      return 'El vuelto en efectivo es de un cobro al contado: una venta en cuenta corriente no lleva pagos.';
    }
    if (!(Number(p.importe) > 0)) {
      return 'El vuelto va en el renglón de la transferencia que paga la venta: cargá cuánto paga de la venta y, aparte, el vuelto.';
    }
  }
  return null;
}

/** El texto del egreso del cajón: se lee solo en el arqueo, sin abrir la venta. */
export function motivoVuelto(documento: string, cliente: string, importe: number, vuelto: number) {
  const quien = String(cliente ?? '').trim();
  return `Vuelto de una transferencia · ${documento}${quien ? ` · ${quien}` : ''} · transfirió ${pesosAr(r2(importe + vuelto))} por ${pesosAr(importe)}`;
}
