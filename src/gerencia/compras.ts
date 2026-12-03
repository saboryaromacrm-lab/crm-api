/**
 * GERENCIA › COMPRAS — las reglas puras (3/12/2026, pedido del dueño: «una
 * subsección exclusiva de COMPRAS, todas las estadísticas habidas y por haber
 * con todos los filtros, de todo lo que es compras de mercadería»).
 *
 * QUÉ ES UNA COMPRA: los papeles de mercadería CONFIRMADOS que generan deuda
 * con el proveedor —factura, liquidación y nota de débito suman; la nota de
 * crédito resta—, la misma regla que Métricas (`metricas_compra_prov_dia`) y el
 * estado de cuenta. El remito no cuenta: es mercadería que todavía no se
 * facturó (cuando llega su factura o liquidación, entra por ahí).
 *
 * CON FACTURA Y SIN FACTURA: la liquidación (o cualquier papel con letra X) es
 * la compra sin factura; todo lo demás, con factura.
 *
 * EL NETO DE CADA RENGLÓN: su subtotal llevado al neto del papel (subtotal ×
 * neto ÷ lo que suman sus renglones, los de prueba incluidos). Así la
 * bonificación general queda repartida, se haya cargado aparte o ya adentro de
 * cada renglón. Lo que el papel cobra y no es un producto (los renglones de
 * prueba, redondeos) va en un renglón «sin producto», y la suma de los
 * renglones es el neto del papel al centavo. El IVA, las percepciones y el
 * total se reparten por el neto.
 */

export const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const N = (x: unknown) => Number(x ?? 0) || 0;

export const PAPELES = ['con', 'sin'] as const;
export type Papel = (typeof PAPELES)[number];
export const TIPOS_PRODUCTO = ['granel', 'entero'] as const;
export type TipoProducto = (typeof TIPOS_PRODUCTO)[number];

/** El nombre de un papel como lo dice el dueño: «Factura A», «Liquidación X», «Nota de crédito A». */
export function nombrePapel(tipo: string, letra: string): string {
  const t: Record<string, string> = { factura: 'Factura', liquidacion: 'Liquidación', nota_debito: 'Nota de débito', nota_credito: 'Nota de crédito' };
  return `${t[tipo] ?? tipo} ${letra}`;
}

/** ¿Es una compra sin factura? La liquidación, o cualquier papel con letra X. */
export const esSinFactura = (tipo: string, letra: string) => tipo === 'liquidacion' || letra === 'X';

export type CostoRenglon = { productoId: number; proveedorId: number; unidades: number; neto: number };

/** El costo promedio por unidad (neto ÷ unidades), o null si no hay unidades. */
export const costoPromedio = (neto: number, unidades: number) => (unidades > 0.0001 && neto > 0 ? neto / unidades : null);

/**
 * CUÁNTO SUBIERON LOS COSTOS: lo que se pagó ahora contra lo que habrían costado
 * las MISMAS unidades al costo promedio del período anterior (índice de
 * Paasche). Solo cuenta lo que se compró en los dos períodos; `cobertura` dice
 * qué parte de lo comprado ahora entra en la comparación. Por producto, o por
 * lo que agrupe `clave` (el proveedor, la marca…).
 */
export function aumentoDeCostos(actual: CostoRenglon[], anterior: CostoRenglon[], clave: (r: CostoRenglon) => string = (r) => String(r.productoId)) {
  const sumar = (filas: CostoRenglon[]) => {
    const m = new Map<string, { unidades: number; neto: number }>();
    for (const r of filas) {
      const k = clave(r);
      const x = m.get(k) ?? { unidades: 0, neto: 0 };
      x.unidades += N(r.unidades);
      x.neto += N(r.neto);
      m.set(k, x);
    }
    return m;
  };
  const ahora = sumar(actual);
  const antes = sumar(anterior);
  let pagado = 0, aCostoAnterior = 0, total = 0, comparados = 0;
  for (const [k, a] of ahora) {
    if (a.neto > 0) total += a.neto;
    const cA = costoPromedio(a.neto, a.unidades);
    const b = antes.get(k);
    const cB = b ? costoPromedio(b.neto, b.unidades) : null;
    if (cA == null || cB == null) continue;
    pagado += a.neto;
    aCostoAnterior += a.unidades * cB;
    comparados += 1;
  }
  return {
    variacion: aCostoAnterior > 0 ? r2((pagado / aCostoAnterior - 1) * 100) : null,
    /** Lo que se pagó de más (o de menos) por las mismas unidades. */
    diferencia: r2(pagado - aCostoAnterior),
    comparados,
    cobertura: total > 0 ? r2((pagado / total) * 100) : null,
  };
}

/** La variación de un número contra el período anterior, en % (null si antes no había). */
export const variacionPct = (ahora: number, antes: number) => (antes > 0 ? r2(((ahora - antes) / antes) * 100) : null);

/** Qué parte del total es `parte`, en % (null sin total). */
export const partePct = (parte: number, total: number) => (Math.abs(total) > 0.005 ? r2((parte / total) * 100) : null);

/**
 * LA CONCENTRACIÓN: qué parte de lo comprado se llevan los `n` proveedores más
 * grandes. Mucho en pocos es dependencia (y poder de negociación del otro lado).
 */
export function concentracion(netos: number[], n = 5) {
  const pos = netos.map(N).filter((x) => x > 0).sort((a, b) => b - a);
  const total = pos.reduce((a, x) => a + x, 0);
  return partePct(pos.slice(0, n).reduce((a, x) => a + x, 0), total);
}

/** Cada cuántos días se le compra a alguien en el período (null con una compra o ninguna). */
export const cadaCuantosDias = (diasConCompra: number, diasDelPeriodo: number) => (diasConCompra > 1 ? r2(diasDelPeriodo / diasConCompra) : null);
