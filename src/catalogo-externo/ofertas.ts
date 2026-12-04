/**
 * LAS OFERTAS VIGENTES PARA APPS EXTERNAS (03/12/2026, pedido del dueño)
 * ============================================================================
 * `GET /api/catalogo-externo/ofertas` — las ofertas que hoy están corriendo,
 * con los productos que alcanza cada una, para que la plataforma de marketing
 * arme las piezas de «oferta» sin copiar nada a mano.
 *
 *   · SOLO LECTURA y sin costos, ventas ni quién la creó: lo que dice el cartel.
 *   · Solo las VIGENTES (activas y dentro de su desde/hasta, como el panel de
 *     Ventas › Ofertas). Si hoy no corre por el día de la semana, va igual con
 *     `hoy: false`: la vigencia es la misma.
 *   · Sin COMBOS ni las de TICKET: no son de un producto.
 *   · Cada oferta dice a qué productos llega, uno por uno, con las MISMAS reglas
 *     que la caja (`alcanzaProducto`): un paquete fraccionado va con su
 *     `presentacionId`.
 *   · Las que valen solo con ciertos MEDIOS DE PAGO («solo en efectivo», en
 *     cualquier mecánica desde el 3/12/2026) lo dicen: `mediosPago` y el texto
 *     para el cartel (`medios`: «efectivo o transferencia»). Vacío = cualquiera.
 *   · Las de VENCIMIENTO (`porVencer`) suman sus registros de Almacén ›
 *     Vencimientos sin procesar: qué vence, cuándo, en qué sucursal y cuántas.
 *
 * Todo lo de acá es puro (sin base): se prueba con números hechos a mano.
 */
import { alcanzaProducto, estadoOferta, type ProductoAlcance } from '../ofertas/alcance';
import { mediosLegibles, normalizarMedios } from '../ventas/medios-descuento';

/** Mismo cartel que el panel de Ofertas y la tienda (`describirOferta`). */
export function cartelOferta(o: any): string {
  switch (o.tipo) {
    case 'porcentaje': return `${o.porcentaje}% OFF`;
    case 'precio_fijo': return 'Precio especial';
    case 'nxm': return `${o.lleva}×${o.paga}`;
    case 'segunda_unidad': return `2ª unidad ${o.porcentaje}% OFF`;
    case 'pack': return `${o.lleva} x $${o.precio}`;
    default: return o.nombre;
  }
}

/** Máscara lunes→domingo, '' = todos (la misma cuenta que `valeElDia` de Ventas). */
export function valeHoy(dias: unknown, ahora: Date): boolean {
  const m = String(dias ?? '');
  return m.length !== 7 || m[(ahora.getDay() + 6) % 7] === '1';
}

const ids = (csv: unknown) => String(csv ?? '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null);
const fecha = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '').slice(0, 10));

const mediosDeOferta = (o: any) => normalizarMedios(String(o.mediosPago ?? '').split(','));

export const TIPOS_FUERA = ['combo', 'ticket'];

export interface PresentacionAlcance { id: number; productoId: number }
export interface VencimientoExterno {
  ofertaId: number | null; productoId: number; presentacionId: number | null; sucursalId: number;
  fechaVencimiento: string | Date; cantidad: number; procesado: boolean;
}

export function armarOfertasExternas(
  ofertas: any[],
  productos: (ProductoAlcance & { estado?: string })[],
  presentaciones: PresentacionAlcance[],
  vencimientos: VencimientoExterno[],
  ahora: Date,
) {
  const vivos = productos.filter((p) => p.estado !== 'archivado');
  const presDe = new Map<number, number[]>();
  for (const pr of presentaciones) presDe.set(pr.productoId, [...(presDe.get(pr.productoId) ?? []), pr.id]);

  return ofertas
    .filter((o) => !TIPOS_FUERA.includes(o.tipo) && estadoOferta(o, ahora) === 'vigente')
    .map((o) => {
      const alcanzados: { productoId: number; presentacionId: number | null }[] = [];
      for (const p of vivos) {
        if (alcanzaProducto(o, p, null)) alcanzados.push({ productoId: p.id, presentacionId: null });
        for (const presId of presDe.get(p.id) ?? []) {
          if (alcanzaProducto(o, p, presId)) alcanzados.push({ productoId: p.id, presentacionId: presId });
        }
      }
      const venc = o.porVencer
        ? vencimientos
          .filter((v) => v.ofertaId === o.id && !v.procesado)
          .map((v) => ({
            productoId: v.productoId, presentacionId: v.presentacionId ?? null, sucursalId: v.sucursalId,
            fecha: fecha(v.fechaVencimiento), cantidad: Math.round(Number(v.cantidad) * 1000) / 1000,
          }))
          .sort((a, b) => a.fecha.localeCompare(b.fecha))
        : [];
      return {
        id: o.id,
        nombre: o.nombre,
        tipo: o.tipo,
        cartel: cartelOferta(o),
        porcentaje: Number(o.porcentaje) || 0,
        /** Precio FINAL con IVA (precio especial y pack). */
        precio: Number(o.precio) || 0,
        lleva: Number(o.lleva) || 0,
        paga: Number(o.paga) || 0,
        desde: iso(o.desde),
        hasta: iso(o.hasta),
        dias: String(o.dias ?? ''),
        /** ¿Corre hoy? (una de «solo los sábados» un martes es vigente pero no corre). */
        hoy: valeHoy(o.dias, ahora),
        /** Ids de sucursal; vacío = todas. */
        sucursales: ids(o.sucursales),
        /** Ids de lista de precios; vacío = todas. */
        listas: ids(o.listas),
        /** Medios con que hay que pagar lo que está en oferta; vacío = cualquiera. */
        mediosPago: mediosDeOferta(o),
        medios: mediosLegibles(mediosDeOferta(o)),
        porVencer: !!o.porVencer,
        productos: alcanzados,
        vencimientos: venc,
      };
    })
    .filter((o) => o.productos.length > 0)
    .sort((a, b) => a.id - b.id);
}
