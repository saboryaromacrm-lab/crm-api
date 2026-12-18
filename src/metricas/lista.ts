/**
 * LAS VENTAS DE UNA LISTA DE PRECIOS (18/12/2026, pedido de Lucas: «en
 * sección VENTAS X3 quiero ver las ventas que se hicieron y estadísticas con
 * esa lista de precios X3»).
 * ============================================================================
 * Lee las ventas en vivo (no los resúmenes de Métricas): una lista nueva tiene
 * pocas ventas y se quiere ver la de hace cinco minutos. Cada renglón dice con
 * qué lista se vendió (`venta_items.lista_id`), así que un ticket puede tener
 * renglones de la lista y otros que no: se cuentan solo los de la lista, y del
 * ticket se muestra además su total entero.
 *
 * Mismos criterios que Métricas: cuentan `confirmada` y `pendiente_cae`; las
 * notas de crédito RESTAN (una devolución de algo vendido con la lista baja sus
 * números); la ganancia es neta, sin IVA, y solo sobre renglones con costo
 * congelado; el día es el de Argentina.
 */
import type { PoolClient } from 'pg';
import { N, r2, type Filtro } from './consultas';

const ZONA = 'America/Argentina/Buenos_Aires';
const NOTA = `(v.tipo::text LIKE 'nota_credito%')`;
const SIGNO = `(CASE WHEN ${NOTA} THEN -1 ELSE 1 END)`;
const VALIDA = `v.estado IN ('confirmada', 'pendiente_cae')`;
/** Tope de tickets en la lista de abajo: los números de arriba cuentan todos. */
export const MAX_VENTAS = 500;

/** Lo que vale para todas las consultas: la lista, el período y la sucursal. */
function base(f: Filtro, listaId: number) {
  const params: unknown[] = [f.desde, f.hasta, listaId];
  let suc = '';
  if (f.sucursalId) { params.push(f.sucursalId); suc = ` AND v.sucursal_id = $${params.length}`; }
  const periodo = `v.fecha >= ($1::date)::timestamp AT TIME ZONE '${ZONA}'
    AND v.fecha < (($2::date + 1))::timestamp AT TIME ZONE '${ZONA}'`;
  return { params, periodo: `${periodo}${suc}`, deLista: `${VALIDA} AND ${periodo}${suc} AND vi.lista_id = $3` };
}

/** Con IVA, como se cobra: el subtotal del renglón es neto. */
const CON_IVA = `vi.subtotal * (1 + coalesce(vi.iva, 0) / 100.0)`;

/** Tope de tickets «se escapó la X3» en la lista: los números cuentan todos. */
export const MAX_PERDIDAS = 200;

/**
 * LOS QUE PODÍAN Y NO (18/12/2026, revisión de punta a punta de la X3): la caja
 * no aplica la lista sola, la aplica el cajero con «Aplicar X3». Esto busca los
 * tickets donde el cliente llevó el mínimo de un producto que HOY está en la
 * lista y se cobró a precio de góndola (`lista_origen = 'base'`, sin oferta).
 * Con «se combinan sabores» suma por marca; no mira que el precio X3 sea el
 * mismo entre sabores, así que es un «posible», no una certeza. Los productos
 * se toman como están hoy en la lista: uno agregado después cuenta para atrás.
 */
