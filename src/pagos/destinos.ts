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

/*
 * AL REVÉS: CON QUÉ SE PAGÓ CADA PAPEL (15/12/2026, pedido del dueño: «debajo de
 * la factura, que me muestre si el pago está aplicado a esa»). Cada pago ya
 * decía a qué factura fue; ahora la factura dice qué la cubre: sus pagos y las
 * notas de crédito que la referencian. Llegan en orden cronológico y salen un
 * renglón por etiqueta, sumando: las transferencias de una cuenta disponible
 * vienen todas con la misma y quedan en uno, como su renglón en el mayor.
 */
export type Aplicacion = { papel: string; origen: string; importe: number };

/** `{ papel => [{ etiqueta del pago o la NC, importe }] }`, en el orden recibido. */
export function origenesPorPapel(aplicaciones: Aplicacion[]): Map<string, DestinoPago[]> {
  const listas = new Map<string, DestinoPago[]>();
  for (const a of aplicaciones) {
    const l = listas.get(a.papel) ?? [];
    l.push({ etiqueta: a.origen, importe: a.importe });
    listas.set(a.papel, l);
  }
  return new Map([...listas].map(([papel, l]) => [papel, juntarDestinos([l])]));
}
