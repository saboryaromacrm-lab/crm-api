/**
 * PROMO POR CANTIDAD (0259, 14/12/2026, pedido del dueño): «llevando 3 unidades
 * del mismo producto o de distinto sabor, un precio entre el minorista y el
 * mayorista; por ejemplo Coca-Cola desde 3 unidades en efectivo a $tanto».
 *
 *   · El GRUPO son los productos del alcance: sus unidades se suman entre sí
 *     (2 Coca común + 1 Zero = 3). Corre solo sobre la lista minorista.
 *   · El PRECIO por unidad de cada producto sale de sus dos listas: `porcentaje`
 *     dice dónde cae entre el minorista (0) y el mayorista (100) —50, el
 *     promedio—, con el redondeo de góndola del producto. `precio` > 0 es un
 *     precio fijado a mano y pisa al porcentaje.
 *   · Se calcula en el servidor y viaja con la oferta (`preciosCantidad`): la
 *     caja, la validación de la venta y la tienda cobran el MISMO número, y si
 *     cambia un costo la promo lo acompaña sola.
 */
import { redondearPrecio } from '../inventario/pricing';
import type { ArticuloCotizado } from '../inventario/cotizar-articulos';

const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Precios FINALES por unidad de un producto de la promo. `promo` null = a este no le llega (no tiene precio mayorista). */
export interface PrecioCantidad {
  minorista: number;
  mayorista: number | null;
  promo: number | null;
}

export function precioCantidad(
  o: { porcentaje?: number; precio?: number },
  art: ArticuloCotizado | undefined,
  modalidadMayoristaId: number | null,
): PrecioCantidad | null {
  const minorista = art?.listas.find((l) => l.listaId === art.listaBaseId)?.precio ?? 0;
  if (!art || !(minorista > 0)) return null;
  const may = modalidadMayoristaId == null ? undefined : art.listas.find((l) => l.modalidadId === modalidadMayoristaId);
  const mayorista = may && may.precio > 0 ? may.precio : null;
  const fijo = Number(o.precio) || 0;
  if (fijo > 0) return { minorista, mayorista, promo: fijo < minorista ? money(fijo) : null };
  if (mayorista == null || mayorista >= minorista) return { minorista, mayorista, promo: null };
  const pos = Math.min(100, Math.max(0, Number(o.porcentaje) || 0)) / 100;
  const exacto = minorista - (minorista - mayorista) * pos;
  /* Con el redondeo de góndola si sigue cayendo entre los dos precios; si el
   * redondeo lo empuja al minorista (o abajo del mayorista), el exacto. */
  const red = redondearPrecio(exacto, art.redondeo);
  const promo = red < minorista && red >= mayorista ? red : money(exacto);
  return { minorista, mayorista, promo: promo < minorista ? promo : null };
}

/**
 * ¿EL TICKET LLEGA A LA CANTIDAD? Para cada promo por cantidad que descuenta en
 * el ticket, las unidades de TODOS los renglones de su grupo (los productos del
 * alcance, enteros —no paquetes—) tienen que sumar `lleva`. Es la regla de la
 * caja (`resolverOfertas`), medida del lado que manda. Devuelve el error o null.
 */
export function errorUmbralCantidad(
  renglones: Array<{ productoId: number; presentacionId?: number | null; cantidad: number; ofertaId?: number | null; ofertaDescuento?: number }>,
  ofertasActivas: Map<number, any>,
): string | null {
  const aplicadas = new Set(renglones
    .filter((r) => r.ofertaId != null && ofertasActivas.get(r.ofertaId)?.tipo === 'cantidad' && (Number(r.ofertaDescuento) || 0) > 0)
    .map((r) => r.ofertaId as number));
  for (const id of aplicadas) {
    const o = ofertasActivas.get(id);
    const grupo = new Set((o.alcances ?? []).filter((a: any) => a.tipo === 'producto').map((a: any) => a.refId));
    const unidades = renglones
      .filter((r) => grupo.has(r.productoId) && r.presentacionId == null)
      .reduce((s, r) => s + (Number(r.cantidad) || 0), 0);
    if (unidades + 1e-9 < (Number(o.lleva) || 0)) {
      return `La promo "${o.nombre}" es llevando ${o.lleva} o más (se pueden combinar) y en este ticket hay ${unidades}.`;
    }
  }
  return null;
}
