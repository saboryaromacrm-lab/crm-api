/**
 * VENTAS HECHAS SIN INTERNET (0273): cuándo se vendió y qué queda escrito para revisar.
 * El circuito completo está en `VentasService.registrarSinInternet`.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '../db/drizzle';

/** Más que esto no es un corte: es una PC con la fecha mal. */
const MAXIMO_SEGUNDOS = 30 * 24 * 60 * 60;
/** Unos minutos «en el futuro» son la hora de la PC que se acomodó sola en el medio. */
const TOLERANCIA_SEGUNDOS = 10 * 60;

/**
 * CUÁNDO SE VENDIÓ, o `null` si no se puede saber. La PC manda hace cuánto fue,
 * no la hora: así un reloj corrido no fecha la venta en otro día.
 */
export function momentoDeVenta(haceSegundos: number, ahora = new Date()): Date | null {
  if (!(haceSegundos >= -TOLERANCIA_SEGUNDOS && haceSegundos <= MAXIMO_SEGUNDOS)) return null;
  return new Date(ahora.getTime() - Math.max(haceSegundos, 0) * 1000);
}

const enArgentina = (d: Date) => d.toLocaleString('es-AR', {
  timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
}).replace(',', '');

/** Con esto se encuentran en el listado las que hay que mirar. */
export const PARA_REVISAR = 'Para revisar:';

/**
 * Lo que queda escrito en la venta: es lo que la marca como OFFLINE. `offline` es
 * que el cliente se llevó el papel con código; una venta común cuya respuesta se
 * perdió y se reenvió en el momento no lo es, y queda vacía si no hay nada raro.
 */
export function textoSinInternet({ momento, subida, offline, revisar }: {
  momento: Date; subida: Date; offline: boolean; revisar: string[];
}): string {
  const partes: string[] = [];
  if (offline) partes.push(`Vendida sin internet el ${enArgentina(momento)}, subida el ${enArgentina(subida)}.`);
  if (revisar.length) partes.push(`${PARA_REVISAR} ${revisar.join(' ')}`);
  return partes.join(' ');
}

/**
 * LO QUE SE CONTÓ ENTRE LA VENTA Y LA SUBIDA. El que contó la caja o la góndola
 * desde otro equipo no tenía esta venta en el sistema: la diferencia que le dio
 * es ella, y al subir se descuenta otra vez. No se corrige solo (no se sabe qué
 * hizo con esa diferencia): se dice qué mirar.
 */
export async function contadoAntesDeSubir(db: Database, v: {
  id: number; momento: Date; sucursalId: number; cajaSesionId: number | null; efectivo: number;
}): Promise<string[]> {
  const avisos: string[] = [];
  const productos = await db.execute<{ nombre: string }>(sql`
    select distinct p.nombre from venta_items vi join productos p on p.id = vi.producto_id
    where vi.venta_id = ${v.id} and (
      exists (select 1 from conteo_items ci join conteos c on c.id = ci.conteo_id
        where c.sucursal_id = ${v.sucursalId} and c.estado <> 'descartado' and ci.contado_en > ${v.momento.toISOString()}::timestamptz
          and ci.producto_id = vi.producto_id and ci.presentacion_id is not distinct from vi.presentacion_id)
      or exists (select 1 from movimientos m
        where m.sucursal_id = ${v.sucursalId} and m.fecha > ${v.momento.toISOString()}::timestamptz and m.tipo in ('ajuste', 'merma') and m.signo <> 0
          and m.ref_conteo_id is null and 'disponible' in (m.estado_desde::text, m.estado_hacia::text)
          and m.producto_id = vi.producto_id and m.presentacion_id is not distinct from vi.presentacion_id))
    order by p.nombre`);
  if (productos.rows.length) {
    avisos.push(`el stock de ${productos.rows.map((p) => p.nombre).join(', ')} se contó o se ajustó después de venderlo y antes de subir la venta: volvé a contarlo.`);
  }
  if (v.cajaSesionId && v.efectivo > 0) {
    const [conteo] = (await db.execute<{ fecha: Date }>(sql`
      select max(fecha) as fecha from caja_controles
      where caja_sesion_id = ${v.cajaSesionId} and not apertura and fecha > ${v.momento.toISOString()}::timestamptz having max(fecha) is not null`)).rows;
    if (conteo) {
      avisos.push(`la caja se contó el ${enArgentina(new Date(conteo.fecha))}, antes de que esta venta subiera: `
        + `a ese conteo le sobraban $${v.efectivo.toLocaleString('es-AR', { maximumFractionDigits: 2 })} de acá.`);
    }
  }
  return avisos;
}
