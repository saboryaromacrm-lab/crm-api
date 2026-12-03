/*
 * CON QUÉ MEDIOS SE PUEDE PAGAR UN DESCUENTO CON NOMBRE (0208, 30/10/2026).
 *
 * Antes era UN medio («Solo con Efectivo»); ahora es una lista («Efectivo o
 * Transferencia»), guardada separada por comas como en los cupones. La regla
 * del candado sigue igual: al contado y NINGÚN pago fuera de la lista. Repartir
 * entre medios de la lista está bien (mitad efectivo, mitad transferencia): los
 * dos son medios que el dueño aceptó para ese descuento.
 */

/** El orden en que se guardan y se nombran: el mismo de la caja. */
export const ORDEN_MEDIOS = [
  'efectivo', 'transferencia', 'transferencia_proveedor', 'tarjeta_debito', 'tarjeta_credito', 'cheque', 'qr', 'otro',
] as const;

const LEGIBLE: Record<string, string> = {
  efectivo: 'efectivo',
  transferencia: 'transferencia',
  transferencia_proveedor: 'transferencia a proveedor',
  tarjeta_debito: 'tarjeta de débito',
  tarjeta_credito: 'tarjeta de crédito',
  cheque: 'cheque',
  qr: 'QR / billetera',
  otro: 'otro',
};

/** Los medios de un descuento. Lee la columna vieja si la nueva está vacía (filas de antes de 0208 sin migrar). */
export function mediosDeDescuento(d: { mediosPago?: string | null; medioPago?: string | null }): string[] {
  const lista = String(d.mediosPago ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  if (lista.length) return normalizarMedios(lista);
  return d.medioPago ? [d.medioPago] : [];
}

/** Sin repetidos, solo conocidos y en el orden de la caja. */
export function normalizarMedios(lista: readonly string[]): string[] {
  const set = new Set(lista.map((m) => String(m).trim()));
  return ORDEN_MEDIOS.filter((m) => set.has(m));
}

/** «efectivo o transferencia». */
export const mediosLegibles = (medios: readonly string[]) => {
  const n = medios.map((m) => LEGIBLE[m] ?? m);
  return n.length > 1 ? `${n.slice(0, -1).join(', ')} o ${n[n.length - 1]}` : (n[0] ?? '');
};

/** El primer pago con plata que NO es de la lista (null = todos cumplen). */
export function pagoFueraDeLista(permitidos: readonly string[], pagos: readonly { medio: string; importe: unknown }[] | null | undefined) {
  return (pagos ?? []).find((p) => Number(p.importe) > 0 && !permitidos.includes(p.medio)) ?? null;
}

/*
 * LAS PARTES DEL TICKET QUE SE PAGAN CON CIERTOS MEDIOS (3/12/2026, pedido del
 * dueño: «que una oferta sea solo en efectivo»).
 *
 * Una oferta por artículo «solo efectivo» exige que LO QUE ESTÁ EN OFERTA se
 * pague con efectivo; el resto del ticket, con cualquier medio. Es la misma
 * regla por partes del precio mayorista (1/10/2026). Con las dos a la vez
 * —una parte con efectivo, otra con efectivo o transferencia— medir cada una
 * por separado no alcanza: $50 de oferta y $50 mayorista pagados con $50 en
 * efectivo pasarían las dos cuentas y la plata no cubre las dos cosas.
 *
 * La cuenta correcta (teorema de Hall, el del reparto): para CADA grupo de
 * medios U, lo que solo se puede pagar con medios de U no puede superar lo que
 * se cargó con medios de U. Con 8 medios son a lo sumo 255 grupos. Si todas las
 * cuentas cierran, siempre hay una forma de repartir los pagos que cumple.
 */
export type ParteConMedios = { medios: readonly string[]; monto: number; nombre: string };

export function faltaPorMedios(
  partes: readonly ParteConMedios[],
  pagos: readonly { medio: string; importe: unknown }[] | null | undefined,
): { medios: string[]; exigido: number; cargado: number; nombres: string[] } | null {
  const conPlata = (pagos ?? []).filter((p) => Number(p.importe) > 0);
  const pagado = conPlata.reduce((a, p) => a + Number(p.importe), 0);
  const universo = normalizarMedios(partes.flatMap((p) => [...p.medios]));
  let peor: { medios: string[]; exigido: number; cargado: number; nombres: string[] } | null = null;
  for (let mask = 1; mask < (1 << universo.length); mask += 1) {
    const U = universo.filter((_, i) => mask & (1 << i));
    const dentro = partes.filter((p) => p.monto > 0 && p.medios.every((m) => U.includes(m)));
    if (!dentro.length) continue;
    /* Lo exigido nunca supera lo que se paga: pagar TODO con esos medios
     * siempre cumple, aunque el redondeo de las partes diera un centavo de más. */
    const exigido = Math.round(Math.min(dentro.reduce((a, p) => a + p.monto, 0), pagado) * 100) / 100;
    const cargado = Math.round(conPlata.filter((p) => U.includes(p.medio)).reduce((a, p) => a + Number(p.importe), 0) * 100) / 100;
    const falta = exigido - cargado;
    if (falta > 0.01 && (!peor || falta > peor.exigido - peor.cargado + 0.001)) {
      peor = { medios: U, exigido, cargado, nombres: [...new Set(dentro.map((p) => p.nombre))] };
    }
  }
  return peor;
}
