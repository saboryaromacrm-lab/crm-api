/**
 * COTIZAR ARTÍCULOS SUELTOS: el precio final de cada lista para unos pocos
 * productos o paquetes, con los MISMOS helpers y reglas que la caja (base del
 * precio, paquete escalado con su merma, redondeo del producto o el de la
 * configuración). Lo usan las reglas de vencimiento (0188) y la promo por
 * cantidad (0259): las dos necesitan «cuánto sale esto en cada lista» sin
 * armar el catálogo entero.
 */
import { inArray } from 'drizzle-orm';
import { Database } from '../db/drizzle';
import { presentaciones, productoListas, productoProveedores, productos } from '../db/schema';
import { costoNetoEntry, costoPrecioEntry, escalaPaquete, formatoDeCosto, precioVentaFila } from './pricing';

export interface ArticuloCotizado {
  iva: number;
  /** Redondeo de góndola del producto (0 = al centavo). */
  redondeo: number;
  /** Costo REAL unitario de hoy (neto): el que la venta va a congelar. */
  costoReal: number;
  /** Lista base (mostrador). */
  listaBaseId: number | null;
  /** Precio FINAL unitario de cada lista activa donde el artículo tiene formato, en el orden de las listas. */
  listas: { listaId: number; nombre: string; modalidadId: number; precio: number }[];
}

/** La clave de un artículo: el producto y su paquete (0 = el producto tal cual). */
export const claveArticulo = (productoId: number, presentacionId: number | null) => `${productoId}-${presentacionId ?? 0}`;

/**
 * LA MODALIDAD MAYORISTA: la que desbloquea la venta por monto, o si no la que
 * se llama «Mayorista», siempre que tenga listas activas. La misma regla que
 * usa la tienda para publicar el precio mayorista.
 */
export function modalidadMayorista(catalogo: { modalidades?: any[]; listas: any[] }, cfg: { modalidadMontoId?: number }) {
  const activas = catalogo.listas.filter((l) => l.activa);
  const modalidades = (catalogo.modalidades ?? []).filter((m) => m.activa !== false);
  const conListas = (m: any) => !!m && activas.some((l) => l.modalidadId === m.id);
  return [modalidades.find((m) => m.id === cfg.modalidadMontoId), modalidades.find((m) => /mayorista/i.test(String(m.nombre)))]
    .find(conListas) ?? null;
}

export async function cotizarArticulos(
  db: Database,
  items: { productoId: number; presentacionId: number | null }[],
  catalogo: { listas: any[] },
  cfg: { listaBaseId?: number; redondeoPrecio?: number },
): Promise<Map<string, ArticuloCotizado>> {
  const out = new Map<string, ArticuloCotizado>();
  if (!items.length) return out;
  const ids = [...new Set(items.map((x) => x.productoId))];
  const presIds = [...new Set(items.map((x) => x.presentacionId).filter((x): x is number => x != null))];
  const [prods, provs, press, formatos] = await Promise.all([
    db.select().from(productos).where(inArray(productos.id, ids)),
    db.select().from(productoProveedores).where(inArray(productoProveedores.productoId, ids)),
    presIds.length ? db.select().from(presentaciones).where(inArray(presentaciones.id, presIds)) : Promise.resolve([]),
    db.select().from(productoListas).where(inArray(productoListas.productoId, ids)),
  ]);
  const activas = new Map(catalogo.listas.filter((l) => l.activa).map((l) => [l.id, l]));
  const prodDe = new Map(prods.map((p) => [p.id, p]));
  const presDe = new Map((press as any[]).map((p) => [p.id, p]));
  for (const it of items) {
    const k = claveArticulo(it.productoId, it.presentacionId);
    const p = prodDe.get(it.productoId);
    if (out.has(k) || !p) continue;
    const formato = formatoDeCosto(p, provs.filter((x) => x.productoId === p.id) as any[]) as any;
    const pres = it.presentacionId != null ? presDe.get(it.presentacionId) : null;
    const escala = pres ? escalaPaquete(pres.tamKg, p.merma) : 1;
    const base = costoPrecioEntry(formato, p.iva) * escala;
    const opts = { iva: p.iva, redondeo: p.redondeo ?? (Number(cfg.redondeoPrecio) || 0) };
    /* Una fila por lista: si hay varias (la unidad y la caja), la de menos unidades es el precio por unidad. */
    const porLista = new Map<number, any>();
    for (const f of formatos) {
      if (f.productoId !== p.id || (f.presentacionId ?? null) !== (it.presentacionId ?? null) || !activas.has(f.listaId)) continue;
      const ya = porLista.get(f.listaId);
      if (!ya || (Number(f.unidades) || 1) < (Number(ya.unidades) || 1)) porLista.set(f.listaId, f);
    }
    out.set(k, {
      iva: Number(p.iva) || 0,
      redondeo: opts.redondeo,
      costoReal: costoNetoEntry(formato, p.iva) * escala,
      listaBaseId: Number(cfg.listaBaseId) || null,
      listas: [...porLista.values()]
        .sort((a, b) => activas.get(a.listaId).orden - activas.get(b.listaId).orden)
        .map((f) => {
          const l = activas.get(f.listaId);
          return { listaId: f.listaId, nombre: l.etiqueta, modalidadId: l.modalidadId, precio: precioVentaFila(base, f, opts).finalUnitario };
        }),
    });
  }
  return out;
}
