/**
 * GERENCIA › STOCK VALORIZADO · LA FOTO DE CADA NOCHE (0231, 17/11/2026)
 * ============================================================================
 * «¿Cuánta plata había en mercadería al 31/10?»: el stock de un día pasado a
 * costo de ese día NO se puede reconstruir (los costos cambian y los ajustes
 * se corrigen después). Por eso, cada madrugada el reloj de Métricas guarda el
 * stock valorizado del día que cerró —con la MISMA cuenta de la pantalla— y lo
 * deja como quedó. Nunca se rellena un día salteado: un día sin foto se ve así.
 *
 *  · Los totales (plata propia, por local, parado, Coffit) quedan para siempre:
 *    son unos bytes por día.
 *  · El detalle artículo por artículo y local por local (lo que pide el contador
 *    para el inventario de cierre) queda de la última foto de cada mes y de los
 *    últimos 62 días; el resto se borra.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { Database } from '../db/drizzle';
import { hoyAr, sumarDias } from '../cafeteria/cuenta';
import { valorizarStock } from './stock';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const DIAS_CON_DETALLE = 62;

/** Saca y guarda la foto de `dia` (si ya estaba, la deja: es la de esa noche). Devuelve si la guardó. */
export async function tomarFoto(db: Database, pool: Pool, dia: string): Promise<boolean> {
  const { lista, porProdSuc } = await valorizarStock(db, pool, { sucursalId: null, ventana: 60 });
  let valor = 0; let coffit = 0; let parado = 0; let articulos = 0;
  const porSucursal: Record<number, number> = {};
  /** `[productoId, sucursalId, cantidad base, plata]`: solo lo propio, como el total. */
  const detalle: [number, number, number, number][] = [];
  for (const x of lista) {
    if (x.deCoffit) { coffit += x.valor; continue; }
    valor += x.valor; articulos += 1;
    if (x.estado === 'parado') parado += x.valor;
    for (const [suc, v] of porProdSuc.get(x.productoId) ?? []) {
      porSucursal[suc] = (porSucursal[suc] ?? 0) + v.valor;
      detalle.push([x.productoId, suc, r3(v.cant), r2(v.valor)]);
    }
  }
  const r = await pool.query(
    `INSERT INTO stock_fotos (dia, valor, valor_coffit, valor_parado, articulos, por_sucursal, detalle)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (dia) DO NOTHING`,
    [dia, r2(valor), r2(coffit), r2(parado), articulos,
      JSON.stringify(Object.fromEntries(Object.entries(porSucursal).map(([k, v]) => [k, r2(v)]))), JSON.stringify(detalle)]);
  // El detalle viejo se borra, salvo el de la última foto de cada mes.
  await pool.query(
    `UPDATE stock_fotos f SET detalle = NULL
      WHERE f.detalle IS NOT NULL AND f.dia < $1::date
        AND f.dia < (SELECT max(g.dia) FROM stock_fotos g WHERE date_trunc('month', g.dia) = date_trunc('month', f.dia))`,
    [sumarDias(dia, -DIAS_CON_DETALLE)]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Las fotos de fin de mes de los últimos 13 meses (la última de cada mes; la
 * del mes en curso es la de anoche). Con `sucursalId`, la plata de ese local
 * (lo parado y los artículos se guardan solo del total).
 */
export async function fotosDeFinDeMes(c: PoolClient, sucursalId: number | null) {
  const { rows } = await c.query(
    `SELECT DISTINCT ON (date_trunc('month', dia)) dia::text AS dia, hecha_en, detalle IS NOT NULL AS con_detalle,
            CASE WHEN $1::int IS NULL THEN articulos END AS articulos,
            CASE WHEN $1::int IS NULL THEN valor ELSE coalesce((por_sucursal ->> $1::text)::numeric, 0) END::float8 AS valor,
            CASE WHEN $1::int IS NULL THEN valor_parado END::float8 AS valor_parado
       FROM stock_fotos WHERE dia >= (current_date - 400)
      ORDER BY date_trunc('month', dia) DESC, dia DESC`,
    [sucursalId]);
  const ultima = await c.query('SELECT dia::text AS dia, hecha_en FROM stock_fotos ORDER BY dia DESC LIMIT 1');
  return {
    ultima: ultima.rows[0] ?? null,
    meses: rows.slice(0, 13).map((x) => ({
      mes: x.dia.slice(0, 7), dia: x.dia, hechaEn: x.hecha_en, valor: r2(x.valor), valorParado: x.valor_parado == null ? null : r2(x.valor_parado),
      articulos: x.articulos, conDetalle: x.con_detalle,
    })),
  };
}

/** El detalle de una foto con los nombres de HOY (el inventario de cierre para el contador). */
export async function detalleDeFoto(c: PoolClient, dia: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) throw new BadRequestException('Fecha inválida.');
  const { rows } = await c.query('SELECT dia::text AS dia, hecha_en, detalle FROM stock_fotos WHERE dia = $1', [dia]);
  const foto = rows[0];
  if (!foto) throw new NotFoundException('No hay foto de ese día.');
  if (!foto.detalle) throw new NotFoundException('De esa foto quedan solo los totales: el detalle se guarda del último día de cada mes y de los últimos dos meses.');
  const det: [number, number, number, number][] = foto.detalle;
  const { rows: nombres } = await c.query(
    `SELECT p.id, p.nombre, p.tipo, m.nombre AS marca, cat.nombre AS categoria
       FROM productos p LEFT JOIN marcas m ON m.id = p.marca_id LEFT JOIN categorias cat ON cat.id = p.categoria_id
      WHERE p.id = ANY($1::int[])`,
    [[...new Set(det.map((x) => x[0]))]]);
  const { rows: sucs } = await c.query('SELECT id, nombre FROM sucursales');
  const prod = new Map(nombres.map((p) => [p.id, p]));
  const suc = new Map(sucs.map((s) => [s.id, s.nombre]));
  return {
    dia: foto.dia, hechaEn: foto.hecha_en,
    filas: det.map(([productoId, sucursalId, cantidad, valor]) => {
      const p = prod.get(productoId);
      return {
        productoId, nombre: p?.nombre ?? `#${productoId}`, marca: p?.marca ?? '', categoria: p?.categoria ?? '',
        unidad: p?.tipo === 'granel' ? 'kg' : 'u.', sucursalId, sucursal: suc.get(sucursalId) ?? '', cantidad, valor,
      };
    }).sort((a, b) => b.valor - a.valor),
  };
}

/*
 * STOCK PROMEDIO, ROTACIÓN Y COBERTURA POR PROVEEDOR (17/12/2026, pedido del
 * dueño: «¿cuál sería la fórmula para un promedio de stock de un proveedor?»).
 *
 *   · STOCK PROMEDIO = la plata en stock de cada noche (las fotos de arriba, a
 *     costo de ese día) sumada y dividida por las noches con foto. No (inicial +
 *     final) ÷ 2: con proveedores que entregan de golpe, las dos puntas caen
 *     justo antes de una entrega y el promedio sale muy bajo.
 *   · LO VENDIDO A COSTO del mismo período, de la tabla resumen de Métricas. El
 *     costo se congela en cada renglón; lo vendido sin costo cargado se estima
 *     con el margen de lo que sí lo tiene (`costo × venta / venta costeada`).
 *   · ROTACIÓN = vendido a costo ÷ stock promedio (veces en el período).
 *   · COBERTURA = stock promedio ÷ vendido a costo por día (días de venta que
 *     hay en la góndola y el depósito).
 *
 * Siempre TODAS las sucursales: la Distribuidora surte a los express por
 * transferencia (que no es venta), así que su cobertura sola saldría inflada.
 * Cada producto va al proveedor que fija su costo HOY, como en Stock valorizado.
 * Solo lo propio: lo de Coffit ya no está en las fotos y se saca de lo vendido.
 */
export interface StockPromedio { promedio: number; costoVendido: number; rotacion: number | null; diasCobertura: number | null }

/** `sumaFotos`: plata de cada producto sumada en todas las fotos; `costos`: lo vendido de cada producto en el período. */
export function promediosDeStock(
  sumaFotos: Map<number, number>, fotos: number,
  costos: Map<number, { costo: number; ventaNeta: number; ventaCosteada: number }>,
  provDe: (productoId: number) => number | null, dias: number,
) {
  const acum = new Map<number | null, { stock: number; vendido: number }>();
  const total = { stock: 0, vendido: 0 };
  const sumar = (pid: number, campo: 'stock' | 'vendido', v: number) => {
    if (!v) return;
    const k = provDe(pid);
    const a = acum.get(k) ?? { stock: 0, vendido: 0 };
    a[campo] += v; total[campo] += v;
    acum.set(k, a);
  };
  if (fotos > 0) for (const [pid, plata] of sumaFotos) sumar(pid, 'stock', plata / fotos);
  for (const [pid, x] of costos) sumar(pid, 'vendido', x.ventaCosteada > 0 ? x.costo * (x.ventaNeta / x.ventaCosteada) : 0);
  const armar = (a: { stock: number; vendido: number }): StockPromedio => ({
    promedio: r2(a.stock), costoVendido: r2(a.vendido),
    rotacion: a.stock > 0 ? Math.round((a.vendido / a.stock) * 100) / 100 : null,
    diasCobertura: a.vendido > 0 ? Math.round(a.stock / (a.vendido / dias)) : null,
  });
  return {
    total: armar(total),
    proveedores: [...acum.entries()].map(([proveedorId, a]) => ({ proveedorId, ...armar(a) })).sort((x, y) => y.promedio - x.promedio),
  };
}

/** Los últimos `dias` días cerrados (hasta ayer). El detalle de las fotos se guarda 62 días: no se pide más. */
export async function stockPromedio(c: PoolClient, provDe: (productoId: number) => number | null, diasPedidos: unknown) {
  const n = Number(diasPedidos);
  const dias = Number.isInteger(n) && n >= 7 && n <= 60 ? n : 30;
  const hasta = sumarDias(hoyAr(), -1);
  const desde = sumarDias(hasta, -(dias - 1));
  const [fotosR, sumaR, ventasR] = await Promise.all([
    c.query(`SELECT count(*)::int AS n, min(dia)::text AS primera FROM stock_fotos WHERE dia BETWEEN $1 AND $2 AND detalle IS NOT NULL`, [desde, hasta]),
    c.query(
      `SELECT (e->>0)::int AS producto_id, sum((e->>3)::float8)::float8 AS plata
         FROM stock_fotos f, jsonb_array_elements(f.detalle) e
        WHERE f.dia BETWEEN $1 AND $2 AND f.detalle IS NOT NULL
        GROUP BY 1`, [desde, hasta]),
    c.query(
      `SELECT v.producto_id, sum(v.costo)::float8 AS costo, sum(v.venta_neta)::float8 AS venta_neta, sum(v.venta_costeada)::float8 AS venta_costeada
         FROM metricas_venta_prod_dia v JOIN productos p ON p.id = v.producto_id AND NOT p.solo_cafeteria
        WHERE v.dia BETWEEN $1 AND $2
        GROUP BY 1`, [desde, hasta]),
  ]);
  const fotos = fotosR.rows[0]?.n ?? 0;
  const r = promediosDeStock(
    new Map(sumaR.rows.map((x) => [Number(x.producto_id), Number(x.plata)])), fotos,
    new Map(ventasR.rows.map((x) => [Number(x.producto_id), { costo: Number(x.costo), ventaNeta: Number(x.venta_neta), ventaCosteada: Number(x.venta_costeada) }])),
    provDe, dias,
  );
  return { desde, hasta, dias, fotos, primeraFoto: fotosR.rows[0]?.primera ?? null, ...r };
}