async function perdidas(c: PoolClient, f: Filtro, listaId: number) {
  const b = base(f, listaId);
  const { rows } = await c.query(
    `WITH lx AS (
       SELECT pl.producto_id, max(pl.unidades_minimas)::float8 AS minimo
       FROM producto_listas pl WHERE pl.lista_id = $3 AND pl.presentacion_id IS NULL AND pl.unidades_minimas > 1
       GROUP BY 1),
     cmb AS (SELECT coalesce(combina_marca, false) AS combina FROM listas_venta WHERE id = $3),
     it AS (
       SELECT v.id AS venta_id, vi.id AS item_id, vi.producto_id, pr.nombre, vi.cantidad::float8 AS cantidad,
         (${CON_IVA})::float8 AS total, lx.minimo,
         CASE WHEN (SELECT combina FROM cmb) AND pr.marca_id IS NOT NULL THEN 'm' || pr.marca_id ELSE 'p' || vi.producto_id END AS grupo
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
         JOIN lx ON lx.producto_id = vi.producto_id
         JOIN productos pr ON pr.id = vi.producto_id
       WHERE ${VALIDA} AND NOT ${NOTA} AND ${b.periodo}
         AND vi.presentacion_id IS NULL AND coalesce(vi.lista_id, 0) <> $3
         AND vi.lista_origen = 'base' AND vi.oferta_id IS NULL),
     g AS (SELECT venta_id, grupo FROM it GROUP BY 1, 2 HAVING sum(cantidad) >= max(minimo))
     SELECT v.id, v.fecha, v.tipo::text AS tipo, v.punto_venta, v.numero, v.total::float8 AS total_ticket,
       coalesce(s.nombre, '') AS sucursal, coalesce(u.nombre, '') AS usuario,
       json_agg(json_build_object('productoId', it.producto_id, 'nombre', it.nombre, 'cantidad', it.cantidad, 'total', it.total) ORDER BY it.item_id) AS renglones
     FROM g JOIN it ON it.venta_id = g.venta_id AND it.grupo = g.grupo
       JOIN ventas v ON v.id = g.venta_id
       LEFT JOIN sucursales s ON s.id = v.sucursal_id
       LEFT JOIN usuarios u ON u.id = v.usuario_id
     GROUP BY v.id, s.nombre, u.nombre
     ORDER BY v.fecha DESC`,
    b.params,
  );
  const filas = rows.map((x) => ({
    id: x.id, fecha: x.fecha, tipo: x.tipo, puntoVenta: x.punto_venta, numero: x.numero,
    totalTicket: r2(N(x.total_ticket)), sucursal: x.sucursal, usuario: x.usuario,
    renglones: (x.renglones ?? []).map((r: any) => ({ productoId: r.productoId, nombre: r.nombre, cantidad: r2(N(r.cantidad)), total: r2(N(r.total)) })),
  }));
  return {
    tickets: filas.length,
    unidades: r2(filas.reduce((a, x) => a + x.renglones.reduce((s, r) => s + r.cantidad, 0), 0)),
    cobrado: r2(filas.reduce((a, x) => a + x.renglones.reduce((s, r) => s + r.total, 0), 0)),
    ventas: filas.slice(0, MAX_PERDIDAS),
    hayMas: filas.length > MAX_PERDIDAS,
  };
}

/** 'AAAA-MM-DD' ± días, sin husos (mediodía UTC: ningún cambio de hora corre el día). */
const masDias = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** El período anterior del mismo largo, pegado al pedido: 1–18/12 → 13–30/11. */
export function periodoAnterior(desde: string, hasta: string) {
  const largo = Math.round((Date.parse(`${hasta}T12:00:00Z`) - Date.parse(`${desde}T12:00:00Z`)) / 86_400_000) + 1;
  const h = masDias(desde, -1);
  return { desde: masDias(h, -(largo - 1)), hasta: h };
}

/**
 * CUÁNTO ES LA LISTA DE LA VENTA TOTAL (18/12/2026, pedido de Lucas: «cuánto
 * me representa de la venta total, para saber si realmente está creciendo o no
 * con respecto a la venta total»). Dos porcentajes, día por día:
 *  · de TODA la venta del período (con IVA, las devoluciones restan), y
 *  · de lo que se vendió de los productos que HOY están en la lista: de cada
 *    $100 de esos productos, cuántos salieron con la lista. Ese dice si la
 *    promo prende entre los que la tienen a mano; el primero, cuánto pesa en el
 *    negocio.
 */
