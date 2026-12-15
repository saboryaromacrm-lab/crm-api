/**
 * AGREGAR PRODUCTOS A UNA LISTA DE A MUCHOS (15/12/2026, pedido de Lucas)
 * ============================================================================
 * «Con la venta de a 3 no quiero una promoción, sino un formato de venta con
 * cantidad mínima 3 […] poder seleccionar marcas y que me cree la lista
 * automáticamente para no estar poniendo una a una, con un markup que yo pongo».
 *
 * Es la misma fila de `producto_listas` que se carga a mano en la ficha (lista,
 * markup, mínimo de unidades), creada para muchos productos de una vez. Esta
 * función es PURA: recibe lo que el servicio ya leyó y decide qué pasa con cada
 * producto; el servicio la usa igual para la vista previa y para grabar, así
 * que lo que se ve es exactamente lo que se graba.
 */
import { precioVentaFila, type OpcionesPrecio } from '../inventario/pricing';

export type EstadoAgregar =
  | 'nuevo'      // no está en la lista: se agrega
  | 'actualiza'  // ya está y se pidió pisar: se le cambian markup y mínimo
  | 'ya-esta'    // ya está y NO se pisa: queda como estaba
  | 'granel'     // un granel se vende con UNA sola lista (su bolsa): no entra
  | 'sin-base'   // sin precio de góndola, la caja toma la última lista como mostrador: la X3 se cobraría desde 1 u.
  | 'sin-costo'; // sin costo el markup no da precio: no entra

export interface ProductoParaAgregar {
  id: number;
  nombre: string;
  marca: string;
  tipo: string;
  /** La BASE del precio (costoPrecioEntry): la que multiplica el markup. */
  costoPrecio: number;
  opts: OpcionesPrecio;
  /** Precio final de una unidad en la lista base (el de góndola); null = no tiene. */
  mostrador: number | null;
  /** La fila que ya tiene en la lista destino, si tiene. */
  actual: { id?: number; modoPrecio: string; markup: number; precioFijo: number; unidadesMinimas: number; precioFinal: number } | null;
}

export interface FilaPlan {
  productoId: number;
  nombre: string;
  marca: string;
  estado: EstadoAgregar;
  mostrador: number | null;
  /** Precio final por unidad con el markup nuevo (null si no entra). */
  precio: number | null;
  /** Lo que tiene hoy en esa lista (solo si ya está). */
  actual: ProductoParaAgregar['actual'];
  /**
   * El precio nuevo NO es más barato que el de góndola: en la caja nunca
   * calificaría («más cara que el mostrador no es un beneficio»). Se agrega
   * igual si se pide, pero la pantalla lo avisa.
   */
  noConviene: boolean;
}

export function planAgregarALista(
  prods: ProductoParaAgregar[],
  { markup, pisar }: { markup: number; pisar: boolean },
): FilaPlan[] {
  return prods.map((p) => {
    const base = { productoId: p.id, nombre: p.nombre, marca: p.marca, mostrador: p.mostrador, actual: p.actual };
    if (p.tipo === 'granel') return { ...base, estado: 'granel', precio: null, noConviene: false };
    /* 15/12/2026 (revisión de la ESPECIAL X3): sin fila en la lista base, la caja
       y el servidor usan la ÚLTIMA lista como precio de mostrador; la nueva queda
       última, así que se cobraría a todos sin mínimo. Primero, la góndola. */
    if (p.mostrador == null) return { ...base, estado: 'sin-base', precio: null, noConviene: false };
    if (p.actual && !pisar) {
      return { ...base, estado: 'ya-esta', precio: p.actual.precioFinal, noConviene: noConviene(p.actual.precioFinal, p.mostrador) };
    }
    if (!(p.costoPrecio > 0)) return { ...base, estado: 'sin-costo', precio: null, noConviene: false };
    const precio = precioVentaFila(p.costoPrecio, { modoPrecio: 'markup', markup, unidades: 1 } as any, p.opts).finalUnitario;
    return { ...base, estado: p.actual ? 'actualiza' : 'nuevo', precio, noConviene: noConviene(precio, p.mostrador) };
  });
}

const noConviene = (precio: number | null, mostrador: number | null) =>
  precio != null && mostrador != null && precio >= mostrador - 0.005;
