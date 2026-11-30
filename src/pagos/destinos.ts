/*
 * A QUÉ PAPELES FUE UN PAGO (30/11/2026, pedido del dueño: «que aclare en
 * alguna parte del ítem a qué factura fue aplicado el pago»).
 *
 * Cada pago trae sus destinos de `PagosProveedorService.destinosDe`. Las
 * transferencias de una cuenta disponible salen juntas en el estado de cuenta
 * (un renglón por cuenta): sus destinos se juntan por papel, sumando.
 */
export type DestinoPago = { etiqueta: string; importe: number };

const centavos = (n: number) => Math.round((Number(n) || 0) * 100);

/** Los destinos de varios pagos como si fueran uno: un renglón por papel, en el orden en que aparecen. */
export function juntarDestinos(listas: DestinoPago[][]): DestinoPago[] {
  const porPapel = new Map<string, number>();
  for (const lista of listas) {
    for (const d of lista) porPapel.set(d.etiqueta, (porPapel.get(d.etiqueta) ?? 0) + centavos(d.importe));
  }
  return [...porPapel].map(([etiqueta, c]) => ({ etiqueta, importe: c / 100 }));
}