async function participacion(c: PoolClient, f: Filtro, listaId: number) {
  const b = base(f, listaId);
  const { rows } = await c.query(
    `WITH lx AS (SELECT DISTINCT producto_id FROM producto_listas WHERE lista_id = $3 AND presentacion_id IS NULL)
     SELECT to_char((v.fecha AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia,
       coalesce(sum(${CON_IVA} * ${SIGNO}), 0)::float8 AS total,
       coalesce(sum(${CON_IVA} * ${SIGNO}) FILTER (WHERE vi.lista_id = $3), 0)::float8 AS lista,
       coalesce(sum(${CON_IVA} * ${SIGNO}) FILTER (WHERE vi.presentacion_id IS NULL AND vi.producto_id IN (SELECT producto_id FROM lx)), 0)::float8 AS productos
     FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
     WHERE ${VALIDA} AND ${b.periodo}
     GROUP BY 1 ORDER BY 1`,
    b.params,
  );
  const porc = (a: number, de: number) => (de > 0 ? r2((a / de) * 100) : null);
  const serie = rows.map((x) => {
    const total = r2(N(x.total));
    const lista = r2(N(x.lista));
    const productos = r2(N(x.productos));
    return { dia: x.dia, total, lista, productos, porcVenta: porc(lista, total), porcProductos: porc(lista, productos) };
  });
  const total = r2(serie.reduce((a, x) => a + x.total, 0));
  const lista = r2(serie.reduce((a, x) => a + x.lista, 0));
  const productos = r2(serie.reduce((a, x) => a + x.productos, 0));
  return { desde: f.desde, hasta: f.hasta, total, lista, productos, porcVenta: porc(lista, total), porcProductos: porc(lista, productos), serie };
}

