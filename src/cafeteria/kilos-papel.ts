/**
 * LOS KILOS DEL PAPEL ESCRITOS EN GRAMOS (26/12/2026). En la factura de Paladini
 * 0001-00437596 los «kilos del papel» se cargaron en gramos (12.000 por 12 kg de
 * jamón): el costo por gramo que iba a CoffitCost salía mil veces más barato.
 * Ninguna pieza que se compra por unidad pesa 100 kg: si da eso o más, son gramos.
 */
const TOPE_KG_POR_UNIDAD = 100;

export function kilosDelPapel(kg: unknown, cantidad: unknown): number | null {
  const k = Number(kg);
  const c = Number(cantidad);
  if (!(k > 0)) return null;
  return c > 0 && k / c >= TOPE_KG_POR_UNIDAD ? Math.round(k) / 1000 : k;
}
