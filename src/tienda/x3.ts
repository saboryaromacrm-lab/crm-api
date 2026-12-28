/**
 * LA «ESPECIAL X3» EN LA TIENDA MINORISTA (28/12/2026, pedido de Lucas: «en la
 * tienda minorista no aparece la lista X3; que sea práctico y entendible»).
 *
 * La misma lista y la misma regla que la caja (`crm-dashboard/.../listas.js` y
 * `resolverRenglones`): llevando `lleva` unidades del GRUPO, todas van al precio
 * de la X3. El grupo es la marca + el mismo precio X3 si la lista combina
 * («2 Coca Original + 1 Zero = 3»); si no, el producto solo.
 *
 * El carrito del sitio hace la misma cuenta (`saboryaroma-web/src/lib/x3.ts`):
 * duplicada porque son proyectos separados, no porque la regla cambie.
 */
export interface PrecioX3 {
  /** Desde cuántas unidades del grupo. */
  lleva: number;
  /** Lo que sale CADA UNA llegando a `lleva` (final, con IVA). */
  precio: number;
  /** Los productos con el mismo `grupo` se suman entre sí. */
  grupo: string;
  /** Hay otros productos con stock para combinar. */
  combina: boolean;
}

const norm = (v: unknown) => String(v ?? '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').trim();

/** La lista ESPECIAL X3 activa, por nombre: la misma que muestra Ventas › ESPECIAL X3 del ERP. */
export function buscarListaX3<L extends { id: number; nombre: string; activa: boolean; orden?: number | null }>(listas: L[]): L | null {
  return listas.filter((l) => l.activa && norm(l.nombre) === 'especial x3')
    .sort((a, b) => (a.orden ?? 0) - (b.orden ?? 0) || a.id - b.id)[0] ?? null;
}

/**
 * El precio X3 de un producto, o null si no se ofrece: sin precio, sin un mínimo
 * de al menos 2 (sería otro precio de góndola) o si no es más barato que la góndola.
 */
export function precioX3(
  p: { id: number; marcaId: number | null; gondola: number },
  fila: { final: number; minimo: number; combinaMarca: boolean },
): PrecioX3 | null {
  const lleva = Math.ceil(fila.minimo);
  const precio = Math.round(fila.final * 100) / 100;
  if (!(lleva >= 2) || !(precio > 0) || precio >= p.gondola) return null;
  const grupo = fila.combinaMarca && p.marcaId ? `m${p.marcaId}|${precio}` : `p${p.id}`;
  return { lleva, precio, grupo, combina: false };
}

/** Marca con cuáles se puede combinar: los grupos con más de un producto con stock. */
export function marcarCombinables(items: { enStock: boolean; x3?: PrecioX3 | null }[]) {
  const porGrupo = new Map<string, number>();
  for (const it of items) if (it.x3 && it.enStock) porGrupo.set(it.x3.grupo, (porGrupo.get(it.x3.grupo) ?? 0) + 1);
  for (const it of items) if (it.x3) it.x3.combina = (porGrupo.get(it.x3.grupo) ?? 0) > 1;
}

/** Las unidades de cada grupo en el pedido. */
export function unidadesPorGrupo(renglones: { x3?: PrecioX3 | null; cantidad: number }[]) {
  const m = new Map<string, number>();
  for (const r of renglones) if (r.x3) m.set(r.x3.grupo, (m.get(r.x3.grupo) ?? 0) + r.cantidad);
  return m;
}

/** ¿El renglón va a precio X3? Si su grupo llegó y le conviene al cliente (una oferta mejor le gana). */
export const vaConX3 = (x3: PrecioX3 | null | undefined, cantidad: number, unidadesGrupo: number, totalSinX3: number): x3 is PrecioX3 =>
  !!x3 && unidadesGrupo + 1e-9 >= x3.lleva && cantidad * x3.precio < totalSinX3 - 0.005;
