/**
 * PROVEEDORES › MONTOS (14/10/2026, pedido del dueño)
 * ============================================================================
 * Cuánta plata en mercadería hay de cada proveedor, con la MISMA valuación que
 * Gerencia › Stock valorizado (`valorizarStock`: costo de hoy, neto, en estados que siguen
 * siendo mercadería propia). Cada producto cuenta en el proveedor que FIJA SU
 * PRECIO (el formato que manda), igual que en Bajos en stock.
 *
 * Devuelve UNA FILA POR PRODUCTO con stock y los nombres para agruparla: el
 * agrupado y los filtros de tipo, categoría, marca y locales los hace la
 * pantalla al instante, sin volver a pedir. Solo la sucursal y el período de
 * ventas (la rotación) piden de nuevo.
 *
 * Lo de uso exclusivo de Coffit no entra: su costo ya se le cargó a ella.
 */
import { inArray } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { Database } from '../db/drizzle';
import { proveedores } from '../db/schema';
import { valorizarStock } from './stock';

const r4 = (n: number) => Math.round((Number(n) || 0) * 10000) / 10000;

export async function montosPorProveedor(db: Database, pool: Pool, q: { sucursalId: number | null; ventana: number }) {
  const { hoy, ventana, lista, nombreCat, nombreMarca } = await valorizarStock(db, pool, q);
  const propios = lista.filter((x) => !x.deCoffit);
  const ids = [...new Set(propios.map((x) => x.proveedorId).filter((id): id is number => id != null))];
  const provs = ids.length
    ? await db.select({ id: proveedores.id, nombre: proveedores.nombre, esLocal: proveedores.esLocal }).from(proveedores).where(inArray(proveedores.id, ids))
    : [];
  const usados = (campo: 'categoriaId' | 'marcaId', nombres: Map<number, string>) => [...new Set(propios.map((x) => x[campo]).filter((id): id is number => id != null))]
    .map((id) => ({ id, nombre: nombres.get(id) ?? `#${id}` }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  return {
    hoy, ventana, sucursalId: q.sucursalId,
    proveedores: provs,
    categorias: usados('categoriaId', nombreCat),
    marcas: usados('marcaId', nombreMarca),
    productos: propios.map((x) => ({
      id: x.productoId, nombre: x.nombre, proveedorId: x.proveedorId, tipo: x.tipo,
      categoriaId: x.categoriaId, marcaId: x.marcaId, stock: x.stock, valor: x.valor,
      /** Lo que se vende por día, a costo: con esto la pantalla saca los días de stock de cada proveedor. */
      costoDia: r4(x.promedioPorDia * x.costoUnitario),
      parado: x.estado === 'parado',
      sinCosto: !(x.costoUnitario > 0),
    })),
  };
}

/**
 * LA MERCADERÍA DE UN PROVEEDOR EN STOCK (11/12/2026, pedido del dueño: «al
 * entrar a un proveedor, que me muestre un resumen del dinero que tengo de su
 * mercadería en stock»). La MISMA cuenta que Montos y Stock valorizado, en
 * todos los locales: costo de hoy neto (y con el IVA de cada producto, para
 * compararlo con lo que se le debe), a precio de venta, lo parado y los días
 * que dura al ritmo de venta. Lo exclusivo de Coffit va aparte.
 */
export async function stockDeUnProveedor(db: Database, pool: Pool, proveedorId: number, ventana = 60) {
  const { hoy, lista, porProdSuc, nombreSuc } = await valorizarStock(db, pool, { sucursalId: null, ventana });
  const suyos = lista.filter((x) => x.proveedorId === proveedorId);
  const propios = suyos.filter((x) => !x.deCoffit);
  const coffit = suyos.filter((x) => x.deCoffit);
  const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
  const suma = (xs: typeof propios, f: (x: (typeof propios)[number]) => number) => r2(xs.reduce((a, x) => a + f(x), 0));
  const valor = suma(propios, (x) => x.valor);
  const costoDia = propios.reduce((a, x) => a + x.promedioPorDia * x.costoUnitario, 0);
  const sinPrecio = propios.filter((x) => x.valorVenta == null);
  const parados = propios.filter((x) => x.estado === 'parado');
  const porSuc = new Map<number, number>();
  for (const x of propios) {
    for (const [sucId, v] of porProdSuc.get(x.productoId) ?? []) porSuc.set(sucId, (porSuc.get(sucId) ?? 0) + v.valor);
  }
  return {
    hoy, ventana, proveedorId,
    productos: propios.length,
    valor,
    valorConIva: suma(propios, (x) => x.valor * (1 + x.iva / 100)),
    /** A precio de mostrador, neto; los productos sin formato de venta no suman (se cuentan aparte). */
    valorVenta: suma(propios, (x) => x.valorVenta ?? 0),
    sinPrecio: sinPrecio.length,
    sinCosto: propios.filter((x) => !(x.costoUnitario > 0)).length,
    parado: { productos: parados.length, valor: suma(parados, (x) => x.valor) },
    /** Cuántos días dura todo al ritmo de venta del período (null: no se vendió nada). */
    diasDeStock: costoDia > 0 ? Math.round(valor / costoDia) : null,
    porSucursal: [...porSuc.entries()].filter(([, v]) => v > 0.005)
      .map(([id, v]) => ({ id, nombre: nombreSuc.get(id) ?? `#${id}`, valor: r2(v) }))
      .sort((a, b) => b.valor - a.valor),
    principales: propios.slice(0, 8).map((x) => ({
      id: x.productoId, nombre: x.nombre, stock: x.stock, unidad: x.unidad, valor: x.valor,
      diasDeStock: x.diasDeStock, estado: x.estado,
    })),
    coffit: { productos: coffit.length, valor: suma(coffit, (x) => x.valor) },
  };
}