export async function reporteLista(c: PoolClient, f: Filtro, listaId: number) {
  const b = base(f, listaId);
  const seEscaparon = await perdidas(c, f, listaId);
  const parte = await participacion(c, f, listaId);
  const { serie: _s, ...parteAnterior } = await participacion(c, { ...f, ...periodoAnterior(f.desde, f.hasta) }, listaId);
  const [lista, resumen, todos, dias, productos, sucursales, vendedores, ventas] = await Promise.all([
    c.query('SELECT id, nombre FROM listas_venta WHERE id = $1', [listaId]),
    c.query(
      `SELECT count(DISTINCT v.id) FILTER (WHERE NOT ${NOTA})::int AS tickets,
         count(DISTINCT v.id) FILTER (WHERE ${NOTA})::int AS notas,
         coalesce(sum(vi.cantidad * ${SIGNO}), 0)::float8 AS unidades,
         coalesce(sum(${CON_IVA} * ${SIGNO}), 0)::float8 AS total,
         coalesce(sum(vi.subtotal * ${SIGNO}), 0)::float8 AS neto,
         coalesce(sum(vi.subtotal * ${SIGNO}) FILTER (WHERE vi.costo_unitario IS NOT NULL), 0)::float8 AS neto_costeado,
         coalesce(sum(vi.cantidad * vi.costo_unitario * ${SIGNO}), 0)::float8 AS costo,
         count(DISTINCT vi.producto_id)::int AS productos
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
       WHERE ${b.deLista}`, b.params),
    /* Los tickets del período (con y sin la lista), para el % y el ticket promedio. */
    c.query(
      `SELECT count(*)::int AS tickets, coalesce(sum(v.total), 0)::float8 AS total,
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM venta_items vi WHERE vi.venta_id = v.id AND vi.lista_id = $3))::int AS con_lista,
         coalesce(sum(v.total) FILTER (WHERE EXISTS (SELECT 1 FROM venta_items vi WHERE vi.venta_id = v.id AND vi.lista_id = $3)), 0)::float8 AS total_con_lista
       FROM ventas v
       WHERE ${VALIDA} AND NOT ${NOTA} AND ${b.periodo}`, b.params),
    c.query(
      `SELECT to_char((v.fecha AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia,
         count(DISTINCT v.id) FILTER (WHERE NOT ${NOTA})::int AS tickets,
         sum(vi.cantidad * ${SIGNO})::float8 AS unidades,
         sum(${CON_IVA} * ${SIGNO})::float8 AS total
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
       WHERE ${b.deLista} GROUP BY 1 ORDER BY 1`, b.params),
    c.query(
      `SELECT vi.producto_id, coalesce(vi.presentacion_id, 0) AS presentacion_id,
         max(pr.nombre) AS nombre, max(m.nombre) AS marca, max(p.tam_kg)::float8 AS tam_kg,
         count(DISTINCT v.id) FILTER (WHERE NOT ${NOTA})::int AS tickets,
         sum(vi.cantidad * ${SIGNO})::float8 AS unidades,
         sum(${CON_IVA} * ${SIGNO})::float8 AS total,
         sum(vi.subtotal * ${SIGNO})::float8 AS neto,
         coalesce(sum(vi.subtotal * ${SIGNO}) FILTER (WHERE vi.costo_unitario IS NOT NULL), 0)::float8 AS neto_costeado,
         coalesce(sum(vi.cantidad * vi.costo_unitario * ${SIGNO}), 0)::float8 AS costo,
         bool_and(vi.costo_unitario IS NOT NULL) AS todo_con_costo
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
         LEFT JOIN productos pr ON pr.id = vi.producto_id
         LEFT JOIN presentaciones p ON p.id = vi.presentacion_id
         LEFT JOIN marcas m ON m.id = pr.marca_id
       WHERE ${b.deLista} GROUP BY 1, 2 ORDER BY total DESC`, b.params),
    c.query(
      `SELECT coalesce(v.sucursal_id, 0) AS sucursal_id, coalesce(max(s.nombre), 'Sin sucursal') AS nombre,
         count(DISTINCT v.id) FILTER (WHERE NOT ${NOTA})::int AS tickets,
         sum(vi.cantidad * ${SIGNO})::float8 AS unidades,
         sum(${CON_IVA} * ${SIGNO})::float8 AS total
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id LEFT JOIN sucursales s ON s.id = v.sucursal_id
       WHERE ${b.deLista} GROUP BY 1 ORDER BY total DESC`, b.params),
    c.query(
      `SELECT coalesce(v.usuario_id, 0) AS usuario_id, coalesce(max(u.nombre), '—') AS nombre,
         count(DISTINCT v.id) FILTER (WHERE NOT ${NOTA})::int AS tickets,
         sum(vi.cantidad * ${SIGNO})::float8 AS unidades,
         sum(${CON_IVA} * ${SIGNO})::float8 AS total
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id LEFT JOIN usuarios u ON u.id = v.usuario_id
       WHERE ${b.deLista} GROUP BY 1 ORDER BY total DESC`, b.params),
    c.query(
      `SELECT v.id, v.fecha, v.tipo::text AS tipo, v.punto_venta, v.numero, v.total::float8 AS total_ticket,
         ${NOTA} AS es_nota, coalesce(s.nombre, '') AS sucursal, coalesce(u.nombre, '') AS usuario,
         coalesce(nullif(cl.nombre_fantasia, ''), cl.nombre, '') AS cliente, coalesce(cl.es_consumidor_final, true) AS consumidor_final,
         count(*)::int AS renglones, sum(vi.cantidad)::float8 AS unidades, sum(${CON_IVA})::float8 AS total_lista,
         string_agg(pr.nombre || ' × ' || trim(to_char(vi.cantidad, 'FM999990.###')), ' · ' ORDER BY vi.id) AS detalle
       FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
         LEFT JOIN productos pr ON pr.id = vi.producto_id
         LEFT JOIN sucursales s ON s.id = v.sucursal_id
         LEFT JOIN usuarios u ON u.id = v.usuario_id
         LEFT JOIN clientes cl ON cl.id = v.cliente_id
       WHERE ${b.deLista}
       GROUP BY v.id, s.nombre, u.nombre, cl.nombre_fantasia, cl.nombre, cl.es_consumidor_final
       ORDER BY v.fecha DESC LIMIT ${MAX_VENTAS + 1}`, b.params),
  ]);

  const r = resumen.rows[0] ?? {};
  const t = todos.rows[0] ?? {};
  const ganancia = (costeado: number, costo: number) => (costeado ? r2(costeado - costo) : null);
  const margen = (costeado: number, costo: number) => (costeado ? r2(((costeado - costo) / costeado) * 100) : null);
  const conLista = N(t.con_lista);
  const sinLista = N(t.tickets) - conLista;
  return {
    lista: lista.rows[0] ? { id: lista.rows[0].id, nombre: lista.rows[0].nombre } : null,
    desde: f.desde,
    hasta: f.hasta,
    resumen: {
      tickets: N(r.tickets),
      notas: N(r.notas),
      productos: N(r.productos),
      unidades: r2(N(r.unidades)),
      total: r2(N(r.total)),
      neto: r2(N(r.neto)),
      ganancia: ganancia(N(r.neto_costeado), N(r.costo)),
      margen: margen(N(r.neto_costeado), N(r.costo)),
      /** Qué parte de la venta neta tiene costo: si es baja, la ganancia dice poco. */
      coberturaCosto: N(r.neto) ? r2((N(r.neto_costeado) / N(r.neto)) * 100) : null,
      ticketsPeriodo: N(t.tickets),
      porcTickets: N(t.tickets) ? r2((conLista / N(t.tickets)) * 100) : null,
      /** El ticket ENTERO (con todo lo que llevó) de los que tienen la lista, contra los que no. */
      ticketPromedioCon: conLista ? r2(N(t.total_con_lista) / conLista) : null,
      ticketPromedioSin: sinLista > 0 ? r2((N(t.total) - N(t.total_con_lista)) / sinLista) : null,
    },
    dias: dias.rows.map((x) => ({ dia: x.dia, tickets: N(x.tickets), unidades: r2(N(x.unidades)), total: r2(N(x.total)) })),
    productos: productos.rows.map((x) => ({
      productoId: x.producto_id,
      presentacionId: N(x.presentacion_id) || null,
      nombre: x.nombre ?? 'Producto borrado',
      marca: x.marca ?? '',
      tamKg: x.tam_kg == null ? null : N(x.tam_kg),
      tickets: N(x.tickets),
      unidades: r2(N(x.unidades)),
      total: r2(N(x.total)),
      precioPromedio: N(x.unidades) ? r2(N(x.total) / N(x.unidades)) : null,
      ganancia: ganancia(N(x.neto_costeado), N(x.costo)),
      margen: margen(N(x.neto_costeado), N(x.costo)),
      todoConCosto: !!x.todo_con_costo,
    })),
    sucursales: sucursales.rows.map((x) => ({ sucursalId: N(x.sucursal_id) || null, nombre: x.nombre, tickets: N(x.tickets), unidades: r2(N(x.unidades)), total: r2(N(x.total)) })),
    vendedores: vendedores.rows.map((x) => ({ usuarioId: N(x.usuario_id) || null, nombre: x.nombre, tickets: N(x.tickets), unidades: r2(N(x.unidades)), total: r2(N(x.total)) })),
    ventas: ventas.rows.slice(0, MAX_VENTAS).map((x) => ({
      id: x.id,
      fecha: x.fecha,
      tipo: x.tipo,
      puntoVenta: x.punto_venta,
      numero: x.numero,
      esNota: !!x.es_nota,
      sucursal: x.sucursal,
      usuario: x.usuario,
      cliente: x.consumidor_final ? '' : x.cliente,
      renglones: N(x.renglones),
      unidades: r2(N(x.unidades)),
      totalLista: r2(N(x.total_lista)),
      totalTicket: r2(N(x.total_ticket)),
      detalle: x.detalle ?? '',
    })),
    hayMas: ventas.rows.length > MAX_VENTAS,
    seEscaparon,
    participacion: { ...parte, anterior: parteAnterior },
  };
}
